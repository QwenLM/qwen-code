/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { hasEnvVarReferences } from '@qwen-code/qwen-code-core/hooks/envInterpolator.js';
import { buildHooksListing } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import {
  IDLE_HOOK_EVENTS,
  STATUS_SCHEMA_VERSION,
} from '@qwen-code/acp-bridge/status';
import {
  HOOK_PUBLIC_PROJECTION,
  type HookStatusEntry,
  type ServeHookHealthStatus,
  type ServeHookSource,
  type SessionHooksResult,
  type WorkspaceHooksResult,
} from '@qwen-code/acp-protocol/child/families/hooks.js';
import { hasUrlCredentials, serializeHookConfig } from './hooks-wire.js';
import {
  getHookOriginalText,
  HOOK_ORIGINAL_VALUES,
} from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import { sanitizeHookHealthForWire } from '@qwen-code/serve/support/runtime/hook-wire-shape.js';
import { workspaceCwd as liveWorkspaceCwd } from './workspace-settings.js';

export { serializeHookConfig };

function hasMapEntries(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value as Record<string, unknown>).length > 0
  );
}

function mayContainExpandedHookSecrets(config: HookConfig): boolean {
  return (
    Object.hasOwn(config, HOOK_ORIGINAL_VALUES) ||
    getHookOriginalText(config, 'matcher') !== undefined ||
    (config.type === 'command' &&
      (config.args !== undefined ||
        'commandForDisplay' in config ||
        typeof config.command !== 'string' ||
        config.command.includes('$') ||
        hasMapEntries(config.env))) ||
    (config.type === 'http' &&
      ('urlForDisplay' in config ||
        hasMapEntries(config.headers) ||
        // The refused request can echo the URL after runtime interpolation.
        hasEnvVarReferences(config.url) ||
        hasUrlCredentials(config.url))) ||
    (config.type === 'prompt' && 'promptForDisplay' in config)
  );
}

function sanitizeWireHealth(
  health: ServeHookHealthStatus | undefined,
  config: HookConfig,
): ServeHookHealthStatus | undefined {
  return sanitizeHookHealthForWire(
    health,
    !mayContainExpandedHookSecrets(config),
  );
}

function sanitizeWireMute(
  message: string | undefined,
  config: HookConfig,
  matcherExpanded: boolean,
): string | undefined {
  return !matcherExpanded && !mayContainExpandedHookSecrets(config)
    ? message
    : undefined;
}

export function buildWorkspaceHooksStatus(
  config: Config,
  includeHealth: boolean,
  approvalCell: {
    pendingApproval?: boolean;
    pendingApprovalHooks?: string[];
    pendingApprovalHash?: string;
  },
): WorkspaceHooksResult {
  const workspaceCwd = liveWorkspaceCwd(config);
  const listing = buildHooksListing(config, {
    includeHealth: () => includeHealth,
  });
  // The workspace view lists the registry only; session hooks have their own
  // per-session status method. Entries a subagent attached while it runs sit
  // in the registry too, but they are not workspace configuration.
  const hooks: HookStatusEntry[] = listing.rows
    .filter((row) => row.origin === 'registry' && row.agentScope === undefined)
    .map((row): HookStatusEntry => {
      const originalMatcher =
        getHookOriginalText(row, 'matcher') ??
        getHookOriginalText(row.config, 'matcher');
      const matcher =
        originalMatcher ??
        (typeof row.matcher === 'string' ? row.matcher : undefined);
      const unsafeMatcher =
        originalMatcher !== undefined ||
        (row.matcher !== undefined && typeof row.matcher !== 'string');
      return {
        kind: 'hook',
        eventName: row.eventName,
        config: serializeHookConfig(row.config),
        source: row.source as ServeHookSource,
        publicProjection: HOOK_PUBLIC_PROJECTION,
        ...(matcher ? { matcher } : {}),
        ...(row.sequential !== undefined ? { sequential: row.sequential } : {}),
        enabled: row.enabled,
        ...(row.disabledReason ? { disabledReason: row.disabledReason } : {}),
        // The v1 prefix embeds matcher. Do not leak expanded secret text as
        // a management key; such rows remain usable through the global toggle.
        hookKey: unsafeMatcher ? undefined : row.hookKey,
        ...(row.health
          ? { health: sanitizeWireHealth(row.health, row.config) }
          : {}),
        ...(row.muteMessage
          ? {
              muteMessage: sanitizeWireMute(
                row.muteMessage,
                row.config,
                unsafeMatcher,
              ),
            }
          : {}),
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
  ) => HookStatusEntry['config'] = serializeHookConfig,
  includeHealth = false,
): SessionHooksResult {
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
  const hooks: HookStatusEntry[] = sessionHooks.map((entry) => {
    const row = rowsByHookId.get(entry.hookId);
    const originalMatcher = getHookOriginalText(entry.config, 'matcher');
    const matcher =
      originalMatcher ??
      (typeof entry.matcher === 'string' ? entry.matcher : undefined);
    const unsafeMatcher =
      originalMatcher !== undefined ||
      (entry.matcher !== undefined && typeof entry.matcher !== 'string');
    return {
      kind: 'hook',
      eventName: entry.eventName,
      config: serializeConfig(entry.config),
      source: 'session',
      ...(serializeConfig === serializeHookConfig
        ? { publicProjection: HOOK_PUBLIC_PROJECTION }
        : {}),
      ...(matcher ? { matcher } : {}),
      ...(entry.sequential !== undefined
        ? { sequential: entry.sequential }
        : {}),
      enabled: row?.enabled ?? true,
      ...(row?.disabledReason ? { disabledReason: row.disabledReason } : {}),
      ...(row?.hookKey && !unsafeMatcher ? { hookKey: row.hookKey } : {}),
      ...(row?.health
        ? { health: sanitizeWireHealth(row.health, entry.config) }
        : {}),
      ...(row?.muteMessage
        ? {
            muteMessage: sanitizeWireMute(
              row.muteMessage,
              entry.config,
              unsafeMatcher,
            ),
          }
        : {}),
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
