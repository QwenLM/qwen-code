/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type {
  ChatRecord,
  SessionArchiveState,
} from '@qwen-code/qwen-code-core';
import { validateTranscriptRecord } from '@qwen-code/qwen-code-core/transcriptRecords';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import type {
  ExportConfig,
  ExportSessionData,
} from '@qwen-code/serve/support/ui/utils/export/index.js';

type ExportModule =
  typeof import('@qwen-code/serve/support/ui/utils/export/index.js');

let exportModulePromise: Promise<ExportModule> | undefined;
function loadExportModule(): Promise<ExportModule> {
  if (!exportModulePromise) {
    exportModulePromise = import(
      '@qwen-code/serve/support/ui/utils/export/index.js'
    ).catch((err) => {
      exportModulePromise = undefined;
      throw err;
    });
  }
  return exportModulePromise;
}

// Archived export stays bounded at 256 MiB rather than inheriting the 1 GiB
// streaming index ceiling, preserving the documented 413 contract.
export const ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
const STREAM_YIELD_BUDGET_MS = 12;

function yieldEventLoop(): Promise<void> {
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

const SESSION_EXPORT_FORMATS = ['html', 'md', 'json', 'jsonl'] as const;

export type SessionExportFormat = (typeof SESSION_EXPORT_FORMATS)[number];

interface ExportFormatDefinition {
  mimeType: string;
  // `records` is required because the HTML path cannot render without it: the
  // document projector is the only HTML implementation left, and it projects
  // from original records rather than from the normalized session data. The
  // other formatters take `ExportSessionData` alone and simply ignore the
  // second argument, which structural typing allows. Keep the signature shared
  // so a caller cannot pick a format and then forget to pass records.
  render: (
    data: ExportSessionData,
    records: readonly unknown[],
  ) => string | Promise<string>;
  iterateChunks?: (data: ExportSessionData) => Iterable<string>;
}

function getExportFormatDefinition(
  exp: ExportModule,
  format: SessionExportFormat,
): ExportFormatDefinition {
  const definitions: Record<SessionExportFormat, ExportFormatDefinition> = {
    html: {
      mimeType: 'text/html; charset=utf-8',
      render: exp.toHtmlAsync,
    },
    md: {
      mimeType: 'text/markdown; charset=utf-8',
      render: exp.toMarkdown,
      iterateChunks: exp.iterateMarkdownChunks,
    },
    json: {
      mimeType: 'application/json; charset=utf-8',
      render: exp.toJson,
      iterateChunks: exp.iterateJsonChunks,
    },
    jsonl: {
      mimeType: 'application/jsonl; charset=utf-8',
      render: exp.toJsonl,
      iterateChunks: exp.iterateJsonlChunks,
    },
  };
  return definitions[format];
}

export interface SessionExportResult {
  format: SessionExportFormat;
  filename: string;
  mimeType: string;
  content: string;
  streamChunks?: () => Iterable<string>;
}

export function parseSessionExportFormat(
  rawFormat: unknown,
): SessionExportFormat | undefined {
  if (rawFormat === undefined) return 'html';
  if (typeof rawFormat !== 'string') return undefined;
  return SESSION_EXPORT_FORMATS.includes(rawFormat as SessionExportFormat)
    ? (rawFormat as SessionExportFormat)
    : undefined;
}

export function sessionExportFormatValues(): SessionExportFormat[] {
  return [...SESSION_EXPORT_FORMATS];
}

export async function writeSessionExportBody(
  res: {
    destroyed?: boolean;
    writableEnded?: boolean;
    headersSent?: boolean;
    send: (body: string) => unknown;
    write: (chunk: string) => boolean;
    end: () => unknown;
    destroy?: () => unknown;
    once: (event: string, listener: (...args: unknown[]) => void) => unknown;
    off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeListener?: (
      event: string,
      listener: (...args: unknown[]) => void,
    ) => unknown;
  },
  result: SessionExportResult,
): Promise<void> {
  if (!result.streamChunks) {
    res.send(result.content);
    return;
  }
  const detach = (event: string, fn: (...args: unknown[]) => void): void => {
    if (typeof res.off === 'function') {
      res.off(event, fn);
    } else {
      res.removeListener?.(event, fn);
    }
  };
  let wroteChunk = false;
  try {
    for (const chunk of result.streamChunks()) {
      if (res.destroyed || res.writableEnded) return;
      if (!chunk) continue;
      wroteChunk = true;
      if (!res.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          const cleanup = (): void => {
            detach('drain', onDrain);
            detach('close', onClose);
            detach('error', onError);
          };
          const onDrain = (): void => {
            cleanup();
            resolve();
          };
          const onClose = (): void => {
            cleanup();
            resolve();
          };
          const onError = (err: unknown): void => {
            cleanup();
            reject(err);
          };
          res.once('drain', onDrain);
          res.once('close', onClose);
          res.once('error', onError);
        });
      }
    }
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } catch (err) {
    if (wroteChunk || res.headersSent) {
      if (!res.destroyed && !res.writableEnded) {
        if (typeof res.destroy === 'function') {
          res.destroy();
        } else {
          res.end();
        }
      }
      return;
    }
    throw err;
  }
}

async function tryStreamProjectedExport(
  service: SessionService,
  exp: ExportModule,
  params: {
    sessionId: string;
    format: SessionExportFormat;
    archiveState: SessionArchiveState;
    exportConfig: ExportConfig;
    preferStream: boolean;
    signal?: AbortSignal;
  },
): Promise<SessionExportResult | undefined> {
  const { sessionId, format, archiveState, exportConfig, preferStream } =
    params;
  const formatDefinition = getExportFormatDefinition(exp, format);
  const maxBytes =
    archiveState === 'archived'
      ? ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES
      : undefined;

  if (format === 'html') {
    let metadataAcc:
      | InstanceType<ExportModule['SessionMetadataAccumulator']>
      | undefined;
    let htmlExporter:
      | ReturnType<ExportModule['createStreamingHtmlExporter']>
      | undefined;
    let sliceStart = Date.now();

    const outcome = await service.streamSessionForExport(sessionId, {
      archiveState,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      onHeader: (header) => {
        metadataAcc = new exp.SessionMetadataAccumulator(
          header.sessionId,
          header.firstTimestamp,
          exportConfig,
        );
        htmlExporter = exp.createStreamingHtmlExporter();
        sliceStart = Date.now();
      },
      onRecord: async (record, index) => {
        const sanitized = validateTranscriptRecord(record, index).record as
          | ChatRecord
          | undefined;
        if (!sanitized) return;
        metadataAcc!.add(sanitized);
        htmlExporter!.addRecord(sanitized);
        if (Date.now() - sliceStart >= STREAM_YIELD_BUDGET_MS) {
          await yieldEventLoop();
          sliceStart = Date.now();
        }
      },
    });

    if (outcome.status === 'not_found') {
      throw new SessionNotFoundError(sessionId);
    }
    if (outcome.status === 'aborted') {
      const err = new Error('Session export aborted.');
      err.name = 'AbortError';
      throw err;
    }
    if (outcome.status !== 'ok' || !metadataAcc || !htmlExporter) {
      return undefined;
    }

    htmlExporter.addExcludedInternalSystemCount(
      outcome.header.excludedInternalSystemCount,
    );
    const metadata = await metadataAcc.finish();
    const exportData: ExportSessionData = {
      sessionId: outcome.header.sessionId,
      startTime: outcome.header.firstTimestamp,
      messages: [],
      metadata,
    };
    if (preferStream) {
      const chunks = await htmlExporter.finishChunks(exportData);
      return {
        format,
        filename: exp.generateExportFilename(format),
        mimeType: formatDefinition.mimeType,
        content: '',
        streamChunks: () => chunks,
      };
    }
    return {
      format,
      filename: exp.generateExportFilename(format),
      mimeType: formatDefinition.mimeType,
      content: await htmlExporter.finish(exportData),
    };
  }

  let collector:
    | InstanceType<ExportModule['StreamingExportCollector']>
    | undefined;
  let sliceStart = Date.now();
  const outcome = await service.streamSessionForExport(sessionId, {
    archiveState,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
    onHeader: (header) => {
      collector = new exp.StreamingExportCollector(
        header.sessionId,
        header.firstTimestamp,
        exportConfig,
      );
      sliceStart = Date.now();
    },
    onRecord: async (record, index) => {
      const sanitized = validateTranscriptRecord(record, index).record as
        | ChatRecord
        | undefined;
      if (!sanitized) return;
      await collector!.addRecord(sanitized);
      if (Date.now() - sliceStart >= STREAM_YIELD_BUDGET_MS) {
        await yieldEventLoop();
        sliceStart = Date.now();
      }
    },
  });

  if (outcome.status === 'not_found') {
    throw new SessionNotFoundError(sessionId);
  }
  if (outcome.status === 'aborted') {
    const err = new Error('Session export aborted.');
    err.name = 'AbortError';
    throw err;
  }
  if (outcome.status !== 'ok' || !collector) {
    return undefined;
  }

  const exportData = await collector.finish();
  if (preferStream && formatDefinition.iterateChunks) {
    const iterate = formatDefinition.iterateChunks;
    return {
      format,
      filename: exp.generateExportFilename(format),
      mimeType: formatDefinition.mimeType,
      content: '',
      streamChunks: () => iterate(exportData),
    };
  }
  return {
    format,
    filename: exp.generateExportFilename(format),
    mimeType: formatDefinition.mimeType,
    content: await formatDefinition.render(exportData, []),
  };
}

export async function exportSessionTranscript(params: {
  workspaceCwd: string;
  sessionId: string;
  format: SessionExportFormat;
  archiveState?: SessionArchiveState;
  config?: ExportConfig;
  runtimeBaseDir?: string;
  worktreeRoot?: string;
  preferStream?: boolean;
  signal?: AbortSignal;
}): Promise<SessionExportResult> {
  const { workspaceCwd, sessionId, format } = params;
  const service = new SessionService(workspaceCwd, {
    ...(params.runtimeBaseDir !== undefined
      ? { runtimeBaseDir: params.runtimeBaseDir }
      : {}),
    ...(params.worktreeRoot !== undefined
      ? { worktreeRoot: params.worktreeRoot }
      : {}),
  });
  const exp = await loadExportModule();
  const exportConfig = params.config ?? {};
  const archiveState: SessionArchiveState = params.archiveState ?? 'active';
  const preferStream = params.preferStream === true;

  const streamed = await tryStreamProjectedExport(service, exp, {
    sessionId,
    format,
    archiveState,
    exportConfig,
    preferStream,
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (streamed) {
    return streamed;
  }

  const sessionData =
    archiveState === 'archived'
      ? await service.loadArchivedSession(sessionId, {
          maxBytes: ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES,
        })
      : await service.loadSession(sessionId);
  if (!sessionData) {
    throw new SessionNotFoundError(sessionId);
  }

  const formatDefinition = getExportFormatDefinition(exp, format);
  // HTML projects directly from `sessionData.conversation.messages` and only
  // reads `startTime` and `metadata`, so skip full HistoryReplayer replay +
  // normalization on that path.
  const exportData: ExportSessionData =
    format === 'html'
      ? {
          sessionId: sessionData.conversation.sessionId,
          startTime: sessionData.conversation.startTime,
          messages: [],
          metadata: await exp.collectSessionMetadata(
            sessionData.conversation,
            exportConfig,
          ),
        }
      : exp.normalizeSessionData(
          await exp.collectSessionData(sessionData.conversation, exportConfig),
          sessionData.conversation.messages,
          exportConfig,
        );
  if (preferStream && formatDefinition.iterateChunks) {
    const iterate = formatDefinition.iterateChunks;
    return {
      format,
      filename: exp.generateExportFilename(format),
      mimeType: formatDefinition.mimeType,
      content: '',
      streamChunks: () => iterate(exportData),
    };
  }
  return {
    format,
    filename: exp.generateExportFilename(format),
    mimeType: formatDefinition.mimeType,
    content: await formatDefinition.render(
      exportData,
      sessionData.conversation.messages,
    ),
  };
}
