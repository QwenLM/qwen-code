/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Write builders for the hooks management routes. Each runs inside the
 * daemon settings write lock (the `persistSettings` function form) on a
 * freshly loaded settings instance, so a read-modify-write cannot race a
 * concurrent settings write. Writes touch only the named keys: unrelated
 * settings and unredacted hook secrets survive untouched.
 */

import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { isCommandHookArgs } from '@qwen-code/qwen-code-core/utils/exec-hook-config.js';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import type { WorkspaceSettingsWrite } from './workspace-service/types.js';
import { computeHookKey } from './hooks-management-contract.js';
import type { HookContractConfig } from './hooks-management-contract.js';

export interface HooksStateChange {
  scope: SettingScope;
  disableAllHooks?: boolean;
  disable?: readonly string[];
  enable?: readonly string[];
}

export class WorkspaceHookNotFoundError extends Error {
  readonly code = 'hook_not_found';

  constructor(hookKey: string) {
    super(`No hook matches key ${hookKey} in the requested scope.`);
    this.name = 'WorkspaceHookNotFoundError';
  }
}

export class WorkspaceHookConflictError extends Error {
  constructor(
    readonly code: 'ambiguous_hook_key' | 'hook_disabled_in_other_scope',
  ) {
    super(
      code === 'ambiguous_hook_key'
        ? 'Multiple hooks match this key in the requested scope.'
        : 'This hook is disabled in a different scope.',
    );
  }
}

function readDisabledList(
  settings: LoadedSettings,
  scope: SettingScope,
): string[] {
  const hooks = settings.forScope(scope).originalSettings.hooks as
    | Record<string, unknown>
    | undefined;
  const disabled = hooks?.['disabled'];
  return Array.isArray(disabled)
    ? disabled.filter((key): key is string => typeof key === 'string' && !!key)
    : [];
}

const DISABLED_SCOPES = [
  SettingScope.User,
  SettingScope.Workspace,
  SettingScope.System,
  SettingScope.SystemDefaults,
] as const;

/**
 * `disableAllHooks` writes the top-level key; `disable`/`enable` add/remove
 * hookKeys in `hooks.disabled` (dedup, order-preserving). The list lives
 * beside the event arrays, so re-injecting the original entry into
 * `hooks.<Event>` cannot resurrect a disabled hook.
 */
export function buildHooksStateWrites(
  settings: LoadedSettings,
  change: HooksStateChange,
): WorkspaceSettingsWrite[] {
  const writes: WorkspaceSettingsWrite[] = [];
  if (typeof change.disableAllHooks === 'boolean') {
    writes.push({
      scope: change.scope,
      key: 'disableAllHooks',
      value: change.disableAllHooks,
    });
  }
  const disable = change.disable ?? [];
  const enable = change.enable ?? [];
  if (disable.length > 0 || enable.length > 0) {
    const current = readDisabledList(settings, change.scope);
    const next = new Set(current);
    const identities = new Map(
      enable.map((key) => [key, hookDisabledIdentities(settings, key)]),
    );
    // A key is already absent only when none of its identities is listed: a
    // hook disabled by its `name` stays disabled until that entry is removed.
    const missing = enable.filter((key) => {
      const ids = identities.get(key)!;
      return ![...ids].some((id) => next.has(id));
    });
    if (missing.length > 0) {
      const missingIdentities = new Set(
        missing.flatMap((key) => [...identities.get(key)!]),
      );
      for (const scope of DISABLED_SCOPES) {
        if (scope === SettingScope.Workspace && !settings.isTrusted) continue;
        if (
          scope !== change.scope &&
          readDisabledList(settings, scope).some((key) =>
            missingIdentities.has(key),
          )
        ) {
          throw new WorkspaceHookConflictError('hook_disabled_in_other_scope');
        }
      }
    }
    for (const key of disable) next.add(key);
    for (const key of enable) {
      for (const id of identities.get(key)!) next.delete(id);
    }
    const filtered = [...next];
    if (JSON.stringify(filtered) !== JSON.stringify(current)) {
      writes.push({
        scope: change.scope,
        key: 'hooks.disabled',
        value: filtered.length > 0 ? filtered : undefined,
      });
    }
  }
  return writes;
}

interface HookPosition {
  config: HookContractConfig;
  eventName: string;
  definitionIndex: number;
  hookIndex: number;
}

const VALID_HOOK_EVENTS = new Set<string>(Object.values(HookEventName));

function isKeyableHook(
  hook: Record<string, unknown>,
): hook is Record<string, unknown> & HookContractConfig {
  switch (hook['type']) {
    case 'command':
      return (
        typeof hook['command'] === 'string' &&
        (hook['args'] === undefined
          ? hook['command'] !== ''
          : hook['command'].trim() !== '' && isCommandHookArgs(hook['args']))
      );
    case 'http':
      return typeof hook['url'] === 'string' && hook['url'] !== '';
    case 'prompt':
      return typeof hook['prompt'] === 'string' && hook['prompt'] !== '';
    case 'function':
      return hook['id'] !== undefined || hook['name'] !== undefined;
    default:
      return false;
  }
}

function isRawHookCompatible(
  hook: Record<string, unknown>,
  expectedType: string,
): boolean {
  if (hook['type'] === expectedType && isKeyableHook(hook)) return true;
  // A raw entry whose `type` is an env placeholder (e.g. `${HOOK_TYPE}`)
  // expands to a valid hook in the resolved layer; still validate its fields
  // against the resolved hook type so a drifted malformed object is refused.
  return (
    typeof hook['type'] === 'string' &&
    /\$(?:\w+|\{[^}]+\})/.test(hook['type']) &&
    isKeyableHook({ ...hook, type: expectedType })
  );
}

/**
 * Every `hooks.disabled` entry that addresses one hook: its stable key and the
 * hook's non-empty `name`, the two forms `isHookDisabledByList` matches.
 * Names are read from each scope's resolved hooks because that is the config
 * the runtime compares against.
 */
function hookDisabledIdentities(
  settings: LoadedSettings,
  hookKey: string,
): Set<string> {
  const identities = new Set<string>([hookKey]);
  for (const scope of DISABLED_SCOPES) {
    if (scope === SettingScope.Workspace && !settings.isTrusted) continue;
    const resolvedHooks = settings.forScope(scope).settings.hooks as
      | Record<string, unknown>
      | undefined;
    if (!resolvedHooks) continue;
    for (const [event, definitions] of Object.entries(resolvedHooks)) {
      if (!VALID_HOOK_EVENTS.has(event) || !Array.isArray(definitions)) {
        continue;
      }
      for (const definition of definitions) {
        if (!definition || typeof definition !== 'object') continue;
        const def = definition as Record<string, unknown>;
        if (!Array.isArray(def['hooks'])) continue;
        const matcher =
          typeof def['matcher'] === 'string' ? def['matcher'] : undefined;
        for (const hook of def['hooks'] as unknown[]) {
          if (!hook || typeof hook !== 'object') continue;
          const config = hook as Record<string, unknown>;
          if (!isKeyableHook(config)) continue;
          if (computeHookKey(event, matcher, config) !== hookKey) continue;
          if (typeof config['name'] === 'string' && config['name'] !== '') {
            identities.add(config['name']);
          }
        }
      }
    }
  }
  return identities;
}

/**
 * Index one resolved settings layer before the registry folds duplicates.
 * A null position marks a v1 key shared by multiple entries (e.g. different
 * `if` conditions), which cannot safely identify a single hook.
 */
export function indexHookPositions(
  resolvedHooks: Record<string, unknown>,
  eventName?: string,
): Map<string, HookPosition | null> {
  const positions = new Map<string, HookPosition | null>();
  for (const [event, definitions] of Object.entries(resolvedHooks)) {
    if (!VALID_HOOK_EVENTS.has(event)) continue;
    if (eventName !== undefined && event !== eventName) continue;
    if (!Array.isArray(definitions)) continue;
    for (const [definitionIndex, definition] of definitions.entries()) {
      if (!definition || typeof definition !== 'object') continue;
      const def = definition as Record<string, unknown>;
      const hooks = def['hooks'];
      if (!Array.isArray(hooks)) continue;
      const matcher =
        typeof def['matcher'] === 'string' ? def['matcher'] : undefined;
      for (const [hookIndex, hook] of hooks.entries()) {
        if (!hook || typeof hook !== 'object') continue;
        const config = hook as Record<string, unknown>;
        if (!isKeyableHook(config)) continue;
        const key = computeHookKey(event, matcher, config);
        positions.set(
          key,
          positions.has(key)
            ? null
            : { eventName: event, definitionIndex, hookIndex, config },
        );
      }
    }
  }
  return positions;
}

/**
 * Remove exactly one hook config (not its matcher group) from the raw hooks
 * block. An emptied definition is dropped, and an emptied event key with it.
 * The raw clone keeps every other hook, placeholder, and secret as written.
 * The write targets the nested event key: arrays replace on merge and
 * `undefined` removes the key, so an emptied event disappears from disk (a
 * whole-block `hooks` write would deep-merge and keep the deleted key).
 */
export function buildHookDeleteWrites(
  settings: LoadedSettings,
  scope: SettingScope,
  hookKey: string,
  eventName?: string,
): WorkspaceSettingsWrite[] {
  const resolvedHooks = settings.forScope(scope).settings.hooks as
    | Record<string, unknown>
    | undefined;
  const rawHooks = settings.forScope(scope).originalSettings.hooks as
    | Record<string, unknown>
    | undefined;
  const position =
    resolvedHooks && rawHooks
      ? indexHookPositions(resolvedHooks, eventName).get(hookKey)
      : undefined;
  if (position === null) {
    throw new WorkspaceHookConflictError('ambiguous_hook_key');
  }
  if (!position || !rawHooks) {
    throw new WorkspaceHookNotFoundError(hookKey);
  }
  const { eventName: event, definitionIndex, hookIndex } = position;
  const definitions = Array.isArray(rawHooks[event])
    ? [...(rawHooks[event] as unknown[])]
    : [];
  const definition = definitions[definitionIndex];
  if (!definition || typeof definition !== 'object') {
    // The raw block drifted from the resolved view; refuse rather than
    // splice a position that no longer names the same hook.
    throw new WorkspaceHookNotFoundError(hookKey);
  }
  const def = definition as Record<string, unknown>;
  const hooks = Array.isArray(def['hooks'])
    ? [...(def['hooks'] as unknown[])]
    : [];
  // Env resolution maps entries 1:1, so the located position names the same
  // hook in the raw block. Still refuse to splice a position that no longer
  // holds a keyable hook. Comparing re-computed keys is not an option: a
  // `${VAR}` command hashes differently before resolution by design, so key
  // equality would reject the legitimate env-form delete.
  const rawHook = hooks[hookIndex];
  if (
    !rawHook ||
    typeof rawHook !== 'object' ||
    !isRawHookCompatible(
      rawHook as Record<string, unknown>,
      position.config.type,
    )
  ) {
    throw new WorkspaceHookNotFoundError(hookKey);
  }
  hooks.splice(hookIndex, 1);
  if (hooks.length === 0) {
    definitions.splice(definitionIndex, 1);
  } else {
    definitions[definitionIndex] = { ...def, hooks };
  }
  return [
    {
      scope,
      key: `hooks.${event}`,
      value: definitions.length === 0 ? undefined : definitions,
    },
  ];
}
