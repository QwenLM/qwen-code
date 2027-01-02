/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type { SessionLocation } from '@qwen-code/qwen-code-core';
import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import {
  clearChatsDirIndexCacheForTesting,
  readChatsDirIndex,
} from '@qwen-code/qwen-code-core/services/session-dir-index-cache.js';
import type {
  SessionArchiveState,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SESSION_FILE_PATTERN } from '@qwen-code/qwen-code-core/services/session-cursor-utils.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { LoadedSettings } from '../config/settings.js';
import { loadSettingsCached } from '../config/settings-cache.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  createAcpSessionRestoreProfiler,
  type AcpSessionProfileSpan,
  type AcpSessionRestoreProfiler,
} from './acp-session-start-profiler.js';
import { loadSessionSettings } from './workspace-settings.js';

const debugLogger = createDebugLogger('ACP_SESSION_PROFILER');

export const SLOW_ACP_SESSION_RESTORE_THRESHOLD_MS = 500;

export { clearChatsDirIndexCacheForTesting };

/**
 * Fast-path wrapper around `loadSessionSettings`: when `loadDir` resolves to
 * the exact same path as `daemonRoot`, `isDaemonOwnWorkspace` is guaranteed
 * true so we can skip its redundant `realpathSync.native` calls and go straight
 * to the stat-validated `loadSettingsCached`. Different directories still pass
 * through `loadSessionSettings` so worktree/subdir/foreign `.env` isolation
 * stays untouched.
 */
export function loadSessionSettingsForRestore(
  daemonRoot: string,
  loadDir: string,
): LoadedSettings {
  if (path.resolve(daemonRoot) === path.resolve(loadDir)) {
    return loadSettingsCached(loadDir);
  }
  return loadSessionSettings(daemonRoot, loadDir);
}

export type RestoreSessionLookupService = Pick<
  SessionService,
  'findSessionIdIgnoringCase'
> & {
  getChatsDirForArchiveState?: (state: SessionArchiveState) => string;
  getSessionLocation?: (sessionId: string) => Promise<SessionLocation>;
  hasActiveHarnessTranscript?: (sessionId: string) => Promise<boolean>;
};

export const HARNESS_TRANSCRIPT_ACTIVE_ERROR_KIND =
  'harness_transcript_active' as const;

export async function assertSessionHasNoActiveHarnessTranscript(
  sessionService: RestoreSessionLookupService,
  sessionId: string,
): Promise<void> {
  if (typeof sessionService.hasActiveHarnessTranscript !== 'function') {
    return;
  }
  if (await sessionService.hasActiveHarnessTranscript(sessionId)) {
    throw RequestError.internalError(
      { errorKind: HARNESS_TRANSCRIPT_ACTIVE_ERROR_KIND, sessionId },
      `Session "${sessionId}" has an active 1.x (Harness) transcript and cannot be resumed on the 0.x engine. Resume it with the 1.x engine to avoid splitting session history.`,
    );
  }
}

export interface ResolvePersistedSessionIdOptions {
  nowMs?: () => number;
}

export async function resolvePersistedSessionIdForRestore(
  sessionService: RestoreSessionLookupService,
  sessionId: string,
): Promise<string | undefined> {
  try {
    return await sessionService.findSessionIdIgnoringCase(sessionId);
  } catch (error) {
    if (
      error instanceof SessionIdCaseConflictError &&
      error.reason === 'case_conflict' &&
      error.candidateSessionId === sessionId
    ) {
      return sessionId;
    }
    if (error instanceof SessionIdCaseConflictError) {
      throw RequestError.internalError(
        { errorKind: 'session_conflict', sessionId },
        error.message,
      );
    }
    throw error;
  }
}

/**
 * Accelerates `existence_check` for repeated cold loads in the same workspace
 * by caching a stat-validated lowercase filename index of `chats/` and
 * `chats/archive/`.
 *
 * Only an unambiguous single-file hit whose directory stats have settled past
 * the racily-clean window takes the fast path (still verifying readability and
 * project ownership via `getSessionLocation`). Any miss, ambiguity, conflict,
 * freshly mutated directory, or partial mock falls back to `fallbackResolve`
 * so case-conflict, alias-collapse, and not-found semantics remain identical.
 */
export async function resolvePersistedSessionIdForRestoreCached(
  sessionService: RestoreSessionLookupService,
  sessionId: string,
  fallbackResolve: (
    service: RestoreSessionLookupService,
    id: string,
  ) => Promise<string | undefined> = resolvePersistedSessionIdForRestore,
  options?: ResolvePersistedSessionIdOptions,
): Promise<string | undefined> {
  if (
    !SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`) ||
    typeof sessionService.getChatsDirForArchiveState !== 'function' ||
    typeof sessionService.getSessionLocation !== 'function'
  ) {
    return fallbackResolve(sessionService, sessionId);
  }

  const nowMs = options?.nowMs ?? Date.now;
  const activeDir = sessionService.getChatsDirForArchiveState('active');
  const archivedDir = sessionService.getChatsDirForArchiveState('archived');
  const [activeIndex, archivedIndex] = await Promise.all([
    readChatsDirIndex(activeDir, nowMs),
    readChatsDirIndex(archivedDir, nowMs),
  ]);

  if (
    activeIndex.kind === 'uncacheable' ||
    archivedIndex.kind === 'uncacheable'
  ) {
    return fallbackResolve(sessionService, sessionId);
  }

  const expectedLower = `${sessionId}.jsonl`.toLowerCase();
  const activeMatches =
    activeIndex.kind === 'indexed'
      ? (activeIndex.filesByLower.get(expectedLower) ?? [])
      : [];
  const archivedMatches =
    archivedIndex.kind === 'indexed'
      ? (archivedIndex.filesByLower.get(expectedLower) ?? [])
      : [];

  // Require an unambiguous single candidate present in only one archive state.
  // Any miss (0 matches) or potential conflict (multiple spellings or both
  // states) delegates to the authoritative full scan.
  if (activeMatches.length + archivedMatches.length !== 1) {
    return fallbackResolve(sessionService, sessionId);
  }

  const candidateSessionId = activeMatches[0] ?? archivedMatches[0]!;
  const location = await sessionService.getSessionLocation(candidateSessionId);
  if (location === 'active' || location === 'archived') {
    return candidateSessionId;
  }

  return fallbackResolve(sessionService, sessionId);
}

export interface SessionRestoreDiagnosticProfilerOptions {
  slowThresholdMs?: number;
  writeStderr?: (line: string) => void;
  onSlowSummary?: (summary: string, totalMs: number) => void;
}

/**
 * Wraps `createAcpSessionRestoreProfiler` with a 500ms slow-restore threshold
 * and emits a single compact, secret-free stage-breakdown line to both the
 * debug logger and stderr when the threshold is exceeded.
 */
export function createSessionRestoreDiagnosticProfiler(
  span: AcpSessionProfileSpan | undefined,
  action: 'load' | 'resume',
  options?: SessionRestoreDiagnosticProfilerOptions,
): AcpSessionRestoreProfiler {
  const writeStderr = options?.writeStderr ?? writeStderrLineSafe;
  return createAcpSessionRestoreProfiler(span, {
    slowThresholdMs:
      options?.slowThresholdMs ?? SLOW_ACP_SESSION_RESTORE_THRESHOLD_MS,
    summaryLabel: action,
    onSlowSummary: (summary, totalMs) => {
      debugLogger.warn(summary);
      writeStderr(summary);
      options?.onSlowSummary?.(summary, totalMs);
    },
  });
}
