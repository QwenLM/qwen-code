/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  HookEventName,
  HookType,
  HooksConfigSource,
  isCommandHookArgs,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { describeHookConfig } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import { hookRegistryIdentity } from '@qwen-code/qwen-code-core/hooks/hookRegistry.js';
import { SettingScope } from './settings.js';
import type { LoadedSettings } from './settings.js';
import { inspectHookHealth } from './hook-health.js';
import type { HookHealthStatus } from './hook-health.js';
import { t } from '../i18n/index.js';
import {
  computeHookKey,
  ownDisabledHookEntries,
  removableDisabledHookEntries,
  resolveHookTarget,
} from './hook-key.js';
export {
  computeHookKey,
  ownDisabledHookEntries,
  removableDisabledHookEntries,
  resolveHookTarget,
} from './hook-key.js';
export type { HookIdentityTarget, HookTargetResolution } from './hook-key.js';

/**
 * The hook management contract shared with the core and daemon/Web Shell
 * changes. Once the core change lands, `computeHookKey` and the health probe
 * become re-exports of its core exports; the shapes below are what makes that
 * swap mechanical.
 */

/** Where a hook sits inside its scope's raw event list, for precise deletion. */
export interface HookLocation {
  definitionIndex: number;
  hookIndex: number;
}

export interface ManagedHook {
  key: string;
  eventName: HookEventName;
  matcher: string;
  source: HooksConfigSource;
  scope: SettingScope;
  config: HookConfig;
  name?: string;
  displayText: string;
  /** Exact registry identity (matching HookRegistry === semantics) for duplicate collapse. */
  readonly registryKey?: string;
  /** Normalized listing identity (empty matcher / non-boolean sequential normalized like buildHooksListing). */
  readonly listingRegistryKey?: string;
  /** Normalized listing identity after display normalization (e.g., invalid non-string name). */
  readonly displayRegistryKey?: string;
  /** Normalized listing identity when core's fallback displayableSettingsHook coerced a non-string name. */
  readonly coercedRegistryKey?: string;
  /** All raw fields of the containing definition, used only for deletion. */
  readonly rawDefinitionKey?: string;
  health: HookHealthStatus;
  /** True when disabled by either `hooks.disabled` or per-hook `"enabled": false`. */
  disabled: boolean;
  /** True when an effective scope's `hooks.disabled` names this hook. */
  disabledByList: boolean;
  /** True when the hook definition itself sets `"enabled": false`. */
  disabledByConfig: boolean;
  location: HookLocation;
}

export interface ManagedHooks {
  /** Registry-collapsed rows for presentation and runtime matching. */
  hooks: ManagedHook[];
  /** Every valid raw definition, including registry-collapsed siblings. */
  candidates: ManagedHook[];
  disableAllHooks: boolean;
  trusted: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function primitivePart(value: unknown): string | undefined {
  return value === null || typeof value !== 'object'
    ? `${typeof value}:${String(value)}`
    : undefined;
}

const HOOK_EVENT_NAMES: ReadonlySet<string> = new Set(
  Object.values(HookEventName),
);

/**
 * A display-safe copy; command/args/url/prompt and the raw file stay intact.
 * Invalid names are omitted rather than made into aliases that never existed.
 */
export function toDisplayableHookConfig(config: HookConfig): HookConfig {
  const name: unknown = config.name;
  const copy: Record<string, unknown> = {
    ...config,
    ...(name !== undefined && typeof name !== 'string'
      ? { name: undefined }
      : {}),
  };
  for (const field of ['description', 'statusMessage', 'if']) {
    if (copy[field] === undefined || copy[field] === null) delete copy[field];
    else copy[field] = String(copy[field]);
  }
  for (const [field, type] of [
    ['timeout', 'number'],
    ['async', 'boolean'],
    ['once', 'boolean'],
  ] as const) {
    if (typeof copy[field] !== type) delete copy[field];
  }
  return copy as unknown as HookConfig;
}

/**
 * A settings hook the registry would accept, or undefined. Function hooks
 * cannot come from settings JSON: their callback is not serializable.
 */
export function originalEventDefinitions(
  originalSettings: unknown,
  eventName: string,
): unknown[] {
  if (!isRecord(originalSettings)) return [];
  const hooks = originalSettings['hooks'];
  if (!isRecord(hooks)) return [];
  const definitions = hooks[eventName];
  return Array.isArray(definitions) ? definitions : [];
}

function rawDefinitionIdentity(definition: unknown): string | undefined {
  return JSON.stringify(definition, (_key, value) =>
    isRecord(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      : value,
  );
}

function asSettingsHookConfig(raw: unknown): HookConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const type = raw['type'];
  const literal =
    type === HookType.Command
      ? raw['command']
      : type === HookType.Http
        ? raw['url']
        : type === HookType.Prompt
          ? raw['prompt']
          : undefined;
  if (typeof literal !== 'string' || literal === '') return undefined;
  if (
    type === HookType.Command &&
    raw['args'] !== undefined &&
    !isCommandHookArgs(raw['args'])
  ) {
    return undefined;
  }
  return toDisplayableHookConfig(raw as unknown as HookConfig);
}

function readDisabledList(
  settings: LoadedSettings,
  scope: SettingScope,
  raw: boolean,
): string[] {
  // Native-render harnesses may supply only `{ merged }`; a missing scope
  // contributes no disabled entries instead of breaking dialog rendering.
  const settingsFile =
    typeof settings.forScope === 'function'
      ? settings.forScope(scope)
      : undefined;
  const hooks = (
    (raw ? settingsFile?.originalSettings : settingsFile?.settings) ?? {}
  ).hooks as Record<string, unknown> | undefined;
  if (!isRecord(hooks)) return [];
  const list = hooks['disabled'];
  return Array.isArray(list)
    ? list.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** The resolved non-empty disabled entries of one scope, for matching a hook. */
export function readDisabledEntries(
  settings: LoadedSettings,
  scope: SettingScope,
): string[] {
  return readDisabledList(settings, scope, false).filter(
    (entry) => entry !== '',
  );
}

/** The file's unexpanded entries, for edits that must preserve placeholders. */
export function readRawDisabledEntries(
  settings: LoadedSettings,
  scope: SettingScope,
): string[] {
  return readDisabledList(settings, scope, true);
}

const TRUSTED_DISABLED_SCOPES: readonly SettingScope[] = [
  SettingScope.System,
  SettingScope.SystemDefaults,
  SettingScope.User,
  SettingScope.Workspace,
];

const UNTRUSTED_DISABLED_SCOPES: readonly SettingScope[] = [
  SettingScope.System,
  SettingScope.SystemDefaults,
  SettingScope.User,
];

/** Whether the workspace scope is both active and trusted to govern hooks. */
export function isWorkspaceEffective(settings: LoadedSettings): boolean {
  return (
    settings.workspaceSettingsActive !== false && settings.isTrusted !== false
  );
}

function effectiveDisabledScopes(
  settings: LoadedSettings,
  source?: HooksConfigSource,
): readonly SettingScope[] {
  const workspaceApplies =
    (source === undefined || source === HooksConfigSource.Project) &&
    isWorkspaceEffective(settings);
  return workspaceApplies ? TRUSTED_DISABLED_SCOPES : UNTRUSTED_DISABLED_SCOPES;
}

/**
 * Every effective scope's disabled entries, unioned: one entry anywhere in the
 * scopes that govern `source` disables the hook. Mirroring core's HookRegistry,
 * workspace `hooks.disabled` applies only to project hooks, never across scopes
 * to user, system, extension or ordinary session hooks.
 */
export function disabledEntryUnion(
  settings: LoadedSettings,
  source?: HooksConfigSource,
): Set<string> {
  const union = new Set<string>();
  for (const scope of effectiveDisabledScopes(settings, source)) {
    for (const entry of readDisabledEntries(settings, scope)) union.add(entry);
  }
  return union;
}

/**
 * Effective scopes whose disabled list still names this hook, by its own key
 * or its own name — the same predicate core's `isHookDisabledByList` applies,
 * so the reported state matches the row the listing shows.
 */
export function scopesStillDisabling(
  settings: LoadedSettings,
  hook: Pick<ManagedHook, 'key' | 'name'> & { source?: HooksConfigSource },
): SettingScope[] {
  const entriesForHook = ownDisabledHookEntries(hook);
  return effectiveDisabledScopes(settings, hook.source).filter((scope) => {
    const entries = readDisabledEntries(settings, scope);
    return entriesForHook.some((entry) => entries.includes(entry));
  });
}

function hookRegistryKeyFor(
  config: HookConfig,
  eventName: HookEventName,
  matcher: unknown,
  sequential: unknown,
): string | undefined {
  const parts = [
    eventName,
    primitivePart(hookRegistryIdentity(config, eventName)),
    primitivePart(matcher),
    primitivePart(sequential),
  ];
  return parts.every((part) => part !== undefined)
    ? JSON.stringify(parts)
    : undefined;
}

function listingRegistryKeyFor(
  config: HookConfig,
  eventName: HookEventName,
  matcher: unknown,
  sequential: unknown,
): string | undefined {
  const normalizedMatcher =
    typeof matcher === 'string' && matcher.length > 0 ? matcher : undefined;
  const normalizedSequential =
    typeof sequential === 'boolean' ? sequential : undefined;
  return hookRegistryKeyFor(
    config,
    eventName,
    normalizedMatcher,
    normalizedSequential,
  );
}

/**
 * Every hook configured in the settings files, with its key, health and
 * persisted switch state. Extension and session hooks are not here: they have
 * no settings block to read or write.
 */
export function collectManagedHooks(settings: LoadedSettings): ManagedHooks {
  const globalDisabled = disabledEntryUnion(settings, HooksConfigSource.User);
  const projectDisabled = disabledEntryUnion(
    settings,
    HooksConfigSource.Project,
  );
  const blocks: Array<
    [SettingScope, HooksConfigSource, Record<string, unknown> | undefined]
  > = [
    [SettingScope.System, HooksConfigSource.System, settings.getSystemHooks()],
    [SettingScope.User, HooksConfigSource.User, settings.getUserHooks()],
    [
      SettingScope.Workspace,
      HooksConfigSource.Project,
      settings.forScope(SettingScope.Workspace).settings.hooks as
        | Record<string, unknown>
        | undefined,
    ],
  ];

  const hooks: ManagedHook[] = [];
  const candidates: ManagedHook[] = [];
  for (const [scope, source, block] of blocks) {
    if (!isRecord(block)) continue;
    const disabled =
      source === HooksConfigSource.Project ? projectDisabled : globalDisabled;
    const seen = new Set<string>();
    for (const [eventName, definitions] of Object.entries(block)) {
      if (!HOOK_EVENT_NAMES.has(eventName) || !Array.isArray(definitions)) {
        continue;
      }
      const event = eventName as HookEventName;
      const originalDefinitions =
        scope === SettingScope.System
          ? [
              ...originalEventDefinitions(
                settings.forScope(SettingScope.SystemDefaults).originalSettings,
                eventName,
              ),
              ...originalEventDefinitions(
                settings.forScope(SettingScope.System).originalSettings,
                eventName,
              ),
            ]
          : originalEventDefinitions(
              settings.forScope(scope).originalSettings,
              eventName,
            );
      definitions.forEach((definition, definitionIndex) => {
        if (!isRecord(definition) || !Array.isArray(definition['hooks'])) {
          return;
        }
        // Pass the raw matcher through so the `matcher || '*'` coercion happens
        // exactly once, inside core computeHookKey, identically to the registry:
        // a truthy non-string matcher (e.g. ['Bash'] or []) interpolates the same
        // way the runtime's disable key does, instead of being pre-folded to '*'.
        const matcher = definition['matcher'] as string | undefined;
        // The display/JSON matcher must always be a string (sanitizeText calls
        // .replace on it); a truthy non-string raw matcher is stringified here
        // while the key above keeps core's single `matcher || '*'` coercion.
        const rawMatcher = definition['matcher'];
        const displayMatcher =
          typeof rawMatcher === 'string'
            ? rawMatcher || '*'
            : rawMatcher
              ? String(rawMatcher) || '*'
              : '*';
        (definition['hooks'] as unknown[]).forEach((raw, hookIndex) => {
          const config = asSettingsHookConfig(raw);
          if (!config) return;
          const sourceConfig = raw as unknown as HookConfig;
          const registryKey = hookRegistryKeyFor(
            sourceConfig,
            event,
            definition['matcher'],
            definition['sequential'],
          );
          const listingRegistryKey = listingRegistryKeyFor(
            sourceConfig,
            event,
            definition['matcher'],
            definition['sequential'],
          );
          const originalDefinition = originalDefinitions[definitionIndex];
          const originalHook =
            isRecord(originalDefinition) &&
            Array.isArray(originalDefinition['hooks'])
              ? originalDefinition['hooks'][hookIndex]
              : undefined;
          const key = computeHookKey(
            sourceConfig,
            eventName,
            matcher,
            isRecord(originalHook) ? originalHook : undefined,
          );
          const invalidName =
            isRecord(raw) &&
            raw['name'] !== undefined &&
            typeof raw['name'] !== 'string';
          const health = inspectHookHealth(sourceConfig);
          const displayRegistryKey = listingRegistryKeyFor(
            config,
            event,
            definition['matcher'],
            definition['sequential'],
          );
          const coercedRegistryKey = invalidName
            ? listingRegistryKeyFor(
                {
                  ...config,
                  name: String((raw as Record<string, unknown>)['name']),
                },
                event,
                definition['matcher'],
                definition['sequential'],
              )
            : undefined;
          const disabledByList =
            disabled.has(key) ||
            (config.name !== undefined &&
              config.name !== '' &&
              disabled.has(config.name));
          const disabledByConfig = isRecord(raw) && raw['enabled'] === false;
          const candidate: ManagedHook = {
            key,
            registryKey,
            listingRegistryKey,
            displayRegistryKey,
            ...(coercedRegistryKey !== undefined ? { coercedRegistryKey } : {}),
            rawDefinitionKey:
              isRecord(originalDefinition) && isRecord(originalHook)
                ? rawDefinitionIdentity({
                    ...originalDefinition,
                    hooks: [originalHook],
                  })
                : undefined,
            eventName: event,
            matcher: displayMatcher,
            source,
            scope,
            config,
            ...(config.name !== undefined ? { name: config.name } : {}),
            displayText: describeHookConfig(config),
            health: invalidName
              ? {
                  ...health,
                  status: health.status === 'broken' ? 'broken' : 'warning',
                  message: health.message
                    ? `${health.message} Hook name must be a string; ignoring it for management display.`
                    : 'Hook name must be a string; ignoring it for management display.',
                }
              : health,
            disabled: disabledByList || disabledByConfig,
            disabledByList,
            disabledByConfig,
            location: { definitionIndex, hookIndex },
          };
          candidates.push(candidate);
          if (registryKey !== undefined && seen.has(registryKey)) return;
          if (registryKey !== undefined) seen.add(registryKey);
          hooks.push(candidate);
        });
      });
    }
  }

  return {
    hooks,
    candidates,
    disableAllHooks: settings.merged.disableAllHooks === true,
    trusted: settings.isTrusted,
  };
}

function sameResolvedInvocation(a: HookConfig, b: HookConfig): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case HookType.Command: {
      const other = b as typeof a;
      if (
        a.command !== other.command ||
        JSON.stringify(a.args ?? null) !== JSON.stringify(other.args ?? null)
      ) {
        return false;
      }
      // Two placeholders can resolve to the same command yet be distinct
      // configured hooks with different keys; when the row carries the raw
      // display spelling, it decides identity over the resolved value.
      if (
        other.commandForDisplay !== undefined &&
        (a.commandForDisplay ?? a.command) !== other.commandForDisplay
      ) {
        return false;
      }
      if (
        other.argsForDisplay !== undefined &&
        JSON.stringify(a.argsForDisplay ?? a.args ?? null) !==
          JSON.stringify(other.argsForDisplay)
      ) {
        return false;
      }
      return true;
    }
    case HookType.Http:
      return a.url === (b as typeof a).url;
    case HookType.Prompt:
      return a.prompt === (b as typeof a).prompt;
    case HookType.Function: {
      const other = b as typeof a;
      return (
        (a.id ?? a.name ?? 'unknown') === (other.id ?? other.name ?? 'unknown')
      );
    }
    default:
      return false;
  }
}

/** Match a settings-backed runtime row to its authoritative managed entry. */
export function findManagedHookForRuntimeRow(
  hooks: readonly ManagedHook[],
  row: {
    source: HooksConfigSource;
    eventName: HookEventName;
    config: HookConfig;
    matcher?: string;
    sequential?: boolean;
  },
): ManagedHook | undefined {
  if (
    row.source === HooksConfigSource.Extensions ||
    row.source === HooksConfigSource.Session
  ) {
    return undefined;
  }
  const listingKey = listingRegistryKeyFor(
    row.config,
    row.eventName,
    row.matcher,
    row.sequential,
  );
  const displayRegistryKey = listingRegistryKeyFor(
    toDisplayableHookConfig(row.config),
    row.eventName,
    row.matcher,
    row.sequential,
  );
  const byRegistry =
    listingKey === undefined
      ? []
      : hooks.filter(
          (candidate) =>
            candidate.source === row.source &&
            candidate.eventName === row.eventName &&
            candidate.listingRegistryKey === listingKey &&
            sameResolvedInvocation(candidate.config, row.config),
        );
  const byDisplay =
    displayRegistryKey === undefined
      ? []
      : hooks.filter(
          (candidate) =>
            candidate.source === row.source &&
            candidate.eventName === row.eventName &&
            (candidate.displayRegistryKey === displayRegistryKey ||
              candidate.coercedRegistryKey === displayRegistryKey) &&
            sameResolvedInvocation(candidate.config, row.config),
        );
  let matches = byRegistry.length > 0 ? byRegistry : byDisplay;
  // A placeholder can resolve equal to a literal sibling whose non-string
  // name the listing coerces to the same string. When the registry match only
  // agrees on the resolved value, prefer a unique coerced-name candidate whose
  // raw spelling matches the row exactly.
  if (
    byRegistry.length > 0 &&
    !byRegistry.some((candidate) =>
      sameRawSpelling(candidate.config, row.config),
    )
  ) {
    const coercedExact = byDisplay.filter(
      (candidate) =>
        candidate.coercedRegistryKey === displayRegistryKey &&
        sameRawSpelling(candidate.config, row.config),
    );
    if (
      coercedExact.length > 0 &&
      new Set(coercedExact.map((candidate) => candidate.key)).size === 1
    ) {
      matches = coercedExact;
    }
  }
  if (matches.length === 0) return undefined;
  return new Set(matches.map((candidate) => candidate.key)).size === 1
    ? matches[0]
    : undefined;
}

/** Whether two configs share the same raw (pre-resolution) invocation spelling. */
function sameRawSpelling(a: HookConfig, b: HookConfig): boolean {
  if (a.type !== b.type) return false;
  if (a.type !== HookType.Command) return sameResolvedInvocation(a, b);
  const other = b as typeof a;
  return (
    (a.commandForDisplay ?? a.command) ===
      (other.commandForDisplay ?? other.command) &&
    JSON.stringify(a.argsForDisplay ?? a.args ?? null) ===
      JSON.stringify(other.argsForDisplay ?? other.args ?? null)
  );
}

/** Match a settings-backed runtime row to the first source entry its registry keeps. */
export function hookKeyForRuntimeRow(
  hooks: readonly ManagedHook[],
  row: {
    source: HooksConfigSource;
    eventName: HookEventName;
    config: HookConfig;
    matcher?: string;
    sequential?: boolean;
  },
): string | undefined {
  return findManagedHookForRuntimeRow(hooks, row)?.key;
}

/** Why an exact key cannot identify one physical definition for deletion. */
export function removableDefinitionConflict(
  hooks: readonly ManagedHook[],
  hook: ManagedHook,
  target: string,
): 'scope' | 'same-key' | undefined {
  if (target !== hook.key) return undefined;
  const scoped = hooks.filter(
    (candidate) => candidate.scope === hook.scope && candidate.key === hook.key,
  );
  if (
    new Set(scoped.map((candidate) => candidate.rawDefinitionKey)).size > 1 &&
    scoped.every((candidate) => candidate.rawDefinitionKey !== undefined)
  ) {
    return 'same-key';
  }
  if (
    scoped.length > 1 &&
    scoped.some((candidate) => candidate.rawDefinitionKey === undefined)
  ) {
    return 'same-key';
  }
  if (
    hooks.some(
      (candidate) =>
        candidate.scope !== hook.scope &&
        candidate.key === hook.key &&
        (candidate.scope === SettingScope.User ||
          candidate.scope === SettingScope.Workspace) &&
        candidate.rawDefinitionKey !== hook.rawDefinitionKey,
    )
  ) {
    return 'scope';
  }
  return undefined;
}

/**
 * A hook name is a safe removal target only when it is non-empty, cannot be
 * parsed as a flag, and actually resolves via `resolveHookTarget` (which ranks
 * exact keys and key prefixes ahead of names) to this exact definition.
 */
export function safeUniqueNameForRemoval(
  hooks: readonly ManagedHook[],
  hook: ManagedHook,
): string | null {
  if (
    typeof hook.name !== 'string' ||
    hook.name.length === 0 ||
    hook.name.startsWith('-')
  ) {
    return null;
  }
  const scoped = hooks.filter((candidate) => candidate.scope === hook.scope);
  if (scoped.filter((candidate) => candidate.name === hook.name).length !== 1) {
    return null;
  }
  const resolved = resolveHookTarget(scoped, hook.name);
  if (
    !resolved.ok ||
    resolved.hook.scope !== hook.scope ||
    resolved.hook.eventName !== hook.eventName ||
    resolved.hook.location.definitionIndex !== hook.location.definitionIndex ||
    resolved.hook.location.hookIndex !== hook.location.hookIndex
  ) {
    return null;
  }
  return hook.name;
}

/** An identifier that deletes the intended definition rather than a sibling. */
export function removableHookIdentifier(
  hooks: readonly ManagedHook[],
  hook: ManagedHook,
): string | null {
  if (
    hook.scope !== SettingScope.User &&
    hook.scope !== SettingScope.Workspace
  ) {
    return null;
  }
  const scoped = hooks.filter((candidate) => candidate.scope === hook.scope);
  if (removableDefinitionConflict(scoped, hook, hook.key) === undefined) {
    return hook.key;
  }
  return safeUniqueNameForRemoval(scoped, hook);
}

/** First-seen order preserved, duplicates dropped. */
export function dedupeEntries(entries: readonly string[]): string[] {
  return [...new Set(entries)];
}

export function addDisabledEntry(
  entries: readonly string[],
  entry: string,
): string[] {
  return dedupeEntries([...entries, entry]);
}

export function removeDisabledEntries(
  entries: readonly string[],
  drop: readonly string[],
): string[] {
  const removed = new Set(drop);
  return entries.filter((entry) => !removed.has(entry));
}

/** The settings are on disk, but their resolved values could not be reread. */
export class HookSettingsReadbackError extends Error {
  constructor(scope: SettingScope) {
    super(t('Settings written to {{scope}} could not be reloaded.', { scope }));
  }
}

/**
 * Persists one scope's disabled list. An empty list removes the key instead of
 * writing `[]`, so a file the user never edited stays clean.
 */
export function writeDisabledEntries(
  settings: LoadedSettings,
  scope: SettingScope,
  entries: readonly string[],
  onSaved?: () => void,
): void {
  if (scope === SettingScope.Workspace && !settings.workspaceSettingsActive) {
    throw new Error(
      t('Workspace settings are not active here; use --scope user.'),
    );
  }
  const deduped = dedupeEntries(entries);
  settings.setValue(
    scope,
    'hooks.disabled',
    deduped.length > 0 ? deduped : undefined,
    undefined,
    { throwOnWriteFailure: true },
  );
  onSaved?.();
  // setValue preserves the raw fields; reread to restore their resolved view.
  if (!settings.reloadScopesFromDiskAtomically([scope])) {
    throw new HookSettingsReadbackError(scope);
  }
}

/** Remove entries by resolved identity while retaining the file's raw siblings. */
export function removeDisabledEntriesFromSettings(
  settings: LoadedSettings,
  scope: SettingScope,
  identities: readonly string[],
  onSaved?: () => void,
): void {
  const effectiveIdentities = identities.filter((identity) => identity !== '');
  if (effectiveIdentities.length === 0) return;
  // Keep raw and resolved lists index-aligned (without stripping empty strings
  // before pairing) so an env placeholder that expands to "" never shifts later
  // entries onto the wrong index.
  const alignedResolved = readDisabledList(settings, scope, false);
  if (
    !effectiveIdentities.some((identity) => alignedResolved.includes(identity))
  ) {
    return;
  }
  const raw = readDisabledList(settings, scope, true);
  writeDisabledEntries(
    settings,
    scope,
    raw.filter((entry, index) => {
      const resolvedEntry =
        index < alignedResolved.length ? alignedResolved[index] : entry;
      return (
        resolvedEntry === '' || !effectiveIdentities.includes(resolvedEntry)
      );
    }),
    onSaved,
  );
}

export function writeDisableAllHooks(
  settings: LoadedSettings,
  scope: SettingScope,
  value: boolean,
): void {
  if (scope === SettingScope.Workspace && !settings.workspaceSettingsActive) {
    throw new Error(
      t('Workspace settings are not active here; use --scope user.'),
    );
  }
  settings.setValue(scope, 'disableAllHooks', value, undefined, {
    throwOnWriteFailure: true,
  });
}

/**
 * Scopes whose disabled list an orphan cleanup after removing a hook at
 * `scope` may edit. A notice about a surviving entry must scan exactly these,
 * never a scope the cleanup does not govern.
 */
export function disabledCleanupScopes(
  settings: LoadedSettings,
  scope: SettingScope,
): SettingScope[] {
  return scope === SettingScope.Workspace && isWorkspaceEffective(settings)
    ? [SettingScope.User, SettingScope.Workspace]
    : [SettingScope.User];
}

/**
 * Flips one hook's persisted switch and returns whether it remains disabled.
 * Disabling always writes the user scope, which is writable in an untrusted
 * folder. Enabling removes the identity from the user and workspace files;
 * administrator-owned scopes are never edited.
 */
export function toggleHookDisabled(
  settings: LoadedSettings,
  target: Pick<ManagedHook, 'key' | 'name'> & { source?: HooksConfigSource },
  /** Omitted means the runtime identities are unknown, not empty. */
  additionalTargets?: ReadonlyArray<Pick<ManagedHook, 'key' | 'name'>>,
  onSavedScope?: (scope: SettingScope) => void,
): boolean {
  const { candidates: settingsCandidates } = collectManagedHooks(settings);
  const candidates = [...settingsCandidates, ...(additionalTargets ?? [])];
  const identities = removableDisabledHookEntries(
    candidates,
    target,
    additionalTargets !== undefined,
  );
  const wasDisabled = scopesStillDisabling(settings, target).length > 0;
  if (wasDisabled) {
    const workspaceApplies =
      (target.source === undefined ||
        target.source === HooksConfigSource.Project) &&
      isWorkspaceEffective(settings);
    const writableScopes = workspaceApplies
      ? [SettingScope.User, SettingScope.Workspace]
      : [SettingScope.User];
    for (const scope of writableScopes) {
      removeDisabledEntriesFromSettings(settings, scope, identities, () =>
        onSavedScope?.(scope),
      );
    }
    return scopesStillDisabling(settings, target).length > 0;
  }
  writeDisabledEntries(
    settings,
    SettingScope.User,
    addDisabledEntry(
      readRawDisabledEntries(settings, SettingScope.User),
      target.key,
    ),
    () => onSavedScope?.(SettingScope.User),
  );
  return true;
}

/**
 * Deletes exactly one hook from the raw settings block at its recorded
 * position, then drops the definition when it empties and the event key when
 * its definition list empties. Sibling hooks, sibling definitions and every
 * other settings key are left as they were.
 *
 * The position, not the key, identifies the entry: keys are computed from
 * resolved values while the file holds the raw ones, and the two differ
 * wherever a `${VAR}` placeholder was expanded.
 */
export function removeHookFromSettings(
  settings: LoadedSettings,
  hook: ManagedHook,
  onSaved?: () => void,
  /**
   * Runtime extension/session identities. Omitting them (standalone CLI) means
   * they are unknown, not empty: a name entry may still disable one of them, so
   * only key-form entries are pruned. An explicit array — even empty — is a
   * completed enumeration and allows name aliases to be cleaned up.
   */
  additionalTargets?: ReadonlyArray<Pick<ManagedHook, 'key' | 'name'>>,
): void {
  const { scope, eventName } = hook;
  const { definitionIndex, hookIndex } = hook.location;
  if (scope !== SettingScope.User && scope !== SettingScope.Workspace) {
    throw new Error(
      t(
        'System hooks live in an administrator-owned settings file and cannot be removed here.',
      ),
    );
  }
  if (scope === SettingScope.Workspace && !settings.workspaceSettingsActive) {
    throw new Error(
      t('Workspace settings are not active here; use --scope user.'),
    );
  }
  const runtimeTargets = additionalTargets ?? [];
  const identities = removableDisabledHookEntries(
    [...collectManagedHooks(settings).candidates, ...runtimeTargets],
    hook,
    additionalTargets !== undefined,
  );
  const file = settings.forScope(scope);
  const rawHooks = (file.originalSettings as Record<string, unknown>)['hooks'];
  if (!isRecord(rawHooks) || !Array.isArray(rawHooks[eventName])) {
    throw new Error(
      t('No {{event}} hooks are configured in {{scope}} settings.', {
        event: eventName,
        scope,
      }),
    );
  }
  const definitions = structuredClone(rawHooks[eventName]) as unknown[];
  const definition = definitions[definitionIndex];
  if (!isRecord(definition) || !Array.isArray(definition['hooks'])) {
    throw new Error(
      t('The {{event}} definition no longer exists.', { event: eventName }),
    );
  }
  const hooks = definition['hooks'] as unknown[];
  hooks.splice(hookIndex, 1);
  if (hooks.length === 0) definitions.splice(definitionIndex, 1);
  settings.setValue(
    scope,
    ['hooks', eventName],
    definitions.length > 0 ? definitions : undefined,
    undefined,
    { throwOnWriteFailure: true },
  );
  onSaved?.();
  if (!settings.reloadScopesFromDiskAtomically([scope])) {
    throw new HookSettingsReadbackError(scope);
  }
  const remaining: ReadonlyArray<Pick<ManagedHook, 'key' | 'name'>> = [
    ...collectManagedHooks(settings).candidates,
    ...runtimeTargets,
  ];
  const orphaned = identities.filter(
    (identity) =>
      !remaining.some(
        (candidate) =>
          candidate.key === identity || candidate.name === identity,
      ),
  );
  const cleanupScopes = disabledCleanupScopes(settings, scope);
  for (const targetScope of cleanupScopes) {
    removeDisabledEntriesFromSettings(settings, targetScope, orphaned);
  }
}
