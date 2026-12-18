/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type { SessionLocation } from '@qwen-code/qwen-code-core';
import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core/services/session-errors.js';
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

const MAX_CHATS_DIR_CACHE_ENTRIES = 32;
// Guard against coarse filesystem timestamp ticks (same-tick directory writes
// that leave mtime/ctime unchanged, matching Git's racily-clean rule).
const CHATS_DIR_RACILY_CLEAN_MS = 50;

interface ChatsDirIndexEntry {
  sig: string;
  filesByLower: Map<string, string[]>;
}

type ChatsDirIndexResult =
  | { kind: 'indexed'; filesByLower: Map<string, string[]> }
  | { kind: 'missing' }
  | { kind: 'uncacheable' };

const chatsDirIndexCache = new Map<string, ChatsDirIndexEntry>();

function touchLruEntry(key: string, entry: ChatsDirIndexEntry): void {
  chatsDirIndexCache.delete(key);
  chatsDirIndexCache.set(key, entry);
  if (chatsDirIndexCache.size > MAX_CHATS_DIR_CACHE_ENTRIES) {
    const oldest = chatsDirIndexCache.keys().next().value;
    if (oldest !== undefined) {
      chatsDirIndexCache.delete(oldest);
    }
  }
}

async function readChatsDirIndex(
  dirPath: string,
  nowMs: () => number,
): Promise<ChatsDirIndexResult> {
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      chatsDirIndexCache.delete(dirPath);
      return { kind: 'missing' };
    }
    return { kind: 'uncacheable' };
  }
  if (!st.isDirectory()) {
    chatsDirIndexCache.delete(dirPath);
    return { kind: 'uncacheable' };
  }

  const latestChangeMs = Math.max(st.mtimeMs, st.ctimeMs);
  if (nowMs() - latestChangeMs < CHATS_DIR_RACILY_CLEAN_MS) {
    chatsDirIndexCache.delete(dirPath);
    return { kind: 'uncacheable' };
  }

  const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
  const cached = chatsDirIndexCache.get(dirPath);
  if (cached && cached.sig === sig) {
    touchLruEntry(dirPath, cached);
    return { kind: 'indexed', filesByLower: cached.filesByLower };
  }

  let fileNames: string[];
  try {
    fileNames = await fs.promises.readdir(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      chatsDirIndexCache.delete(dirPath);
      return { kind: 'missing' };
    }
    return { kind: 'uncacheable' };
  }

  const filesByLower = new Map<string, string[]>();
  for (const fileName of fileNames) {
    if (!SESSION_FILE_PATTERN.test(fileName)) continue;
    const lower = fileName.toLowerCase();
    const id = fileName.slice(0, -'.jsonl'.length);
    const list = filesByLower.get(lower);
    if (list) {
      list.push(id);
    } else {
      filesByLower.set(lower, [id]);
    }
  }

  touchLruEntry(dirPath, { sig, filesByLower });
  return { kind: 'indexed', filesByLower };
}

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
};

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
    service: SessionService,
    id: string,
  ) => Promise<string | undefined> = resolvePersistedSessionIdForRestore,
  options?: ResolvePersistedSessionIdOptions,
): Promise<string | undefined> {
  if (
    !SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`) ||
    typeof sessionService.getChatsDirForArchiveState !== 'function' ||
    typeof sessionService.getSessionLocation !== 'function'
  ) {
    return fallbackResolve(sessionService as SessionService, sessionId);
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
    return fallbackResolve(sessionService as SessionService, sessionId);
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
    return fallbackResolve(sessionService as SessionService, sessionId);
  }

  const candidateSessionId = activeMatches[0] ?? archivedMatches[0]!;
  const location = await sessionService.getSessionLocation(candidateSessionId);
  if (location === 'active' || location === 'archived') {
    return candidateSessionId;
  }

  return fallbackResolve(sessionService as SessionService, sessionId);
}

export function clearChatsDirIndexCacheForTesting(): void {
  chatsDirIndexCache.clear();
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
    onSlowSummary: (summary, totalMs) => {
      const line = summary.replace(
        'Slow session_restore (',
        `Slow session_restore[${action}] (`,
      );
      debugLogger.warn(line);
      writeStderr(line);
      options?.onSlowSummary?.(line, totalMs);
    },
  });
}
