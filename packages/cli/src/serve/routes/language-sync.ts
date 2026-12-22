/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  getCurrentLanguage,
  setLanguageAsync,
} from '@qwen-code/serve/support/i18n/index.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

export interface LanguageRefreshSummary {
  runtimes: number;
  sessions: number;
  failed: number;
}

/**
 * Resolves the merged UI language after a settings write. Returns undefined
 * when the settings file cannot be read back, so live sessions are not
 * switched to a guessed value.
 */
export function readEffectiveUiLanguage(
  workspaceCwd: string,
  workspaceTrusted = true,
): string | undefined {
  try {
    const configured = loadSettings(workspaceCwd, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !workspaceTrusted,
      workspaceTrusted,
      preserveInvalidWorkspaceSettings: true,
    }).merged.general?.language;
    return typeof configured === 'string' ? configured : 'auto';
  } catch (error) {
    writeStderrLine(
      `qwen serve: language settings reload failed for ${workspaceCwd}: ${String(error)}`,
    );
    return undefined;
  }
}

/**
 * Switches the daemon process i18n plus every trusted runtime for a
 * process-global (user-scope) language change, then announces the change.
 */
export async function syncUserLanguage(params: {
  workspaceRegistry: WorkspaceRegistry;
  language: string;
  syncOutputLanguage: boolean;
  outputLanguage?: string | null;
  clientId?: string;
  logLabel: string;
  /**
   * Per-runtime effective language after a user-scope reset. Workspace
   * overrides can differ between runtimes, so a reset must not broadcast the
   * requesting workspace's fallback to every other workspace.
   */
  resolveRuntimeLanguage?: (runtime: WorkspaceRuntime) => string | undefined;
}): Promise<{ language: string; refresh: LanguageRefreshSummary }> {
  const {
    workspaceRegistry,
    language,
    syncOutputLanguage,
    outputLanguage = null,
    clientId,
    logLabel,
    resolveRuntimeLanguage,
  } = params;

  // The daemon's own i18n drives server-generated strings; runtimes
  // switch theirs during the fan-out. Best-effort either way.
  try {
    await setLanguageAsync(language);
  } catch (err) {
    writeStderrLine(
      `qwen serve: ${logLabel} daemon i18n switch failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const resolvedLanguage = getCurrentLanguage();

  // Refresh trusted runtimes. A runtime without a live ACP channel is
  // skipped rather than failed: it has no sessions to refresh and reads
  // the persisted files when its channel next spawns.
  const allRuntimes = workspaceRegistry.list();
  const runtimeLanguages = resolveRuntimeLanguage
    ? new Map(
        allRuntimes.map((runtime) => [
          runtime,
          resolveRuntimeLanguage(runtime),
        ]),
      )
    : undefined;
  const runtimes = allRuntimes.filter((r) => r.trusted);
  const targets: Array<{ runtime: WorkspaceRuntime; language: string }> = [];
  let failed = 0;
  for (const runtime of runtimes) {
    if (!runtimeLanguages) {
      targets.push({ runtime, language });
      continue;
    }
    const runtimeLanguage = runtimeLanguages.get(runtime);
    if (runtimeLanguage === undefined) {
      failed += 1;
      writeStderrLine(
        `qwen serve: ${logLabel} language reload failed for workspace ${runtime.workspaceCwd}; live sync skipped`,
      );
      continue;
    }
    targets.push({ runtime, language: runtimeLanguage });
  }
  const results = await Promise.allSettled(
    targets.map((target) =>
      target.runtime.bridge.setUserLanguage({
        language: target.language,
        syncOutputLanguage,
      }),
    ),
  );
  let refreshedRuntimes = 0;
  let sessions = 0;
  const appliedLanguages = new Map<WorkspaceRuntime, string>();
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      refreshedRuntimes += 1;
      sessions += result.value.sessions;
      failed += result.value.failed;
      appliedLanguages.set(targets[index]!.runtime, result.value.language);
      return;
    }
    if (result.reason instanceof SessionNotFoundError) return;
    failed += 1;
    writeStderrLine(
      `qwen serve: ${logLabel} fan-out failed for workspace ${targets[index]?.runtime.workspaceCwd}: ${
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason)
      }`,
    );
  });

  for (const runtime of allRuntimes) {
    if (runtimeLanguages && runtimeLanguages.get(runtime) === undefined) {
      continue;
    }
    const configuredLanguage = runtimeLanguages?.get(runtime);
    const eventLanguage = runtimeLanguages
      ? (appliedLanguages.get(runtime) ??
        (configuredLanguage && configuredLanguage !== 'auto'
          ? configuredLanguage
          : resolvedLanguage))
      : resolvedLanguage;
    try {
      runtime.bridge.publishWorkspaceEvent({
        type: 'language_changed',
        data: { language: eventLanguage, outputLanguage, userLevel: true },
        ...(clientId ? { originatorClientId: clientId } : {}),
      });
    } catch (err) {
      writeStderrLine(
        `qwen serve: ${logLabel} event publish failed for workspace ${runtime.workspaceCwd}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return {
    language: resolvedLanguage,
    refresh: { runtimes: refreshedRuntimes, sessions, failed },
  };
}

/**
 * Switches one runtime for a workspace-scope language change (selected-runtime
 * scoped: the daemon process i18n is untouched) and announces the change on
 * that runtime only.
 */
export async function syncWorkspaceRuntimeLanguage(params: {
  runtime: WorkspaceRuntime;
  language: string;
  outputOnly?: boolean;
  clientId?: string;
  logLabel: string;
}): Promise<LanguageRefreshSummary> {
  const { runtime, language, clientId, logLabel } = params;
  let failed = 0;
  let sessions = 0;
  let refreshedRuntimes = 0;
  try {
    const result = await runtime.bridge.setUserLanguage({
      language,
      syncOutputLanguage: params.outputOnly === true,
      scope: 'workspace',
      ...(params.outputOnly
        ? { outputOnly: true }
        : { workspaceOverrideRemoved: true }),
    });
    refreshedRuntimes = 1;
    sessions = result.sessions;
    failed = result.failed;
  } catch (error) {
    if (!(error instanceof SessionNotFoundError)) {
      failed = 1;
      writeStderrLine(
        `qwen serve: ${logLabel} workspace language sync failed: ${String(error)}`,
      );
    }
  }
  if (params.outputOnly)
    return { runtimes: refreshedRuntimes, sessions, failed };
  try {
    runtime.bridge.publishWorkspaceEvent({
      type: 'language_changed',
      data: { language, outputLanguage: null },
      ...(clientId ? { originatorClientId: clientId } : {}),
    });
  } catch (error) {
    writeStderrLine(
      `qwen serve: ${logLabel} event publish failed for workspace ${runtime.workspaceCwd}: ${String(error)}`,
    );
  }
  return { runtimes: refreshedRuntimes, sessions, failed };
}
