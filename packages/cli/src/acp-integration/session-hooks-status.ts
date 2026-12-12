/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { buildHooksListing } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import {
  IDLE_HOOK_EVENTS,
  STATUS_SCHEMA_VERSION,
  type ServeHookEntry,
  type ServeHookHealthStatus,
  type ServeHookSource,
  type ServeSessionHooksStatus,
  type ServeWorkspaceHooksStatus,
} from '@qwen-code/acp-bridge/status';
import { serializeHookConfig } from './hooks-wire.js';
import {
  getHookOriginalText,
  HOOK_ORIGINAL_VALUES,
} from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import { workspaceCwd as liveWorkspaceCwd } from './workspace-settings.js';

export { serializeHookConfig };

function sanitizeWireHealth(
  health: ServeHookHealthStatus | undefined,
  config: HookConfig,
): ServeHookHealthStatus | undefined {
  if (!health) return undefined;
  // Core's inspectHookHealth builds messages from resolved command/args; strip
  // non-timeout messages whenever the command may carry expanded env secrets.
  if (
    health.message !== undefined &&
    health.code !== 'legacy_ms_timeout' &&
    (Object.hasOwn(config, HOOK_ORIGINAL_VALUES) ||
      (config.type === 'command' &&
        (config.args !== undefined ||
          'commandForDisplay' in config ||
          config.command.includes('$'))) ||
      (config.type === 'http' && 'urlForDisplay' in config) ||
      (config.type === 'prompt' && 'promptForDisplay' in config))
  ) {
    return {
      status: health.status,
      ...(health.code ? { code: health.code } : {}),
    };
  }
  return health;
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
    .map((row): ServeHookEntry => {
      const matcher =
        getHookOriginalText(row, 'matcher') ??
        getHookOriginalText(row.config, 'matcher') ??
        row.matcher;
      return {
        kind: 'hook',
        eventName: row.eventName,
        config: serializeHookConfig(row.config),
        source: row.source as ServeHookSource,
        ...(matcher ? { matcher } : {}),
        ...(row.sequential !== undefined ? { sequential: row.sequential } : {}),
        enabled: row.enabled,
        ...(row.disabledReason ? { disabledReason: row.disabledReason } : {}),
        // The v1 prefix embeds matcher. Do not leak expanded secret text as
        // a management key; such rows remain usable through the global toggle.
        hookKey:
          getHookOriginalText(row.config, 'matcher') === undefined
            ? row.hookKey
            : undefined,
        ...(row.health
          ? { health: sanitizeWireHealth(row.health, row.config) }
          : {}),
        ...(row.muteMessage ? { muteMessage: row.muteMessage } : {}),
      };
    });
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
    const matcher =
      getHookOriginalText(entry.config, 'matcher') ?? entry.matcher;
    return {
      kind: 'hook',
      eventName: entry.eventName,
      config: serializeConfig(entry.config),
      source: 'session',
      ...(matcher ? { matcher } : {}),
      ...(entry.sequential !== undefined
        ? { sequential: entry.sequential }
        : {}),
      enabled: row?.enabled ?? true,
      ...(row?.disabledReason ? { disabledReason: row.disabledReason } : {}),
      ...(row?.hookKey &&
      getHookOriginalText(entry.config, 'matcher') === undefined
        ? { hookKey: row.hookKey }
        : {}),
      ...(row?.health
        ? { health: sanitizeWireHealth(row.health, entry.config) }
        : {}),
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
