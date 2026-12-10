/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { resolveOpenAILogDir } from '@qwen-code/qwen-code-core/utils/openaiLogger.js';
import { cleanupOldOpenAILogs, getCutoffDate } from './cleanup.js';
import { runThrottledOnce } from './throttledOnce.js';

const debugLogger = createDebugLogger('HOUSEKEEPING');

export const STARTUP_DELAY_MS = 10 * 60 * 1000;
export const RECURRING_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const CATCHUP_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
export const STARTUP_DELAY_CATCHUP_MS = 60 * 1000;
export const DEFAULT_OPENAI_LOG_RETENTION_DAYS = 7;

export const FILE_HISTORY_MARKER = '.file-history-cleanup';
const SUBAGENT_MARKER = '.subagent-cleanup';
const OPENAI_LOGS_MARKER = '.openai-logs-cleanup';
const DEBUG_LOGS_MARKER = '.debug-logs-cleanup';
const EMPTY_PROJECTS_MARKER = '.empty-projects-cleanup';

// ACP binds two fixed non-UUID session-id contexts whose debug logs land in
// the same sweep directory: sessionIdContext.run('workspace-mcp-discovery')
// and the 'transcript-replay' fallback (acpAgent.ts). Those stems fail
// isValidSessionId, and each is one fixed-name file appended across every
// run with no rotation — so they would grow unbounded in exactly the
// directory this pass keeps bounded. Sweep them by name; the mtime cutoff
// already protects a file still being appended to.
export const PSEUDO_DEBUG_SESSION_STEMS: ReadonlySet<string> = new Set([
  'transcript-replay',
  'workspace-mcp-discovery',
]);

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
}

export async function needsCatchUp(markerPath: string): Promise<boolean> {
  try {
    const s = await stat(markerPath);
    return Date.now() - s.mtimeMs > CATCHUP_THRESHOLD_MS;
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
): OpenAILogCleanupTarget | undefined {
  try {
    const customLogDir =
      overrideCustomLogDir ?? settings.merged.model?.openAILoggingDir;
    const systemRetention =
      settings.system?.settings.model?.openAILogRetentionDays;
    const workspaceRetention = settings.isTrusted
      ? settings.workspace?.settings.model?.openAILogRetentionDays
      : undefined;
    if (
      customLogDir &&
      workspaceRetention !== undefined &&
      systemRetention === undefined
    ) {
      debugLogger.error(
        'workspace-scoped openAILogRetentionDays is unsafe with a custom openAILoggingDir; skipping cleanup',
      );
      return undefined;
    }
    const retentionDays = customLogDir
      ? (systemRetention ??
        settings.user?.settings.model?.openAILogRetentionDays ??
        settings.systemDefaults?.settings.model?.openAILogRetentionDays ??
        DEFAULT_OPENAI_LOG_RETENTION_DAYS)
      : (settings.merged.model?.openAILogRetentionDays ??
        DEFAULT_OPENAI_LOG_RETENTION_DAYS);
    return {
      logDir: resolveOpenAILogDir(customLogDir, workingDir),
      retentionDays,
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
        signal,
      });
      debugLogger.debug(
        `openai-logs: removed=${r.removed} errors=${r.errors} completed=${r.completed}`,
      );
      return r.completed ? undefined : false;
    },
  );
}
