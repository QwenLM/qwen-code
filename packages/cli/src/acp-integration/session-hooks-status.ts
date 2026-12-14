/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  formatCommandHook,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { buildHooksListing } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import {
  IDLE_HOOK_EVENTS,
  STATUS_SCHEMA_VERSION,
  type ServeHookConfig,
  type ServeHookEntry,
  type ServeHookSource,
  type ServeSessionHooksStatus,
  type ServeWorkspaceHooksStatus,
} from '@qwen-code/acp-bridge/status';
import { workspaceCwd as liveWorkspaceCwd } from './workspace-settings.js';

export function serializeHookConfig(config: HookConfig): ServeHookConfig {
  switch (config.type) {
    case 'command':
      return {
        type: 'command',
        command: config.command,
        ...(config.args !== undefined
          ? { commandText: formatCommandHook(config) }
          : {}),
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.description !== undefined
          ? { description: config.description }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.env ? { env: config.env } : {}),
        ...(config.async !== undefined ? { async: config.async } : {}),
        ...(config.shell ? { shell: config.shell } : {}),
        ...(config.statusMessage !== undefined
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    case 'http':
      return {
        type: 'http',
        url: config.url,
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.description !== undefined
          ? { description: config.description }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.headers ? { headers: config.headers } : {}),
        ...(config.allowedEnvVars
          ? { allowedEnvVars: config.allowedEnvVars }
          : {}),
        ...(config.if !== undefined ? { if: config.if } : {}),
        ...(config.statusMessage !== undefined
          ? { statusMessage: config.statusMessage }
          : {}),
        ...(config.once !== undefined ? { once: config.once } : {}),
      };
    case 'function':
      return {
        type: 'function',
        ...(config.id !== undefined ? { id: config.id } : {}),
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.description !== undefined
          ? { description: config.description }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.errorMessage !== undefined
          ? { errorMessage: config.errorMessage }
          : {}),
        ...(config.statusMessage !== undefined
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    case 'prompt':
      return {
        type: 'prompt',
        prompt: config.prompt,
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.description !== undefined
          ? { description: config.description }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.model ? { model: config.model } : {}),
        ...(config.statusMessage !== undefined
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    default:
      return { type: (config as { type: string }).type };
  }
}

export function buildWorkspaceHooksStatus(
  config: Config,
  includeHealth: boolean,
  approvalCell: {
    pendingApproval?: boolean;
    pendingApprovalHooks?: string[];
    pendingApprovalHash?: string;
  },
): ServeWorkspaceHooksStatus {
  const workspaceCwd = liveWorkspaceCwd(config);
  const listing = buildHooksListing(config, {
    includeHealth: () => includeHealth,
  });
  // The workspace view lists the registry only; session hooks have their own
  // per-session status method. Entries a subagent attached while it runs sit
  // in the registry too, but they are not workspace configuration.
  const hooks: ServeHookEntry[] = listing.rows
    .filter((row) => row.origin === 'registry' && row.agentScope === undefined)
    .map(
      (row): ServeHookEntry => ({
        kind: 'hook',
        eventName: row.eventName,
        config: serializeHookConfig(row.config),
        source: row.source as ServeHookSource,
        ...(row.matcher ? { matcher: row.matcher } : {}),
        ...(row.sequential !== undefined ? { sequential: row.sequential } : {}),
        enabled: row.enabled,
        ...(row.disabledReason ? { disabledReason: row.disabledReason } : {}),
        hookKey: row.hookKey,
        ...(row.health ? { health: row.health } : {}),
        ...(row.muteMessage ? { muteMessage: row.muteMessage } : {}),
      }),
    );
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    disabled: listing.allDisabled,
    hooks,
    events: IDLE_HOOK_EVENTS,
    ...approvalCell,
  };
}

export function buildSessionHooksStatus(
  config: Config,
  sessionId: string,
  serializeConfig: (
    config: HookConfig,
  ) => ServeHookEntry['config'] = serializeHookConfig,
  includeHealth = false,
): ServeSessionHooksStatus {
  const workspaceCwd = liveWorkspaceCwd(config);
  const disabled = config.getDisableAllHooks();
  const hookSystem = config.getHookSystem();
  if (!hookSystem) {
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd,
      disabled,
      hooks: [],
    };
  }
  const sessionHooks = hookSystem
    .getSessionHooksManager()
    .getAllSessionHooks(config.getSessionId());
  const rowsByHookId = new Map(
    buildHooksListing(config, { includeHealth: () => includeHealth })
      .rows.filter((row) => row.hookId)
      .map((row) => [row.hookId!, row]),
  );
  const hooks: ServeHookEntry[] = sessionHooks.map((entry) => {
    const row = rowsByHookId.get(entry.hookId);
    return {
      kind: 'hook',
      eventName: entry.eventName,
      config: serializeConfig(entry.config),
      source: 'session',
      ...(entry.matcher ? { matcher: entry.matcher } : {}),
      ...(entry.sequential !== undefined
        ? { sequential: entry.sequential }
        : {}),
      enabled: row?.enabled ?? true,
      ...(row?.disabledReason ? { disabledReason: row.disabledReason } : {}),
      ...(row?.hookKey ? { hookKey: row.hookKey } : {}),
      ...(row?.health ? { health: row.health } : {}),
      ...(row?.muteMessage ? { muteMessage: row.muteMessage } : {}),
      hookId: entry.hookId,
      ...(entry.skillRoot ? { skillRoot: entry.skillRoot } : {}),
    };
  });
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    workspaceCwd,
    disabled,
    hooks,
  };
}
