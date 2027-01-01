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
import { CONTINUATION_TEARDOWN_CODES } from '../prompt-interruption.js';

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

// Rows whose worktree sidecar exists but the checkout marker is missing (so the
// row renders without a worktree). The checkout path rides beside the summary
// so ETag records can revalidate the marker without re-reading every sidecar.
const pendingWorktreeMarkerPaths = new WeakMap<
  Readonly<BridgeSessionSummary>,
  string
>();

export function markWorktreeMarkerMissing(
  sessionId: string,
  summary: BridgeSessionSummary,
  bySessionId: Map<string, BridgeSessionSummary>,
  worktreePath: string,
): void {
  if (!summary.worktree) {
    pendingWorktreeMarkerPaths.set(summary, worktreePath);
    return;
  }
  const stripped = { ...summary };
  delete stripped.worktree;
  delete stripped.dependsOnSessionIds;
  bySessionId.set(sessionId, stripped);
  pendingWorktreeMarkerPaths.set(stripped, worktreePath);
}

export function getPendingWorktreeMarkerPath(
  session: Readonly<BridgeSessionSummary>,
): string | undefined {
  return pendingWorktreeMarkerPaths.get(session);
}

export function carryPendingWorktreeMarkerPath(
  target: BridgeSessionSummary,
  ...sources: Array<Readonly<BridgeSessionSummary> | undefined>
): void {
  if (target.worktree !== undefined) return;
  for (const source of sources) {
    const worktreePath =
      source !== undefined ? pendingWorktreeMarkerPaths.get(source) : undefined;
    if (worktreePath !== undefined) {
      pendingWorktreeMarkerPaths.set(target, worktreePath);
      return;
    }
  }
}
