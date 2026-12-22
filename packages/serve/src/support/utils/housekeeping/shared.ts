/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  DEFAULT_OPENAI_LOG_RETENTION_DAYS,
  resolveOpenAILogDir,
} from '@qwen-code/qwen-code-core/utils/openaiLogger.js';
import { DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS } from '@qwen-code/qwen-code-core/services/project-dir-cleanup.js';
import { isValidSessionId } from '../../config/session-id.js';
import { cleanupOldOpenAILogs, getCutoffDate } from './cleanup.js';
import { runThrottledOnce } from './throttledOnce.js';

const debugLogger = createDebugLogger('HOUSEKEEPING');

export const STARTUP_DELAY_MS = 10 * 60 * 1000;
export const RECURRING_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const CATCHUP_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
export const STARTUP_DELAY_CATCHUP_MS = 60 * 1000;

export const FILE_HISTORY_MARKER = '.file-history-cleanup';
const SUBAGENT_MARKER = '.subagent-cleanup';
const OPENAI_LOGS_MARKER = '.openai-logs-cleanup';
const DEBUG_LOGS_MARKER = '.debug-logs-cleanup';
const EMPTY_PROJECTS_MARKER = '.empty-projects-cleanup';

// Fixed non-UUID session ids whose debug logs land in the same sweep directory:
// sessionIdContext.run('workspace-mcp-discovery') and the 'transcript-replay'
// fallback (acpAgent.ts), `new Config({ sessionId: 'daemon-transcript-replay' })`
// (history-replay-page.ts), and `new Config({ sessionId: 'mcp-reconnect' })`
// (commands/mcp/reconnect.ts). Those stems fail isValidSessionId, and each is
// one fixed-name file appended across every run with no rotation — so they
// would grow unbounded in exactly the directory this pass keeps bounded. Sweep
// them by name; the mtime cutoff already protects a file still being appended.
const PSEUDO_DEBUG_SESSION_STEMS: ReadonlySet<string> = new Set([
  'daemon-transcript-replay',
  'mcp-reconnect',
  'transcript-replay',
  'workspace-mcp-discovery',
]);

export function canonicalizePath(pathname: string): string {
  try {
    return realpathSync.native(pathname);
  } catch {
    const parent = dirname(pathname);
    if (parent === pathname) return pathname;
    return join(canonicalizePath(parent), basename(pathname));
  }
}

function pathEscapesCanonicalDir(
  pathname: string,
  canonicalDir: string,
): boolean {
  const rel = relative(canonicalDir, pathname);
  return (
    rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  );
}

function pathEntersCanonicalWorkspace(
  nominalPath: string,
  canonicalWorkingDir: string,
): boolean {
  if (!pathEscapesCanonicalDir(nominalPath, canonicalWorkingDir)) return true;
  let current = nominalPath;
  for (;;) {
    const canonicalCurrent = canonicalizePath(current);
    if (
      canonicalCurrent === canonicalWorkingDir ||
      !pathEscapesCanonicalDir(canonicalCurrent, canonicalWorkingDir)
    ) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export function isHousekeepingDebugLogSessionStem(value: string): boolean {
  return isValidSessionId(value) || PSEUDO_DEBUG_SESSION_STEMS.has(value);
}

export function getEmptyProjectsCutoffDate(cleanupPeriodDays: number): Date {
  return new Date(
    Math.max(
      getCutoffDate(cleanupPeriodDays).getTime(),
      Date.now() - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS,
    ),
  );
}

export interface HousekeepingSettingsView {
  readonly isTrusted: boolean;
  readonly merged: {
    readonly general?: { readonly cleanupPeriodDays?: number };
    readonly model?: {
      readonly openAILoggingDir?: string;
      readonly openAILogRetentionDays?: number;
    };
  };
  readonly system?: {
    readonly settings: {
      readonly model?: { readonly openAILogRetentionDays?: number };
    };
  };
  readonly user?: {
    readonly settings: {
      readonly model?: { readonly openAILogRetentionDays?: number };
    };
  };
  readonly systemDefaults?: {
    readonly settings: {
      readonly model?: { readonly openAILogRetentionDays?: number };
    };
  };
  readonly workspace?: {
    readonly settings: {
      readonly model?: { readonly openAILogRetentionDays?: number };
    };
  };
}

export interface OpenAILogCleanupTarget {
  logDir: string;
  retentionDays: number;
  confinedToDir?: string;
}

export async function needsCatchUp(markerPath: string): Promise<boolean> {
  try {
    const s = await stat(markerPath);
    return Math.abs(Date.now() - s.mtimeMs) > CATCHUP_THRESHOLD_MS;
  } catch {
    return true;
  }
}

export function getSubagentMarkerPath(
  qwenDir: string,
  projectDir: string,
): string {
  const projectKey = createHash('sha256')
    .update(projectDir)
    .digest('hex')
    .slice(0, 16);
  return join(qwenDir, `${SUBAGENT_MARKER}-${projectKey}`);
}

export function getOpenAILogsMarkerPath(
  qwenDir: string,
  logDir: string,
): string {
  const logDirKey = createHash('sha256')
    .update(logDir)
    .digest('hex')
    .slice(0, 16);
  return join(qwenDir, `${OPENAI_LOGS_MARKER}-${logDirKey}`);
}

export function getDebugLogsMarkerPath(
  qwenDir: string,
  debugDir: string,
): string {
  const debugDirKey = createHash('sha256')
    .update(debugDir)
    .digest('hex')
    .slice(0, 16);
  return join(qwenDir, `${DEBUG_LOGS_MARKER}-${debugDirKey}`);
}

export function getEmptyProjectsMarkerPath(
  qwenDir: string,
  projectsDir: string,
): string {
  const projectsDirKey = createHash('sha256')
    .update(projectsDir)
    .digest('hex')
    .slice(0, 16);
  return join(qwenDir, `${EMPTY_PROJECTS_MARKER}-${projectsDirKey}`);
}

export function resolveOpenAILogCleanupTarget(
  settings: HousekeepingSettingsView,
  workingDir: string,
  overrideCustomLogDir?: string,
  onRefusedDir?: (canonicalLogDir: string) => void,
): OpenAILogCleanupTarget | undefined {
  try {
    const customLogDir =
      overrideCustomLogDir || settings.merged.model?.openAILoggingDir;
    const canonicalWorkingDir = canonicalizePath(workingDir);
    const nominalLogDir = resolveOpenAILogDir(
      customLogDir,
      canonicalWorkingDir,
    );
    const logDir = canonicalizePath(nominalLogDir);
    const systemRetention =
      settings.system?.settings.model?.openAILogRetentionDays;
    const workspaceRetention = settings.isTrusted
      ? settings.workspace?.settings.model?.openAILogRetentionDays
      : undefined;
    if (
      customLogDir &&
      workspaceRetention !== undefined &&
      systemRetention === undefined &&
      settings.user?.settings.model?.openAILogRetentionDays === undefined &&
      settings.systemDefaults?.settings.model?.openAILogRetentionDays ===
        undefined
    ) {
      debugLogger.error(
        'workspace-scoped openAILogRetentionDays is unsafe with a custom openAILoggingDir; skipping cleanup',
      );
      onRefusedDir?.(logDir);
      return undefined;
    }
    const retentionDays = customLogDir
      ? (systemRetention ??
        settings.user?.settings.model?.openAILogRetentionDays ??
        settings.systemDefaults?.settings.model?.openAILogRetentionDays ??
        DEFAULT_OPENAI_LOG_RETENTION_DAYS)
      : (settings.merged.model?.openAILogRetentionDays ??
        DEFAULT_OPENAI_LOG_RETENTION_DAYS);
    const customLogDirInsideWorkspace = pathEntersCanonicalWorkspace(
      nominalLogDir,
      canonicalWorkingDir,
    );
    const requiresWorkspaceConfinement =
      !settings.isTrusted && (!customLogDir || customLogDirInsideWorkspace);
    if (
      requiresWorkspaceConfinement &&
      pathEscapesCanonicalDir(logDir, canonicalWorkingDir)
    ) {
      debugLogger.error(
        `default OpenAI log dir escapes its untrusted workspace; skipping cleanup of ${logDir}`,
      );
      onRefusedDir?.(logDir);
      return undefined;
    }
    return {
      logDir,
      retentionDays,
      ...(requiresWorkspaceConfinement
        ? { confinedToDir: canonicalWorkingDir }
        : {}),
    };
  } catch (err) {
    debugLogger.error(
      'failed to resolve OpenAI log cleanup target; skipping',
      err,
    );
    return undefined;
  }
}

export async function runOpenAILogCleanup(
  target: OpenAILogCleanupTarget,
  markerPath: string,
  signal?: AbortSignal,
) {
  return runThrottledOnce(
    {
      name: 'openai-logs-cleanup',
      markerPath,
      lockPath: markerPath + '.lock',
    },
    async () => {
      const r = await cleanupOldOpenAILogs({
        logDir: target.logDir,
        cutoffDate: getCutoffDate(target.retentionDays),
        ...(target.confinedToDir
          ? { confinedToDir: target.confinedToDir }
          : {}),
        signal,
      });
      debugLogger.debug(
        `openai-logs: removed=${r.removed} errors=${r.errors} completed=${r.completed}`,
      );
      return !r.completed || signal?.aborted ? false : undefined;
    },
  );
}
