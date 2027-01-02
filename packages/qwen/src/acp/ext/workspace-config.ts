/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/core';
import {
  canonicalizeCwd,
  getSessionAdmissionRoot,
} from './workspace-mcp-control.js';

export interface DetachedConfigOptions {
  /**
   * Skips storage/git and model-provider initialization for settings-only
   * probes such as availability checks.
   */
  readonly skipRuntimeInit?: boolean;
}

export interface WorkspaceConfigHost {
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  getPrimaryDirectory(): string;
  /**
   * Builds a session-less `Config` for `cwd` with storage and model providers
   * ready (no hooks, MCP servers, or transcript). Callers must dispose it.
   */
  createDetachedConfig?: (
    cwd: string,
    options?: DetachedConfigOptions,
  ) => Promise<Config>;
}

export interface ResolvedWorkspaceConfig {
  readonly workspaceCwd: string;
  readonly config: Config;
  readonly detached: boolean;
}

export function resolveRequestedWorkspaceCwd(
  rawCwd: unknown,
  primaryDirectory: string,
): string {
  if (rawCwd === undefined) {
    return primaryDirectory.trim();
  }
  return typeof rawCwd === 'string' ? rawCwd.trim() : '';
}

/**
 * Matches a live session strictly to `requestedCwd` without falling back to
 * any session from another workspace.
 */
export function resolveExactWorkspaceConfig(
  requestedCwd: string | undefined,
  host: Pick<WorkspaceConfigHost, 'getActiveSessionIds' | 'getSessionConfig'>,
): { workspaceCwd: string; config?: Config } {
  const trimmed =
    typeof requestedCwd === 'string' ? requestedCwd.trim() : undefined;
  if (!trimmed) {
    return { workspaceCwd: '', config: undefined };
  }
  const normalizedRequested = canonicalizeCwd(trimmed);
  for (const sessionId of host.getActiveSessionIds()) {
    let config: Config | undefined;
    try {
      config = host.getSessionConfig(sessionId);
    } catch {
      continue;
    }
    if (!config) continue;
    const candidates = [
      getSessionAdmissionRoot(config),
      config.getTargetDir?.(),
      config.getWorkingDir?.(),
    ];
    if (
      candidates.some(
        (dir) =>
          typeof dir === 'string' &&
          dir.length > 0 &&
          canonicalizeCwd(dir) === normalizedRequested,
      )
    ) {
      return { workspaceCwd: trimmed, config };
    }
  }
  return { workspaceCwd: trimmed, config: undefined };
}

/**
 * Runs `run` with a live session's `Config` matching `rawCwd`, or falls back
 * to a detached `Config` for `rawCwd` that is always disposed when `run`
 * settles. Never borrows a session from another workspace.
 */
export async function withWorkspaceConfig<T>(
  rawCwd: unknown,
  host: WorkspaceConfigHost,
  run: (resolved: ResolvedWorkspaceConfig) => Promise<T>,
  signal?: AbortSignal,
  detachedOptions?: DetachedConfigOptions,
): Promise<T | undefined> {
  signal?.throwIfAborted();
  const effectiveCwd = resolveRequestedWorkspaceCwd(
    rawCwd,
    host.getPrimaryDirectory(),
  );
  if (!effectiveCwd) {
    return undefined;
  }
  const { workspaceCwd, config: liveConfig } = resolveExactWorkspaceConfig(
    effectiveCwd,
    host,
  );
  if (liveConfig) {
    return await run({ workspaceCwd, config: liveConfig, detached: false });
  }
  if (!host.createDetachedConfig) {
    return undefined;
  }
  const detachedConfig = detachedOptions
    ? await host.createDetachedConfig(workspaceCwd, detachedOptions)
    : await host.createDetachedConfig(workspaceCwd);
  try {
    signal?.throwIfAborted();
    return await run({
      workspaceCwd,
      config: detachedConfig,
      detached: true,
    });
  } finally {
    await detachedConfig.dispose().catch(() => {});
  }
}
