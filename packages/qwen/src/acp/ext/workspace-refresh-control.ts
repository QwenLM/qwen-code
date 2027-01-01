/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { ExtensionsRefreshParams } from '@qwen-code/acp-protocol/child/families/extensions.js';
import type {
  ServeWorkspaceSkillsRefreshReason,
  ServeWorkspaceSkillsRefreshResult,
  SkillsRefreshParams,
} from '@qwen-code/acp-protocol/child/families/skills.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { Config } from '@qwen-code/core';
import {
  asWireRecord,
  protocolEntry,
  type ProtocolHandlerEntry,
} from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';
import {
  handleProjectHooksApprove,
  handleWorkspaceHooksReload,
  type HookDecisionOverride,
} from './workspace-hooks-control.js';
import { handleWorkspaceModelProvidersReload } from './workspace-model-providers-reload.js';

export type WorkspaceSkillsRefreshReason = ServeWorkspaceSkillsRefreshReason;
export type WorkspaceSkillsRefreshResult = ServeWorkspaceSkillsRefreshResult;

export type WorkspaceRefreshMethod =
  | typeof SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh
  | typeof SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh
  | typeof SERVE_CONTROL_EXT_METHODS.projectHooksApprove
  | typeof SERVE_CONTROL_EXT_METHODS.workspaceHooksReload
  | typeof SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload;

export interface WorkspaceRefreshControlHost {
  getActiveSessionIds(): readonly string[];
  isLive(sessionId: string): boolean;
  getSessionConfig(sessionId: string): Config | undefined;
  reloadSkills(sessionId: string): Promise<unknown>;
  reloadPlugins(sessionId: string): Promise<unknown>;
  refreshAvailableCommands?: (sessionId: string) => Promise<void>;
  cancelActiveTurn?: (sessionId: string) => Promise<void>;
  stopBackgroundTasks?: (sessionId: string) => Promise<void>;
  resetModelRouting?: (sessionId: string) => void | Promise<void>;
  emitModelUpdate?: (
    sessionId: string,
    payload: { currentModelId: string; subscriptionSignedOut?: boolean },
  ) => void;
  defaultCwd?: () => string;
  getApprovalsPath?: () => string;
  hookDecisionOverrides?: Map<string, HookDecisionOverride>;
}

export async function handleWorkspaceSkillsRefresh(
  rawParams: Omit<SkillsRefreshParams, 'cwd'> & { cwd?: string },
  host: Pick<
    WorkspaceRefreshControlHost,
    'getActiveSessionIds' | 'isLive' | 'reloadSkills'
  >,
): Promise<WorkspaceSkillsRefreshResult> {
  const params = asWireRecord(rawParams);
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
  rawParams: ExtensionsRefreshParams,
  host: Pick<
    WorkspaceRefreshControlHost,
    'isLive' | 'reloadPlugins' | 'reloadSkills' | 'refreshAvailableCommands'
  >,
): Promise<{ ok: true }> {
  const params = asWireRecord(rawParams);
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
  if (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }

  const sessionId = normalizeSessionId(rawSessionId.trim());
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const skillsOnly = rawSkillsOnly === true;
  const result = skillsOnly
    ? await host.reloadSkills(sessionId)
    : await host.reloadPlugins(sessionId);
  if (!skillsOnly) {
    await host.refreshAvailableCommands?.(sessionId);
    const errorCount =
      typeof result === 'object' && result !== null
        ? (result as Record<string, unknown>)['error_count']
        : undefined;
    if (typeof errorCount === 'number' && errorCount > 0) {
      throw new Error(`Plugin reload reported ${errorCount} error(s)`);
    }
  }
  return { ok: true };
}

export function createWorkspaceRefreshHandlers(
  host: WorkspaceRefreshControlHost,
): readonly [
  ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh>,
  ProtocolHandlerEntry<
    typeof SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh
  >,
  ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.projectHooksApprove>,
  ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.workspaceHooksReload>,
  ProtocolHandlerEntry<
    typeof SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload
  >,
] {
  const decisionOverrides =
    host.hookDecisionOverrides ?? new Map<string, HookDecisionOverride>();

  return [
    protocolEntry(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, (params) =>
      handleWorkspaceSkillsRefresh(params, host),
    ),
    protocolEntry(
      SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
      (params) => handleWorkspaceExtensionsRefresh(params, host),
    ),
    protocolEntry(SERVE_CONTROL_EXT_METHODS.projectHooksApprove, (params) =>
      handleProjectHooksApprove(params, host, decisionOverrides),
    ),
    protocolEntry(SERVE_CONTROL_EXT_METHODS.workspaceHooksReload, (params) =>
      handleWorkspaceHooksReload(params, host, decisionOverrides),
    ),
    protocolEntry(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      (params) => handleWorkspaceModelProvidersReload(params, host),
    ),
  ];
}
