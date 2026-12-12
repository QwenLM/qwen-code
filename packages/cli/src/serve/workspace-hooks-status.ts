/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Serve-layer enrichment of the workspace hooks status: stable hookKey,
 * static health, and the persisted disable state (`hooks.disabled`,
 * `disableAllHooks`). Shared by the primary and workspace-qualified GET so
 * the two surfaces cannot drift. The disable overlay reflects the persisted
 * state even before the hooks-core PR (PR 1) teaches the registry to consume
 * `hooks.disabled`.
 */

import type {
  ServeHookEntry,
  ServeWorkspaceHooksStatus,
} from '@qwen-code/acp-bridge/status';
import type { LoadedSettings } from '../config/settings.js';
import { indexHookPositions } from './workspace-hooks-management.js';
import { checkHookHealth } from './hooks-management-contract.js';

type Scope = NonNullable<ServeWorkspaceHooksStatus['allHooksDisabledScope']>;

function readDisabledKeys(settings: LoadedSettings) {
  const owners = new Map<string, Scope[]>();
  for (const scope of [
    'systemDefaults',
    'system',
    'user',
    'workspace',
  ] as const) {
    if (scope === 'workspace' && !settings.isTrusted) continue;
    const hooks = settings[scope].originalSettings.hooks as
      | Record<string, unknown>
      | undefined;
    const disabled = hooks?.['disabled'];
    if (!Array.isArray(disabled)) continue;
    for (const key of disabled) {
      if (typeof key !== 'string' || !key) continue;
      const scopes = owners.get(key);
      if (!scopes) owners.set(key, [scope]);
      else if (!scopes.includes(scope)) scopes.push(scope);
    }
  }
  return owners;
}

function readAllDisabled(settings: LoadedSettings) {
  for (const scope of [
    'system',
    'workspace',
    'user',
    'systemDefaults',
  ] as const) {
    if (scope === 'workspace' && !settings.isTrusted) continue;
    const value = settings[scope].settings.disableAllHooks;
    if (typeof value === 'boolean') {
      return { allHooksDisabled: value, allHooksDisabledScope: scope };
    }
  }
  return { allHooksDisabled: false };
}

function readEnvPath(
  environment?: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  if (!environment) return undefined;
  if (typeof environment['PATH'] === 'string') return environment['PATH'];
  if (process.platform === 'win32') {
    for (const [key, value] of Object.entries(environment)) {
      if (key.toLowerCase() === 'path' && typeof value === 'string') {
        return value;
      }
    }
  }
  return '';
}

export function enrichWorkspaceHooksStatus(
  status: ServeWorkspaceHooksStatus,
  settings: LoadedSettings,
  environment?: Readonly<NodeJS.ProcessEnv>,
): ServeWorkspaceHooksStatus {
  const envPath = readEnvPath(environment);
  const owners = readDisabledKeys(settings);
  const positions = {
    user: indexHookPositions(settings.user.settings.hooks ?? {}),
    project: indexHookPositions(
      settings.isTrusted ? (settings.workspace.settings.hooks ?? {}) : {},
    ),
  };
  const first = new Map<string, ServeHookEntry>();
  let brokenCount = 0;
  const hooks = status.hooks.map((entry) => {
    // An older child's resolved display can name a different literal hook.
    // Never reconstruct a destructive identity from the wire.
    const exec = 'commandText' in entry.config;
    const { hookKey } = entry;
    const position =
      hookKey && (entry.source === 'user' || entry.source === 'project')
        ? positions[entry.source].get(hookKey)
        : undefined;
    // Never expose a resolved argument, even in a missing-script message.
    const health = checkHookHealth(
      position?.config.type === 'command'
        ? {
            ...entry.config,
            command: position.config.command,
            args: position.config.args,
          }
        : entry.config,
      status.workspaceCwd,
      envPath,
    );
    if (health.status === 'broken') brokenCount += 1;
    if (
      health.code &&
      health.code !== 'legacy_ms_timeout' &&
      (exec ||
        (position &&
          'command' in entry.config &&
          position.config.command !== entry.config.command))
    )
      delete health.message;
    const row: ServeHookEntry = { ...entry, hookKey, health };
    if (!hookKey || entry.source === 'session') return row;
    const scopes = owners.get(hookKey);
    if (scopes) {
      row.disabledScopes = scopes;
      if (row.enabled) {
        row.enabled = false;
        row.disabledReason = 'disabled_by_key';
      }
    }
    if (position === null) {
      row.ambiguous = true;
    }
    const identity = `${row.source}:${hookKey}`;
    const previous = first.get(identity);
    if (previous) {
      previous.ambiguous = true;
      row.ambiguous = true;
    } else {
      first.set(identity, row);
    }
    return row;
  });
  return {
    ...status,
    hooks,
    ...readAllDisabled(settings),
    disabledHookKeys: [...owners.keys()],
    brokenCount,
  };
}
