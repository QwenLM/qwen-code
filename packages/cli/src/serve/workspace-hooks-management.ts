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

import { HOOKS_CONFIG_FIELDS } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { SettingScope, LoadedSettings } from '../config/settings.js';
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

/**
 * `disableAllHooks` writes the top-level key; `disable`/`enable` add/remove
 * hookKeys in `hooks.disabled` (dedup, order-preserving). The list lives
 * beside the event arrays, so re-injecting the original entry into
 * `hooks.<Event>` cannot resurrect a disabled hook once the registry consumes
 * the list (hooks-core PR); until then the list is recorded, not enforced.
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
    const next = [...current];
    for (const key of disable) {
      if (!next.includes(key)) next.push(key);
    }
    const enabled = new Set(enable);
    const filtered = next.filter((key) => !enabled.has(key));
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
  eventName: string;
  definitionIndex: number;
  hookIndex: number;
}

function isKeyableHook(
  hook: Record<string, unknown>,
): hook is Record<string, unknown> & HookContractConfig {
  switch (hook['type']) {
    case 'command':
      return typeof hook['command'] === 'string' && hook['command'] !== '';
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

/**
 * Locate one hook by its resolved-form key. Env resolution maps values in
 * place, so the resolved block and the raw block share entry positions; the
 * deletion splices the raw clone at the position found here.
 */
function findHookPosition(
  resolvedHooks: Record<string, unknown>,
  hookKey: string,
  eventName?: string,
): HookPosition | undefined {
  for (const [event, definitions] of Object.entries(resolvedHooks)) {
    if (HOOKS_CONFIG_FIELDS.includes(event)) continue;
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
        if (computeHookKey(event, matcher, config) === hookKey) {
          return { eventName: event, definitionIndex, hookIndex };
        }
      }
    }
  }
  return undefined;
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
      ? findHookPosition(resolvedHooks, hookKey, eventName)
      : undefined;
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
    !isKeyableHook(rawHook as Record<string, unknown>)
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
