/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError, type AvailableCommand } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { Config } from '@qwen-code/core';
import { normalizeSessionId } from '../session-id.js';
import {
  handleProjectHooksApprove,
  handleWorkspaceHooksReload,
  type HookDecisionOverride,
} from './workspace-hooks-control.js';
import { handleWorkspaceModelProvidersReload } from './workspace-model-providers-reload.js';

export type WorkspaceSkillsRefreshReason = 'settings' | 'content' | 'all';

export interface WorkspaceSkillsRefreshResult {
  sessionsRefreshed: number;
  sessionsFailed: number;
  configsRefreshed: number;
  configsFailed: number;
  reason: WorkspaceSkillsRefreshReason;
}

export type WorkspaceControlExtHandler = (
  params: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

export interface WorkspaceRefreshControlHost {
  getActiveSessionIds(): readonly string[];
  isLive(sessionId: string): boolean;
  getSessionConfig(sessionId: string): Config | undefined;
  reloadSkills(sessionId: string): Promise<unknown>;
  reloadPlugins(sessionId: string): Promise<unknown>;
  emitAvailableCommands?: (
    sessionId: string,
    commands: AvailableCommand[],
  ) => Promise<void>;
  cancelActiveTurn?: (sessionId: string) => Promise<void>;
  stopBackgroundTasks?: (sessionId: string) => Promise<void>;
  emitModelUpdate?: (
    sessionId: string,
    payload: { currentModelId: string; subscriptionSignedOut?: boolean },
  ) => void;
  defaultCwd?: () => string;
  getApprovalsPath?: () => string;
  hookDecisionOverrides?: Map<string, HookDecisionOverride>;
}

export function extractAvailableCommandsFromSnapshot(
  rawCommands: unknown,
): AvailableCommand[] | undefined {
  if (!Array.isArray(rawCommands)) return undefined;
  const commands: AvailableCommand[] = [];
  for (const item of rawCommands) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const name = record['name'];
    if (typeof name !== 'string' || name.length === 0) continue;
    const description =
      typeof record['description'] === 'string' ? record['description'] : '';
    const rawHint = record['argumentHint'];
    const hint =
      typeof rawHint === 'string' && rawHint.length > 0
        ? rawHint
        : Array.isArray(rawHint) &&
            rawHint.every((entry) => typeof entry === 'string') &&
            rawHint.length > 0
          ? rawHint.map((entry) => `<${entry}>`).join(' ')
          : undefined;
    commands.push({
      name,
      description,
      ...(hint ? { input: { hint } } : {}),
    });
  }
  return commands;
}

export async function handleWorkspaceSkillsRefresh(
  params: Record<string, unknown>,
  host: Pick<
    WorkspaceRefreshControlHost,
    'getActiveSessionIds' | 'isLive' | 'reloadSkills'
  >,
): Promise<WorkspaceSkillsRefreshResult> {
  const rawReason = params['reason'];
  const rawSessionIds = params['sessionIds'];
  const includeUserSettings = params['includeUserSettings'];

  if (
    includeUserSettings !== undefined &&
    typeof includeUserSettings !== 'boolean'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'includeUserSettings must be a boolean',
    );
  }
  if (
    rawReason !== undefined &&
    rawReason !== 'settings' &&
    rawReason !== 'content' &&
    rawReason !== 'all'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'reason must be settings, content, or all',
    );
  }
  if (includeUserSettings && rawReason === 'content') {
    throw RequestError.invalidParams(
      undefined,
      'includeUserSettings requires a settings refresh',
    );
  }
  if (
    rawSessionIds !== undefined &&
    (!Array.isArray(rawSessionIds) ||
      !rawSessionIds.every(
        (id) => typeof id === 'string' && id.trim().length > 0,
      ))
  ) {
    throw RequestError.invalidParams(
      undefined,
      'sessionIds must be an array of non-empty strings',
    );
  }

  const reason: WorkspaceSkillsRefreshReason = rawReason ?? 'all';
  let targetSessionIds: string[];
  if (rawSessionIds !== undefined) {
    targetSessionIds = [
      ...new Set(
        (rawSessionIds as string[]).map((id) => normalizeSessionId(id.trim())),
      ),
    ];
    for (const id of targetSessionIds) {
      if (!host.isLive(id)) {
        throw RequestError.invalidParams(undefined, `Session not found: ${id}`);
      }
    }
    if (targetSessionIds.length === 0) {
      return {
        sessionsRefreshed: 0,
        sessionsFailed: 0,
        configsRefreshed: 0,
        configsFailed: 0,
        reason,
      };
    }
  } else {
    targetSessionIds = [...host.getActiveSessionIds()];
  }

  // ThreadManager.reloadSkills always reloads both project/user settings and
  // disk skill content as a superset; reason === 'settings' zeroes the config
  // counters below to preserve the daemon/bridge wire contract.
  const settled = await Promise.allSettled(
    targetSessionIds.map((sessionId) => host.reloadSkills(sessionId)),
  );
  const sessionsRefreshed = settled.filter(
    (result) => result.status === 'fulfilled',
  ).length;
  const sessionsFailed = settled.length - sessionsRefreshed;

  return {
    sessionsRefreshed,
    sessionsFailed,
    configsRefreshed: reason === 'settings' ? 0 : sessionsRefreshed,
    configsFailed: reason === 'settings' ? 0 : sessionsFailed,
    reason,
  };
}

export async function handleWorkspaceExtensionsRefresh(
  params: Record<string, unknown>,
  host: Pick<
    WorkspaceRefreshControlHost,
    | 'getActiveSessionIds'
    | 'isLive'
    | 'reloadPlugins'
    | 'reloadSkills'
    | 'emitAvailableCommands'
  >,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  const rawRefreshBootstrap = params['refreshBootstrap'];
  const rawSkillsOnly = params['skillsOnly'];

  if (rawSkillsOnly !== undefined && typeof rawSkillsOnly !== 'boolean') {
    throw RequestError.invalidParams(undefined, 'skillsOnly must be a boolean');
  }
  if (
    rawRefreshBootstrap !== undefined &&
    typeof rawRefreshBootstrap !== 'boolean'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'refreshBootstrap must be a boolean',
    );
  }
  if (
    rawSessionId !== undefined &&
    (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }

  const skillsOnly = rawSkillsOnly === true;
  const refreshSession = async (sessionId: string): Promise<void> => {
    const result = skillsOnly
      ? await host.reloadSkills(sessionId)
      : await host.reloadPlugins(sessionId);
    if (!skillsOnly && typeof result === 'object' && result !== null) {
      const commands = extractAvailableCommandsFromSnapshot(
        (result as Record<string, unknown>)['commands'],
      );
      if (commands !== undefined) {
        await host.emitAvailableCommands?.(sessionId, commands);
      }
    }
  };

  if (rawSessionId !== undefined) {
    const sessionId = normalizeSessionId(rawSessionId.trim());
    if (!host.isLive(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found: ${sessionId}`,
      );
    }
    await refreshSession(sessionId);
    return { ok: true };
  }

  const activeSessionIds = [...host.getActiveSessionIds()];
  const settled = await Promise.allSettled(
    activeSessionIds.map((sessionId) => refreshSession(sessionId)),
  );
  const sessionsRefreshed = settled.filter(
    (result) => result.status === 'fulfilled',
  ).length;
  const sessionsFailed = settled.length - sessionsRefreshed;
  return {
    ok: sessionsFailed === 0,
    sessionsRefreshed,
    sessionsFailed,
  };
}

export function createWorkspaceRefreshHandlers(
  host: WorkspaceRefreshControlHost,
): Array<[string, WorkspaceControlExtHandler]> {
  const decisionOverrides =
    host.hookDecisionOverrides ?? new Map<string, HookDecisionOverride>();

  return [
    [
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      async (params) =>
        (await handleWorkspaceSkillsRefresh(params, host)) as unknown as Record<
          string,
          unknown
        >,
    ],
    [
      SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
      (params) => handleWorkspaceExtensionsRefresh(params, host),
    ],
    [
      SERVE_CONTROL_EXT_METHODS.projectHooksApprove,
      async (params) =>
        (await handleProjectHooksApprove(
          params,
          host,
          decisionOverrides,
        )) as unknown as Record<string, unknown>,
    ],
    [
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      async (params) =>
        (await handleWorkspaceHooksReload(
          params,
          host,
          decisionOverrides,
        )) as unknown as Record<string, unknown>,
    ],
    [
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      async (params) =>
        (await handleWorkspaceModelProvidersReload(
          params,
          host,
        )) as unknown as Record<string, unknown>,
    ],
  ];
}
