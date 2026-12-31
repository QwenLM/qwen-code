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
import {
  SettingScope,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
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
    readonly code:
      | 'ambiguous_hook_key'
      | 'hook_disabled_in_other_scope'
      | 'workspace_settings_inactive',
  ) {
    super(
      code === 'ambiguous_hook_key'
        ? 'Multiple hooks match this key in the requested scope.'
        : code === 'workspace_settings_inactive'
          ? 'Workspace settings are not active here; use the user scope.'
          : 'This hook is disabled in a different scope.',
    );
  }
}

export interface DisabledEntry {
  raw: string;
  resolved: string;
}

/**
 * The `hooks.disabled` list as written and as the loader resolves it. Both are
 * kept positionally because `${VAR}` may appear in an entry as well as in a
 * hook's `name`; deleting by index removes the entry whichever spelling it
 * uses.
 */
export function readDisabledEntries(
  settings: LoadedSettings,
  scope: SettingScope,
): DisabledEntry[] {
  const fork = settings.forScope(scope);
  const rawHooks = fork.originalSettings.hooks as
    | Record<string, unknown>
    | undefined;
  const raw = Array.isArray(rawHooks?.['disabled'])
    ? (rawHooks['disabled'] as unknown[])
    : [];
  const resolvedHooks = fork.settings.hooks as
    | Record<string, unknown>
    | undefined;
  const resolved = Array.isArray(resolvedHooks?.['disabled'])
    ? (resolvedHooks['disabled'] as unknown[])
    : [];
  const entries: DisabledEntry[] = [];
  raw.forEach((value, index) => {
    if (typeof value !== 'string' || value === '') return;
    const resolvedValue = resolved[index];
    entries.push({
      raw: value,
      resolved: typeof resolvedValue === 'string' ? resolvedValue : value,
    });
  });
  return entries;
}

const DISABLED_SCOPES = [
  SettingScope.User,
  SettingScope.Workspace,
  SettingScope.System,
  SettingScope.SystemDefaults,
] as const;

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

interface HookIdentityIndex {
  /** Per v1 key: the hooks' non-empty names, and whether a project hook holds it. */
  byKey: Map<string, { names: Set<string>; project: boolean }>;
  /** Which keys claim each name. */
  nameOwners: Map<string, Set<string>>;
  /** Every v1 key minted by any scanned hook. */
  keys: Set<string>;
  /** How many scanned hooks mint each key. */
  keyCounts: Map<string, number>;
  /** How many scanned hooks carry each name. */
  nameCounts: Map<string, number>;
}

/**
 * Index the hooks a `hooks.disabled` entry can address. An entry matches a
 * hook's v1 key or its non-empty `name`, and a workspace-tier list reaches
 * only project hooks — both facts are read from each scope's resolved hooks
 * once per write.
 */
function indexHookIdentities(settings: LoadedSettings): HookIdentityIndex {
  const byKey = new Map<string, { names: Set<string>; project: boolean }>();
  const nameOwners = new Map<string, Set<string>>();
  const keys = new Set<string>();
  const keyCounts = new Map<string, number>();
  const nameCounts = new Map<string, number>();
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
          const key = computeHookKey(event, matcher, config);
          keys.add(key);
          keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
          const entry = byKey.get(key) ?? {
            names: new Set<string>(),
            project: false,
          };
          if (scope === SettingScope.Workspace) entry.project = true;
          if (typeof config['name'] === 'string' && config['name'] !== '') {
            entry.names.add(config['name']);
            const owners = nameOwners.get(config['name']) ?? new Set<string>();
            owners.add(key);
            nameOwners.set(config['name'], owners);
            nameCounts.set(
              config['name'],
              (nameCounts.get(config['name']) ?? 0) + 1,
            );
          }
          byKey.set(key, entry);
        }
      }
    }
  }
  return { byKey, nameOwners, keys, keyCounts, nameCounts };
}

/**
 * Names a write may remove for one key: a name held by a hook with that key
 * only when no other hook claims it (as a name or as a key) and no runtime
 * hook outside the settings scopes claims it. Removing a shared name would
 * re-enable a hook the caller never named — the same rule the CLI toggle
 * applies.
 */
export interface RuntimeHookClaims {
  /** Names runtime hooks outside the settings scopes claim. */
  names: ReadonlySet<string>;
  /** Keys runtime hooks outside the settings scopes mint. */
  keys: ReadonlySet<string>;
}

function prunableHookNames(
  index: HookIdentityIndex,
  key: string,
  runtimeClaims?: RuntimeHookClaims,
): Set<string> {
  const names = new Set<string>();
  const candidates = index.byKey.get(key)?.names;
  if (!candidates) return names;
  const instances = index.keyCounts.get(key) ?? 0;
  for (const name of candidates) {
    const owners = index.nameOwners.get(name) ?? new Set<string>();
    const shared = [...owners].some((owner) => owner !== key);
    if (shared || (index.keys.has(name) && name !== key)) continue;
    // Key addressing cannot tell same-key hooks apart: only a name every
    // same-key instance carries follows the key's own all-instances reach.
    if ((index.nameCounts.get(name) ?? 0) < instances) continue;
    if (runtimeClaims?.names.has(name)) continue;
    names.add(name);
  }
  return names;
}

/**
 * Entries an `enable` may remove for one key: the key itself, plus every
 * prunable name that addresses the same hook.
 */
function removableIdentities(
  index: HookIdentityIndex,
  key: string,
  runtimeClaims?: RuntimeHookClaims,
): Set<string> {
  const identities = new Set<string>([key]);
  for (const name of prunableHookNames(index, key, runtimeClaims)) {
    identities.add(name);
  }
  return identities;
}

/**
 * Entries left orphaned by deleting one hook: its own name only when no other
 * hook carries it or claims it as a key, and its key only when no other hook
 * keeps minting it. Hooks outside the settings scopes that the live runtimes
 * report keep their claims.
 */
function orphanedIdentities(
  index: HookIdentityIndex,
  key: string,
  ownNames: ReadonlySet<string>,
  runtimeClaims?: RuntimeHookClaims,
): Set<string> {
  const identities = new Set<string>();
  for (const name of ownNames) {
    const owners = index.nameOwners.get(name) ?? new Set<string>();
    const shared = [...owners].some((owner) => owner !== key);
    if (shared || (index.keys.has(name) && name !== key)) continue;
    if ((index.nameCounts.get(name) ?? 0) > 1) continue;
    if (runtimeClaims?.names.has(name)) continue;
    identities.add(name);
  }
  if ((index.keyCounts.get(key) ?? 0) <= 1 && !runtimeClaims?.keys.has(key)) {
    identities.add(key);
  }
  return identities;
}

/**
 * `disableAllHooks` writes the top-level key; `disable`/`enable` add/remove
 * hookKeys in `hooks.disabled` (dedup, order-preserving). The list lives
 * beside the event arrays, so re-injecting the original entry into
 * `hooks.<Event>` cannot resurrect a disabled hook.
 */
export function buildHooksStateWrites(
  settings: LoadedSettings,
  change: HooksStateChange,
  runtimeClaims?: RuntimeHookClaims,
): WorkspaceSettingsWrite[] {
  if (
    change.scope === SettingScope.Workspace &&
    !settings.workspaceSettingsActive
  ) {
    throw new WorkspaceHookConflictError('workspace_settings_inactive');
  }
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
    const currentEntries = readDisabledEntries(settings, change.scope);
    const current = currentEntries.map((entry) => entry.raw);
    const drop = new Set<string>();
    if (enable.length > 0) {
      const index = indexHookIdentities(settings);
      const removable = new Map(
        enable.map((key) => [
          key,
          removableIdentities(index, key, runtimeClaims),
        ]),
      );
      // Another scope blocks when it holds any identity addressing this key,
      // even one this write cannot prune (e.g. a same-key sibling's name).
      const blocking = new Map(
        enable.map((key) => {
          const ids = new Set(removable.get(key)!);
          for (const name of index.byKey.get(key)?.names ?? []) ids.add(name);
          return [key, ids];
        }),
      );
      // Clearing one scope is real progress when that scope holds the entry:
      // a project hook disabled in both user and workspace lists is cleared by
      // the dialog's per-scope writes one owner at a time. Only an enable with
      // nothing to clear here that another scope still holds refuses a no-op.
      for (const key of enable) {
        const ids = removable.get(key)!;
        if (
          currentEntries.some(
            (entry) => ids.has(entry.raw) || ids.has(entry.resolved),
          )
        ) {
          continue;
        }
        const tier = index.byKey.get(key);
        for (const scope of DISABLED_SCOPES) {
          if (scope === change.scope) continue;
          if (scope === SettingScope.Workspace && !settings.isTrusted) continue;
          const held = readDisabledEntries(settings, scope);
          if (held.length === 0) continue;
          // Only a hook known to live outside the project tier is out of reach
          // of a workspace list.
          if (scope === SettingScope.Workspace && tier && !tier.project) {
            continue;
          }
          const conflicts = blocking.get(key)!;
          if (
            held.some(
              (entry) =>
                conflicts.has(entry.raw) || conflicts.has(entry.resolved),
            )
          ) {
            throw new WorkspaceHookConflictError(
              'hook_disabled_in_other_scope',
            );
          }
        }
      }
      for (const ids of removable.values()) for (const id of ids) drop.add(id);
    }
    const next: string[] = [];
    const seen = new Set<string>();
    for (const entry of currentEntries) {
      if (drop.has(entry.raw) || drop.has(entry.resolved)) continue;
      if (seen.has(entry.raw)) continue;
      seen.add(entry.raw);
      next.push(entry.raw);
    }
    for (const key of disable) {
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(key);
    }
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      writes.push({
        scope: change.scope,
        key: 'hooks.disabled',
        value: next.length > 0 ? next : undefined,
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
  runtimeClaims?: RuntimeHookClaims,
  aliasKeys?: readonly string[],
): WorkspaceSettingsWrite[] {
  if (scope === SettingScope.Workspace && !settings.workspaceSettingsActive) {
    throw new WorkspaceHookConflictError('workspace_settings_inactive');
  }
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
  const writes: WorkspaceSettingsWrite[] = [
    {
      scope,
      key: `hooks.${event}`,
      value: definitions.length === 0 ? undefined : definitions,
    },
  ];
  // Deleting one hook must not leave its disable entry behind: the key is a
  // content hash, so a re-added identical hook would be born disabled, and a
  // stale name entry would reach hooks added later. Only this hook's own
  // identities are candidates — a same-key sibling may carry another name.
  const ownName = position.config.name;
  const index = indexHookIdentities(settings);
  const orphaned = orphanedIdentities(
    index,
    hookKey,
    new Set<string>(
      typeof ownName === 'string' && ownName !== '' ? [ownName] : [],
    ),
    runtimeClaims,
  );
  for (const alias of aliasKeys ?? []) {
    if (alias === hookKey) continue;
    // The deleted hook resolves to hookKey in this environment, so any count
    // on an alias key belongs to another hook and must keep its entry.
    if ((index.keyCounts.get(alias) ?? 0) > 0) continue;
    if (runtimeClaims?.keys.has(alias)) continue;
    orphaned.add(alias);
  }
  const disabled = readDisabledEntries(settings, scope);
  const kept = disabled.filter(
    (entry) => !orphaned.has(entry.raw) && !orphaned.has(entry.resolved),
  );
  if (kept.length !== disabled.length) {
    writes.push({
      scope,
      key: 'hooks.disabled',
      value: kept.length > 0 ? kept.map((entry) => entry.raw) : undefined,
    });
  }
  return writes;
}
