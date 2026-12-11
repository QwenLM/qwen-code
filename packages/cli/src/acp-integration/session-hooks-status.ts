/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { buildHooksListing } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import {
  STATUS_SCHEMA_VERSION,
  type ServeHookEntry,
  type ServeSessionHooksStatus,
} from '@qwen-code/acp-bridge/status';
import { workspaceCwd as liveWorkspaceCwd } from './workspace-settings.js';

export function buildSessionHooksStatus(
  config: Config,
  sessionId: string,
  serializeConfig: (config: HookConfig) => ServeHookEntry['config'],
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
