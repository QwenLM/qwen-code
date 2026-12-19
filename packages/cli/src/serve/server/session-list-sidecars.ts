/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readSessionArtifactSummarySidecarAsync } from '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js';
import { readSessionGoalSidecar } from '@qwen-code/qwen-code-core/services/session-goal-sidecar.js';
import type {
  SessionArchiveState,
  SessionService,
} from '@qwen-code/qwen-code-core';
import {
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecordsAsync,
} from '@qwen-code/acp-bridge/promptLedger';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';

/**
 * Enrich persisted session summaries with the restorable artifact count from
 * the summary sidecar so the header entry can show it at click time. Same
 * best-effort pattern as `enrichPrSidecars`: a missing or unreadable
 * sidecar is an UNKNOWN count, not zero artifacts, and leaves the field
 * unset. Runs before the live merge; a live entry's own count supersedes it.
 */
export async function enrichArtifactSummaries(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
  onObservedFile?: (sessionId: string) => void,
): Promise<void> {
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    let count: number | undefined;
    try {
      const sidecarPath = sessionService.getArtifactSummaryPathForArchiveState(
        sessionId,
        archiveState,
      );
      // Yield between reads so a cancelled page stops doing work promptly.
      const sidecar = signal
        ? await readSessionArtifactSummarySidecarAsync(sidecarPath, { signal })
        : await readSessionArtifactSummarySidecarAsync(sidecarPath);
      if (sidecar !== undefined) onObservedFile?.(sessionId);
      count = sidecar?.artifactCount;
    } catch {
      signal?.throwIfAborted();
      onObservedFile?.(sessionId);
      count = undefined;
    }
    if (count !== undefined && count > 0) {
      bySessionId.set(sessionId, { ...summary, artifactCount: count });
    }
  }
}

/**
 * Enrich persisted session summaries with the goal list projection from
 * sidecar files, so the sidebar marker survives daemon restarts and shows
 * for unloaded/archived sessions the live-only Goals listing cannot see.
 * Same pattern as `enrichPrSidecars`; disk-only, no IPC probes. An
 * absent or unreadable sidecar leaves `goal` unset (no marker).
 */
export async function enrichGoalSidecars(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
  onObservedFile?: (sessionId: string) => void,
): Promise<void> {
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    let sidecar: Awaited<ReturnType<typeof readSessionGoalSidecar>>;
    try {
      const sidecarPath = sessionService.getGoalSessionPathForArchiveState(
        sessionId,
        archiveState,
      );
      sidecar = signal
        ? await readSessionGoalSidecar(sidecarPath, { signal })
        : await readSessionGoalSidecar(sidecarPath);
      if (sidecar !== null) onObservedFile?.(sessionId);
    } catch {
      signal?.throwIfAborted();
      onObservedFile?.(sessionId);
      sidecar = null;
    }
    if (sidecar) {
      bySessionId.set(sessionId, {
        ...summary,
        goal: {
          status: sidecar.status,
          objective: sidecar.objective,
          updatedAt: new Date(sidecar.updatedAt).toISOString(),
        },
      });
    }
  }
}

/**
 * Teardown flush codes: `flushPromptTerminals` publishes an `error` terminal
 * with one of these codes for every still-pending prompt when the daemon
 * shuts down, the agent channel exits, or the session is closed/killed. The
 * turn was cut off by teardown, not by a model failure, so the session can
 * offer "Continue execution" on its next load.
 */
const CONTINUATION_TEARDOWN_CODES = new Set([
  'daemon_shutdown',
  'channel_closed',
  'session_closed',
  'session_killed',
]);

/**
 * Only the ledger's last record decides, so a small tail window suffices;
 * the reader drops a torn final line and falls back to the previous record.
 */
const CONTINUATION_LEDGER_TAIL_BYTES = 4 * 1024;

/**
 * Enrich persisted summaries with prompt-ledger continuation evidence so the
 * sidebar can mark sessions whose latest prompt was cut off mid-flight. Same
 * pattern as `enrichPrSidecars`; active sessions only — the ledger path
 * is the active one, and archived conversations are closed. Fail-closed: an
 * unreadable ledger leaves the field absent.
 */
export async function enrichPromptContinuation(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
  onObservedFile?: (sessionId: string) => void,
): Promise<void> {
  if (archiveState !== 'active') return;
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    let records: Awaited<ReturnType<typeof readPromptLedgerRecordsAsync>>;
    try {
      records = await readPromptLedgerRecordsAsync(
        sessionService.getPromptLedgerPath(sessionId),
        {
          tailBytes: CONTINUATION_LEDGER_TAIL_BYTES,
          ...(signal ? { signal } : {}),
        },
      );
    } catch {
      signal?.throwIfAborted();
      onObservedFile?.(sessionId);
      continue;
    }
    if (records.length > 0) onObservedFile?.(sessionId);
    const last = records[records.length - 1];
    if (!last) continue;
    const cutOff = !isPromptLedgerTerminalRecord(last)
      ? true // dangling admission: no terminal ever landed
      : last.terminal === 'interrupted' ||
        (last.terminal === 'error' &&
          last.code !== undefined &&
          CONTINUATION_TEARDOWN_CODES.has(last.code));
    if (cutOff) {
      bySessionId.set(sessionId, { ...summary, needsContinuation: true });
    }
  }
}
