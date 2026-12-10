/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { ResumedSessionData } from '@qwen-code/qwen-code-core';
import { buildSessionHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import {
  classifySessionPromptReconciliation,
  type SessionPromptReconciliationResult,
  type SessionPromptReconciliationTarget,
} from '@qwen-code/qwen-code-core/services/session-prompt-reconciliation.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  appendPromptLedgerRecord,
  danglingInFlightPromptIds,
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecordsAsync,
  recentPromptTerminalRecords,
  type PromptLedgerInFlightRecord,
  type PromptLedgerRecord,
  type PromptLedgerTerminalRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import type { PromptLedgerSink } from '@qwen-code/acp-bridge/bridgeOptions';
import type { BridgeRestoredSession } from '@qwen-code/acp-bridge/bridgeTypes';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import { notifyRestartRecoveryLedgerChanged } from './restart-recovery-cache.js';

/**
 * Serve-layer assembly of the bridge's ledger sink: the bridge only calls
 * `appendSync`, and this module owns the path layout via `SessionService`
 * (the ledger lives beside the transcript in the session storage dir).
 */
export function createPromptLedgerSink(
  workspaceCwd: string,
  sessionRuntimeBaseDir: string,
): PromptLedgerSink {
  const sessionService = new SessionService(workspaceCwd, {
    runtimeBaseDir: sessionRuntimeBaseDir,
  });
  return {
    appendSync(sessionId, record) {
      const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
      appendPromptLedgerRecord(ledgerPath, record);
      notifyRestartRecoveryLedgerChanged(ledgerPath);
    },
    transcriptTailUuid(sessionId) {
      return readTranscriptTailUuid(
        sessionService.getSessionTranscriptPath(sessionId),
      );
    },
  };
}

/**
 * Byte window for the dispatch-marker read: only the trailing record
 * matters, so the hot admission path never reads (or JSON-parses) a whole
 * multi-megabyte transcript. A final record larger than the window (or a
 * torn tail) simply yields no marker — admission and reconciliation both
 * degrade to the marker-less evidence chain.
 */
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

/**
 * Uuid of the transcript's last record, or `undefined` without readable
 * evidence (missing file, empty file, torn/corrupt tail). Best-effort by
 * contract: any failure maps to "no marker", never to an admission error.
 */
export function readTranscriptTailUuid(
  transcriptPath: string,
): string | undefined {
  let contents: string;
  try {
    const size = statSync(transcriptPath).size;
    if (size === 0) return undefined;
    const windowBytes = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(windowBytes);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buffer, 0, windowBytes, size - windowBytes);
    } finally {
      closeSync(fd);
    }
    contents = buffer.toString('utf8');
  } catch {
    return undefined;
  }
  const lines = contents.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined || line.length === 0) continue;
    try {
      const uuid = (JSON.parse(line) as { uuid?: unknown }).uuid;
      return typeof uuid === 'string' && uuid.length > 0 ? uuid : undefined;
    } catch {
      return undefined; // Torn or corrupt final line: no reliable marker.
    }
  }
  return undefined;
}

export function danglingPromptReconciliationTarget(
  records: readonly PromptLedgerRecord[],
): SessionPromptReconciliationTarget | undefined {
  const dangling = danglingInFlightPromptIds(records);
  if (dangling.length !== 1) return undefined;
  const promptId = dangling[0];
  if (promptId === undefined) return undefined;
  const settledPromptIds = new Set(
    records.filter(isPromptLedgerTerminalRecord).map((r) => r.promptId),
  );
  let admission: PromptLedgerInFlightRecord | undefined;
  for (const record of records) {
    if (
      !isPromptLedgerTerminalRecord(record) &&
      !settledPromptIds.has(record.promptId)
    ) {
      admission = record;
    }
  }
  if (admission === undefined || admission.promptId !== promptId) {
    return undefined;
  }
  let latestOtherTerminalAt = 0;
  let wedgedOtherTerminal = false;
  for (const record of records) {
    if (isPromptLedgerTerminalRecord(record) && record.promptId !== promptId) {
      wedgedOtherTerminal ||= record.code === 'prompt_deadline_exceeded';
      latestOtherTerminalAt = Math.max(latestOtherTerminalAt, record.at);
    }
  }
  return {
    v: 1,
    promptId,
    at: admission.at,
    ...(admission.tailUuid !== undefined
      ? { tailUuid: admission.tailUuid }
      : {}),
    latestOtherTerminalAt,
    wedgedOtherTerminal,
  };
}

export async function readDanglingPromptReconciliationTarget(
  sessionService: SessionService,
  sessionId: string,
): Promise<SessionPromptReconciliationTarget | undefined> {
  try {
    return danglingPromptReconciliationTarget(
      await readPromptLedgerRecordsAsync(
        sessionService.getPromptLedgerPath(sessionId),
        { maxBytes: RECONCILE_LEDGER_MAX_BYTES },
      ),
    );
  } catch {
    return undefined;
  }
}

/**
 * Maximum ledger size reconciled on cold `POST /session/:id/load`. Both the
 * initial read and the TOCTOU refetch fail closed above this ceiling so an
 * unbounded or planted `.ledger.jsonl` cannot drive a large allocation while
 * keeping exact whole-ledger dangling-prompt and length-equality TOCTOU
 * semantics intact for normal sessions (1 MiB holds ~5,000–10,000 records).
 */
export const RECONCILE_LEDGER_MAX_BYTES = 1024 * 1024;

function warnIfLedgerOversized(
  error: unknown,
  sessionId: string,
  phase: 'initial' | 'refetch',
): void {
  if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EFBIG') {
    return;
  }
  writeStderrLineSafe(
    `qwen serve: skipped prompt-ledger reconciliation (${phase} read exceeded ${RECONCILE_LEDGER_MAX_BYTES} bytes, session=${sessionId})`,
  );
}

/**
 * Close the loop for prompts left `in_flight` by a daemon that died before
 * publishing (and persisting) their terminal. Called on the cold
 * `POST /session/:id/load` path after `bridge.loadSession` returned:
 *
 * - dangling detection on the ledger (a prompt with `in_flight` and no
 *   terminal);
 * - `detectTurnInterruption` on the transcript tail decides the outcome;
 * - the verdict is appended back to the ledger so the response (and every
 *   later load) sees it.
 *
 * Attribution is guarded four ways (each mirrors a concrete wrong-terminal
 * probe; see the design doc): the dispatch marker (when admission recorded
 * the transcript tail uuid, the target must have written a visible record
 * beyond it — an identity check immune to clock skew), the temporal
 * evidence measured on the same projection the verdict uses, a compression
 * checkpoint after the target's admission voiding the evidence chain, and
 * under FIFO admission the visible tail being strictly newer than every
 * other prompt's settled terminal (a same-millisecond tail, and any tail
 * behind a `prompt_deadline_exceeded` terminal whose wedged turn may still
 * be writing, cannot be attributed).
 *
 * Fail-closed invariant: when the outcome cannot be attributed with
 * confidence, nothing is appended and the prompt stays "unknown" — a
 * wrong terminal is never synthesized.
 */
export async function reconcileDanglingPromptTerminals(
  sessionService: SessionService,
  sessionId: string,
  projectedReconciliation?: SessionPromptReconciliationResult,
): Promise<void> {
  const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
  let records: PromptLedgerRecord[];
  try {
    records = await readPromptLedgerRecordsAsync(ledgerPath, {
      maxBytes: RECONCILE_LEDGER_MAX_BYTES,
    });
  } catch (error) {
    warnIfLedgerOversized(error, sessionId, 'initial');
    return; // Unreadable or oversized ledger: no evidence, fail-closed.
  }
  const snapshotLength = records.length;
  const dangling = danglingInFlightPromptIds(records);
  if (dangling.length === 0) return;
  // Fail closed on multiple dangling prompts. Under FIFO admission the
  // visible transcript tail belongs to the OLDEST running prompt, but with
  // several prompts dangling the tail's owner cannot be verified (the
  // queued ones never wrote a turn): synthesizing a terminal for any of
  // them — including the newest — could attribute an earlier prompt's turn
  // to the wrong id. They all stay `unknown`
  // (see docs/design/2026-08-19-prompt-terminal-ledger-design.md).
  if (dangling.length > 1) return;
  const target = dangling[0];
  if (target === undefined) return;
  // Attribution guard: skip the in_flight records of prompts that settled
  // (a terminal record exists for them) and require the last remaining
  // in_flight record to be target's own admission. In `[A if, B if,
  // B cancelled]` (B queued then cancelled while A still ran) the tail
  // belongs to A even though B's in_flight is the later record — the naive
  // "last in_flight must match target" guard wrongly vetoed A with B's
  // settled in_flight.
  const settledPromptIds = new Set(
    records.filter(isPromptLedgerTerminalRecord).map((r) => r.promptId),
  );
  let targetAdmission: PromptLedgerInFlightRecord | undefined;
  for (const record of records) {
    if (
      !isPromptLedgerTerminalRecord(record) &&
      !settledPromptIds.has(record.promptId)
    ) {
      targetAdmission = record;
    }
  }
  if (targetAdmission === undefined || targetAdmission.promptId !== target) {
    return;
  }
  const reconciliationTarget = danglingPromptReconciliationTarget(records);
  if (
    reconciliationTarget !== undefined &&
    projectedReconciliation?.at === reconciliationTarget.at &&
    projectedReconciliation.tailUuid === reconciliationTarget.tailUuid &&
    projectedReconciliation.latestOtherTerminalAt ===
      reconciliationTarget.latestOtherTerminalAt &&
    projectedReconciliation.wedgedOtherTerminal ===
      reconciliationTarget.wedgedOtherTerminal &&
    projectedReconciliation.promptId === target
  ) {
    if (projectedReconciliation.outcome === 'unknown') return;
    await appendReconciledTerminal(
      ledgerPath,
      sessionId,
      snapshotLength,
      target,
      projectedReconciliation.outcome,
    );
    return;
  }
  let resumed: ResumedSessionData | undefined;
  try {
    resumed = await sessionService.loadSession(sessionId);
  } catch {
    return; // Degraded transcript: fail-closed.
  }
  if (resumed === undefined) return;
  const messages = resumed.conversation.messages;
  if (!reconciliationTarget) return;
  const { apiHistory, completedToolCallIds } =
    buildSessionHistoryFromConversation(resumed.conversation);
  const outcome = classifySessionPromptReconciliation({
    target: reconciliationTarget,
    messages,
    apiHistory,
    completedToolCallIds,
  });
  if (outcome === 'unknown') return;
  await appendReconciledTerminal(
    ledgerPath,
    sessionId,
    snapshotLength,
    target,
    outcome,
  );
}

async function appendReconciledTerminal(
  ledgerPath: string,
  sessionId: string,
  snapshotLength: number,
  promptId: string,
  outcome: 'completed' | 'interrupted',
): Promise<void> {
  // An unchanged length proves no newer input landed during restore, so the
  // precomputed verdict cannot be stamped onto a different prompt's tail.
  let refetch: PromptLedgerRecord[];
  try {
    refetch = await readPromptLedgerRecordsAsync(ledgerPath, {
      maxBytes: RECONCILE_LEDGER_MAX_BYTES,
    });
  } catch (error) {
    warnIfLedgerOversized(error, sessionId, 'refetch');
    return;
  }
  if (refetch.length !== snapshotLength) return;
  const record: PromptLedgerTerminalRecord =
    outcome === 'interrupted'
      ? {
          v: 1,
          promptId,
          terminal: 'interrupted',
          code: 'daemon_lost',
          at: Date.now(),
        }
      : {
          v: 1,
          promptId,
          terminal: 'completed',
          stopReason: 'reconstructed_from_transcript',
          at: Date.now(),
        };
  try {
    appendPromptLedgerRecord(ledgerPath, record);
    notifyRestartRecoveryLedgerChanged(ledgerPath);
  } catch {
    // Best-effort: the dangling prompt stays unknown.
  }
}

/**
 * Tail byte window for load-response reads. Records are ~150 bytes and the
 * response caps at 64 terminals, so 256 KiB holds hundreds of terminals even
 * with in_flight lines interleaved — the response is the full trailing
 * window for any realistic session while the per-load hot path never reads
 * (or JSON-parses) a whole multi-megabyte ledger. Sessions whose ledger
 * outgrows the window return a best-effort subset, which the response
 * contract already allows.
 */
const RECENT_TERMINALS_TAIL_BYTES = 256 * 1024;

/**
 * The most recent ledger terminals for the load response, or `undefined`
 * when there is no ledger evidence (field omitted entirely — old clients
 * and no-ledger sessions see the exact pre-existing response shape).
 */
export async function readRecentPromptTerminals(
  sessionService: SessionService,
  sessionId: string,
): Promise<PromptLedgerTerminalRecord[] | undefined> {
  try {
    const terminals = recentPromptTerminalRecords(
      await readPromptLedgerRecordsAsync(
        sessionService.getPromptLedgerPath(sessionId),
        { tailBytes: RECENT_TERMINALS_TAIL_BYTES },
      ),
    );
    return terminals.length > 0 ? terminals : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Attach `promptTerminals` to a load response. Kept as a wrapper (rather
 * than mutating the bridge's `BridgeRestoredSession` type) so the serve
 * layer owns this response extension alone.
 */
export function withPromptTerminals<T extends BridgeRestoredSession>(
  session: T,
  terminals: readonly PromptLedgerTerminalRecord[] | undefined,
): T | (T & { promptTerminals: PromptLedgerTerminalRecord[] }) {
  if (terminals === undefined || terminals.length === 0) return session;
  return { ...session, promptTerminals: [...terminals] };
}
