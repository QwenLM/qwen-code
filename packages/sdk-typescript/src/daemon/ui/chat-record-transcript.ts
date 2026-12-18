/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  prepareTranscriptRecords,
  TranscriptRecordPreparationError,
  validateTranscriptRecord,
  type TranscriptRecordInput,
  type TranscriptReplayGapInput,
} from '@qwen-code/qwen-code-core/transcriptRecords';
import { createTranscriptReplayMachine } from '@qwen-code/acp-bridge/transcriptReplay';
import type { DaemonEvent } from '../types.js';
import { normalizeDaemonEvent } from './normalizer.js';
import {
  applyOfflineDaemonTranscriptEvents,
  createDaemonTranscriptState,
  finalizeOfflineDaemonTranscriptState,
} from './transcript.js';
import type { DaemonTranscriptBlock } from './types.js';

const ASYNC_PROJECTION_YIELD_BUDGET_MS = 12;

function yieldEventLoopTurn(): Promise<void> {
  return new Promise((resolve) => {
    const schedule = (
      globalThis as { setImmediate?: (cb: () => void) => unknown }
    ).setImmediate;
    if (typeof schedule === 'function') {
      schedule(resolve);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export interface ChatRecordTranscriptOptions {
  readonly leafUuid?: string;
  readonly maxBlocks?: number;
}

export interface TranscriptProjectionDiagnostic {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly affectsCompleteness: boolean;
  readonly recordIndex?: number;
  readonly recordId?: string;
  readonly path?: string;
}

export interface ChatRecordTranscriptProjection {
  readonly blocks: readonly DaemonTranscriptBlock[];
  readonly diagnostics: readonly TranscriptProjectionDiagnostic[];
  readonly complete: boolean;
  readonly truncated: boolean;
}

export type TranscriptProjectionInputErrorCode =
  | 'invalid_records'
  | 'invalid_max_blocks'
  | 'leaf_not_found'
  | 'mixed_session_ids';

export class TranscriptProjectionInputError extends TypeError {
  constructor(
    readonly code: TranscriptProjectionInputErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TranscriptProjectionInputError';
  }
}

export interface StreamingChatRecordProjector {
  addRecord(record: unknown): void;
  finalize(): ChatRecordTranscriptProjection;
}

function assertMaxBlocksOption(maxBlocks: number | undefined): void {
  if (
    maxBlocks !== undefined &&
    (!Number.isSafeInteger(maxBlocks) || maxBlocks <= 0)
  ) {
    throw new TranscriptProjectionInputError(
      'invalid_max_blocks',
      'maxBlocks must be a positive safe integer.',
    );
  }
}

function createTranscriptProjectionCore(options: {
  readonly maxBlocks?: number;
  readonly gaps?: readonly TranscriptReplayGapInput[];
  readonly initialDiagnostics?: readonly TranscriptProjectionDiagnostic[];
}) {
  const diagnostics: TranscriptProjectionDiagnostic[] = [
    ...(options.initialDiagnostics ?? []),
  ];
  const diagnosticKeys = new Set(
    diagnostics.map((item) => diagnosticKey(item)),
  );
  const addDiagnostic = (diagnostic: TranscriptProjectionDiagnostic): void => {
    const key = diagnosticKey(diagnostic);
    if (diagnosticKeys.has(key)) return;
    diagnosticKeys.add(key);
    diagnostics.push(diagnostic);
  };

  const maxBlocks = options.maxBlocks ?? Number.MAX_SAFE_INTEGER;
  let truncated = false;
  let state = createDaemonTranscriptState({
    maxBlocks,
    // Trim-free by bytes: this offline/export projection's only documented
    // truncation knob is `maxBlocks`. The retention byte budget exists for
    // the LIVE session window; applying it here would silently evict older
    // blocks from rendered/exported transcripts whose `maxBlocks` never
    // limited them, and the truncation diagnostic would misname maxBlocks as
    // the cause.
    maxRetainedBytes: Number.POSITIVE_INFINITY,
    now: 0,
    onTruncation: (detail) => {
      truncated = true;
      addDiagnostic({
        code:
          detail.kind === 'blocks'
            ? 'transcript_blocks_truncated'
            : 'transcript_text_truncated',
        severity: 'warning',
        message:
          detail.kind === 'blocks'
            ? 'Older transcript blocks were removed by maxBlocks.'
            : 'A transcript text block exceeded the safe character limit.',
        affectsCompleteness: true,
        ...(detail.sourceRecordIds?.[0]
          ? { recordId: detail.sourceRecordIds[0] }
          : {}),
        ...(detail.blockId ? { path: `blocks.${detail.blockId}` } : {}),
      });
    },
  });
  const machine = createTranscriptReplayMachine({
    gaps: options.gaps ?? [],
    onDiagnostic: addDiagnostic,
  });

  const consume = (
    emissions: Iterable<{
      readonly update: unknown;
    }>,
  ): void => {
    for (const emission of emissions) {
      const event: DaemonEvent = {
        v: 1,
        type: 'session_update',
        data: { update: emission.update },
      };
      const uiEvents = normalizeDaemonEvent(event);
      state = applyOfflineDaemonTranscriptEvents(state, uiEvents, {
        maxBlocks,
        now: 0,
      });
    }
  };

  const finalize = (): ChatRecordTranscriptProjection => {
    consume(machine.finalize());
    state = finalizeOfflineDaemonTranscriptState(state);

    const complete =
      !truncated &&
      !diagnostics.some((diagnostic) => diagnostic.affectsCompleteness);
    return {
      blocks: state.blocks,
      diagnostics,
      complete,
      truncated,
    };
  };

  return {
    addDiagnostic,
    projectRecord: (record: TranscriptRecordInput) =>
      consume(machine.project(record)),
    finalize,
  };
}

export function createStreamingChatRecordProjector(
  options: Pick<ChatRecordTranscriptOptions, 'maxBlocks'> = {},
): StreamingChatRecordProjector {
  assertMaxBlocksOption(options.maxBlocks);
  const core = createTranscriptProjectionCore({ maxBlocks: options.maxBlocks });
  let recordIndex = 0;
  return {
    addRecord(record: unknown): void {
      const validated = validateTranscriptRecord(record, recordIndex);
      recordIndex += 1;
      for (const diagnostic of validated.diagnostics) {
        core.addDiagnostic(diagnostic);
      }
      if (validated.record) {
        core.projectRecord(validated.record);
      }
    },
    finalize(): ChatRecordTranscriptProjection {
      return core.finalize();
    },
  };
}

function initChatRecordProjection(
  records: readonly unknown[],
  options: ChatRecordTranscriptOptions,
) {
  if (!Array.isArray(records)) {
    throw new TranscriptProjectionInputError(
      'invalid_records',
      'Transcript records must be an array.',
    );
  }
  assertMaxBlocksOption(options.maxBlocks);

  let prepared: ReturnType<typeof prepareTranscriptRecords>;
  try {
    prepared = prepareTranscriptRecords(records, {
      ...(options.leafUuid !== undefined ? { leafUuid: options.leafUuid } : {}),
    });
  } catch (error) {
    if (error instanceof TranscriptRecordPreparationError) {
      throw new TranscriptProjectionInputError(error.code, error.message);
    }
    throw error;
  }

  const core = createTranscriptProjectionCore({
    maxBlocks: options.maxBlocks,
    gaps: prepared.gaps,
    initialDiagnostics: prepared.diagnostics,
  });

  return {
    records: prepared.records,
    projectRecord: core.projectRecord,
    finalize: core.finalize,
  };
}

export function projectChatRecordsToDaemonTranscript(
  records: readonly unknown[],
  options: ChatRecordTranscriptOptions = {},
): ChatRecordTranscriptProjection {
  const projection = initChatRecordProjection(records, options);
  for (const record of projection.records) projection.projectRecord(record);
  return projection.finalize();
}

export async function projectChatRecordsToDaemonTranscriptAsync(
  records: readonly unknown[],
  options: ChatRecordTranscriptOptions = {},
): Promise<ChatRecordTranscriptProjection> {
  const projection = initChatRecordProjection(records, options);
  let sliceStart = Date.now();
  for (let index = 0; index < projection.records.length; index += 1) {
    projection.projectRecord(projection.records[index]!);
    if (Date.now() - sliceStart >= ASYNC_PROJECTION_YIELD_BUDGET_MS) {
      await yieldEventLoopTurn();
      sliceStart = Date.now();
    }
  }
  if (projection.records.length > 0) {
    await yieldEventLoopTurn();
  }
  return projection.finalize();
}

function diagnosticKey(diagnostic: TranscriptProjectionDiagnostic): string {
  return JSON.stringify([
    diagnostic.code,
    diagnostic.recordIndex,
    diagnostic.recordId,
    diagnostic.path,
  ]);
}
