/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Serve-layer enrichment of the workspace hooks status: stable hookKey,
 * static health, and the persisted disable state (`hooks.disabled`,
 * `disableAllHooks`). Shared by the primary and workspace-qualified GET so
 * the two surfaces cannot drift.
 */

import {
  HOOK_PUBLIC_PROJECTION,
  SERVE_ERROR_KINDS,
  type ServeErrorKind,
  type ServeHookConfig,
  type ServeHookEntry,
  type ServeWorkspaceHooksStatus,
} from '@qwen-code/acp-bridge/status';
import {
  hookBoolean,
  hookEventName,
  hookFiniteNumber,
  hookShell,
  hookSource,
  sanitizeHookHealthForWire,
} from '@qwen-code/serve/support/runtime/hook-wire-shape.js';
import type { LoadedSettings } from '../config/settings.js';
import { indexHookPositions } from './workspace-hooks-management.js';
import { checkHookHealth } from './hooks-management-contract.js';

type Scope = NonNullable<ServeWorkspaceHooksStatus['allHooksDisabledScope']>;
// Withheld text must not be diagnosed as a verified healthy command.
const UNVERIFIED_PAYLOAD = Symbol('legacy-payload');
type UnverifiedHookEntry = ServeHookEntry & { [UNVERIFIED_PAYLOAD]: true };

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

/** Unknown legacy text must not be replayed as trusted literal display. */
function legacyPublicConfig(config: ServeHookConfig): ServeHookConfig {
  if (!config || typeof config !== 'object') return { type: 'unknown' };
  switch (config.type) {
    case 'command': {
      // The forward-compatible string type does not narrow this union.
      const command = config as Extract<ServeHookConfig, { type: 'command' }>;
      return {
        type: 'command',
        command: '',
        ...(hookFiniteNumber(command.timeout) !== undefined
          ? { timeout: hookFiniteNumber(command.timeout) }
          : {}),
        ...(command.hasCustomPath === true ? { hasCustomPath: true } : {}),
        ...(hookBoolean(command.async) !== undefined
          ? { async: command.async }
          : {}),
        ...(hookShell(command.shell)
          ? { shell: hookShell(command.shell) }
          : {}),
      };
    }
    case 'http': {
      const http = config as Extract<ServeHookConfig, { type: 'http' }>;
      return {
        type: 'http',
        url: '',
        ...(hookFiniteNumber(http.timeout) !== undefined
          ? { timeout: hookFiniteNumber(http.timeout) }
          : {}),
        ...(hookBoolean(http.once) !== undefined
          ? { once: hookBoolean(http.once) }
          : {}),
      };
    }
    case 'function':
      return {
        type: 'function',
        ...(hookFiniteNumber(config.timeout) !== undefined
          ? { timeout: hookFiniteNumber(config.timeout) }
          : {}),
      };
    case 'prompt':
      return {
        type: 'prompt',
        prompt: '',
        ...(hookFiniteNumber(config.timeout) !== undefined
          ? { timeout: hookFiniteNumber(config.timeout) }
          : {}),
      };
    default:
      return { type: 'unknown' };
  }
}

function hasUnverifiableText(config: ServeHookConfig): boolean {
  if (!config || typeof config !== 'object') return true;
  const { command, url, prompt } = config as {
    command?: unknown;
    url?: unknown;
    prompt?: unknown;
  };
  return (
    config.type === 'unknown' ||
    (config.type === 'command' &&
      (typeof command !== 'string' || command === '')) ||
    (config.type === 'http' && (typeof url !== 'string' || url === '')) ||
    (config.type === 'prompt' && (typeof prompt !== 'string' || prompt === ''))
  );
}

/**
 * A current child marks its already-redacted literal projection. Older
 * payloads may have expanded any text, matcher, or error path, so retain
 * only validated state and never expose their destructive management identity.
 */
export function sanitizeChildHooksStatus<T extends { hooks: ServeHookEntry[] }>(
  status: T,
): T {
  const childErrors = (status as { errors?: unknown }).errors;
  const errors = Array.isArray(childErrors)
    ? childErrors.flatMap((cell: unknown) => {
        if (cell === null || typeof cell !== 'object') return [];
        const candidate = cell as {
          kind?: unknown;
          status?: unknown;
          errorKind?: unknown;
        };
        if (
          (candidate.kind !== 'hooks' && candidate.kind !== 'session_hooks') ||
          candidate.status !== 'error'
        ) {
          return [];
        }
        // Error text can contain expanded values; retain only machine state.
        return [
          {
            kind: candidate.kind,
            status: 'error' as const,
            error: 'Hook execution status unavailable.',
            ...(typeof candidate.errorKind === 'string' &&
            (SERVE_ERROR_KINDS as readonly string[]).includes(
              candidate.errorKind,
            )
              ? { errorKind: candidate.errorKind as ServeErrorKind }
              : {}),
          },
        ];
      })
    : undefined;
  return {
    ...status,
    disabledHookKeys: undefined,
    // A non-array envelope is withheld; it must not survive the status spread.
    errors,
    hooks: status.hooks.map((entry): ServeHookEntry => {
      const current = entry.publicProjection === HOOK_PUBLIC_PROJECTION;
      const projected: ServeHookEntry = {
        kind: 'hook',
        eventName: hookEventName(entry.eventName),
        config: current ? entry.config : legacyPublicConfig(entry.config),
        source: hookSource(entry.source),
        enabled: hookBoolean(entry.enabled) ?? false,
        sequential: hookBoolean(entry.sequential),
        disabledScopes: current
          ? entry.disabledScopes?.filter(
              (scope) =>
                scope === 'user' ||
                scope === 'workspace' ||
                scope === 'system' ||
                scope === 'systemDefaults',
            )
          : undefined,
        disabledReason:
          current && typeof entry.disabledReason === 'string'
            ? entry.disabledReason
            : undefined,
        hookId:
          current && typeof entry.hookId === 'string'
            ? entry.hookId
            : undefined,
        skillRoot:
          current && typeof entry.skillRoot === 'string'
            ? entry.skillRoot
            : undefined,
        hookKey:
          current &&
          !hasUnverifiableText(entry.config) &&
          typeof entry.hookKey === 'string'
            ? entry.hookKey
            : undefined,
        matcher:
          current && typeof entry.matcher === 'string'
            ? entry.matcher
            : undefined,
        ambiguous: current ? hookBoolean(entry.ambiguous) : undefined,
        health: sanitizeHookHealthForWire(entry.health, current),
        muteMessage:
          current && typeof entry.muteMessage === 'string'
            ? entry.muteMessage
            : undefined,
      };
      if (!current || hasUnverifiableText(projected.config)) {
        projected.config = legacyPublicConfig(projected.config);
        Object.defineProperty(projected, UNVERIFIED_PAYLOAD, { value: true });
      }
      return projected;
    }),
  };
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
    // A unique settings match can refine a narrow child `ok` verdict, but
    // never downgrade a child `broken` or guess from ambiguous redacted data.
    const staticHealth = (entry as Partial<UnverifiedHookEntry>)[
      UNVERIFIED_PAYLOAD
    ]
      ? undefined
      : checkHookHealth(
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
    let health = entry.health ? { ...entry.health } : staticHealth;
    if (
      health?.status !== 'broken' &&
      staticHealth?.status === 'broken' &&
      (!entry.health || position)
    ) {
      health = staticHealth;
    } else if (health?.status === 'ok' && staticHealth?.status === 'warning') {
      health = staticHealth;
    }
    if (health?.status === 'broken') brokenCount += 1;
    if (
      health?.code &&
      health.code !== 'legacy_ms_timeout' &&
      (exec ||
        ('command' in entry.config && entry.config.command.includes('$')) ||
        (position &&
          'command' in entry.config &&
          position.config.command !== entry.config.command))
    )
      delete health.message;
    const row: ServeHookEntry = {
      ...entry,
      hookKey,
      ...(health ? { health } : {}),
    };
    if (!hookKey || entry.source === 'session') return row;
    // Match HookRegistry scope isolation: workspace hooks.disabled only
    // applies to project hooks; non-project hooks honor user/system tiers.
    const scopes = owners
      .get(hookKey)
      ?.filter((scope) => entry.source === 'project' || scope !== 'workspace');
    if (scopes && scopes.length > 0) {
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
    // These raw identifiers may embed an expanded matcher. Keep the list
    // internal to writes/provenance instead of returning it on the wire.
    disabledHookKeys: undefined,
    brokenCount,
  };
}
