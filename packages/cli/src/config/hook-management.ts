/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
  isCommandHookArgs,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { describeHookConfig } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import { SettingScope } from './settings.js';
import type { LoadedSettings } from './settings.js';
import { inspectHookHealth } from './hook-health.js';
import type { HookHealthStatus } from './hook-health.js';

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
  health: HookHealthStatus;
  /** Disabled by an entry in any scope's `hooks.disabled`, or by name. */
  disabled: boolean;
  location: HookLocation;
}

export interface ManagedHooks {
  hooks: ManagedHook[];
  disableAllHooks: boolean;
  trusted: boolean;
}

function canonicalHookJson(config: HookConfig): string {
  if (config.type === HookType.Command) {
    return Array.isArray(config.args)
      ? JSON.stringify({
          type: 'command',
          command: config.command,
          args: config.args,
        })
      : JSON.stringify({ type: 'command', command: config.command });
  }
  if (config.type === HookType.Http) {
    return JSON.stringify({ type: 'http', url: config.url });
  }
  if (config.type === HookType.Prompt) {
    return JSON.stringify({ type: 'prompt', prompt: config.prompt });
  }
  return JSON.stringify({
    type: 'function',
    id: config.id ?? config.name ?? 'unknown',
  });
}

/**
 * Stable identity of one hook: event, matcher and a digest of what it runs.
 * Display fields (name, description, statusMessage) never enter the digest, so
 * renaming a hook does not orphan its disabled entry.
 *
 * Signature and digest match the core hooks change so this becomes a
 * re-export of its export once that lands.
 */
export function computeHookKey(
  config: HookConfig,
  eventName: HookEventName | string,
  matcher?: string,
): string {
  const digest = createHash('sha256')
    .update(canonicalHookJson(config))
    .digest('hex')
    .slice(0, 16);
  return `v1:${eventName}:${matcher || '*'}:${digest}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const HOOK_EVENT_NAMES: ReadonlySet<string> = new Set(
  Object.values(HookEventName),
);

/**
 * A settings hook the registry would accept, or undefined. Function hooks
 * cannot come from settings JSON: their callback is not serializable.
 */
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
  return raw as unknown as HookConfig;
}

/** The disabled entries of one scope, as configured. */
export function readDisabledEntries(
  settings: LoadedSettings,
  scope: SettingScope,
): string[] {
  // Native-render harnesses may supply only `{ merged }`; a missing scope
  // contributes no disabled entries instead of breaking dialog rendering.
  const settingsFile =
    typeof settings.forScope === 'function'
      ? settings.forScope(scope)
      : undefined;
  const hooks = (settingsFile?.settings ?? {}).hooks as
    | Record<string, unknown>
    | undefined;
  if (!isRecord(hooks)) return [];
  const list = hooks['disabled'];
  return Array.isArray(list)
    ? list.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

const DISABLED_SCOPES: readonly SettingScope[] = [
  SettingScope.System,
  SettingScope.SystemDefaults,
  SettingScope.User,
  SettingScope.Workspace,
];

/** Every scope's disabled entries, unioned: one entry anywhere disables it. */
export function disabledEntryUnion(settings: LoadedSettings): Set<string> {
  const union = new Set<string>();
  for (const scope of DISABLED_SCOPES) {
    for (const entry of readDisabledEntries(settings, scope)) union.add(entry);
  }
  return union;
}

/** Scopes whose disabled list still names this hook, by key or by name. */
export function scopesStillDisabling(
  settings: LoadedSettings,
  hook: Pick<ManagedHook, 'key' | 'name'>,
): SettingScope[] {
  return DISABLED_SCOPES.filter((scope) => {
    const entries = readDisabledEntries(settings, scope);
    return (
      entries.includes(hook.key) ||
      (hook.name !== undefined && entries.includes(hook.name))
    );
  });
}

/**
 * Every hook configured in the settings files, with its key, health and
 * persisted switch state. Extension and session hooks are not here: they have
 * no settings block to read or write.
 */
export function collectManagedHooks(settings: LoadedSettings): ManagedHooks {
  const disabled = disabledEntryUnion(settings);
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
  for (const [scope, source, block] of blocks) {
    if (!isRecord(block)) continue;
    for (const [eventName, definitions] of Object.entries(block)) {
      if (!HOOK_EVENT_NAMES.has(eventName) || !Array.isArray(definitions)) {
        continue;
      }
      const event = eventName as HookEventName;
      definitions.forEach((definition, definitionIndex) => {
        if (!isRecord(definition) || !Array.isArray(definition['hooks'])) {
          return;
        }
        const matcher =
          typeof definition['matcher'] === 'string'
            ? definition['matcher']
            : undefined;
        (definition['hooks'] as unknown[]).forEach((raw, hookIndex) => {
          const config = asSettingsHookConfig(raw);
          if (!config) return;
          const key = computeHookKey(config, eventName, matcher);
          hooks.push({
            key,
            eventName: event,
            matcher: matcher || '*',
            source,
            scope,
            config,
            ...(config.name !== undefined ? { name: config.name } : {}),
            displayText: describeHookConfig(config),
            health: inspectHookHealth(config),
            disabled:
              disabled.has(key) ||
              (config.name !== undefined && disabled.has(config.name)),
            location: { definitionIndex, hookIndex },
          });
        });
      });
    }
  }

  return {
    hooks,
    disableAllHooks: settings.merged.disableAllHooks === true,
    trusted: settings.isTrusted,
  };
}

export type HookTargetResolution =
  | { ok: true; hook: ManagedHook }
  | { ok: false; reason: 'not-found' | 'ambiguous'; candidates: ManagedHook[] };

/**
 * Resolves a user-supplied target: an exact key, a unique key prefix, or a
 * unique name. An exact key always wins, because two scopes defining the same
 * hook share one key and the scope is chosen separately. Any other tier with
 * more than one candidate is refused rather than silently picked.
 */
export function resolveHookTarget(
  hooks: readonly ManagedHook[],
  target: string,
): HookTargetResolution {
  const exact = hooks.filter((hook) => hook.key === target);
  if (exact.length > 0) return { ok: true, hook: exact[0]! };
  const tiers = [
    hooks.filter((hook) => hook.key.startsWith(target)),
    hooks.filter((hook) => hook.name === target),
  ];
  for (const tier of tiers) {
    if (tier.length === 1) return { ok: true, hook: tier[0]! };
    if (tier.length > 1) {
      return { ok: false, reason: 'ambiguous', candidates: tier };
    }
  }
  return { ok: false, reason: 'not-found', candidates: [] };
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

/**
 * Persists one scope's disabled list. An empty list removes the key instead of
 * writing `[]`, so a file the user never edited stays clean.
 */
export function writeDisabledEntries(
  settings: LoadedSettings,
  scope: SettingScope,
  entries: readonly string[],
): void {
  const deduped = dedupeEntries(entries);
  settings.setValue(
    scope,
    'hooks.disabled',
    deduped.length > 0 ? deduped : undefined,
    undefined,
    { throwOnWriteFailure: true },
  );
}

export function writeDisableAllHooks(
  settings: LoadedSettings,
  scope: SettingScope,
  value: boolean,
): void {
  settings.setValue(scope, 'disableAllHooks', value, undefined, {
    throwOnWriteFailure: true,
  });
}

/**
 * Flips one hook's persisted switch and returns whether it remains disabled.
 * Disabling always writes the user scope, which is writable in an untrusted
 * folder. Enabling removes the identity from the user and workspace files;
 * administrator-owned scopes are never edited.
 */
export function toggleHookDisabled(
  settings: LoadedSettings,
  target: { key: string; name?: string },
): boolean {
  const identities =
    target.name !== undefined ? [target.key, target.name] : [target.key];
  const wasDisabled = scopesStillDisabling(settings, target).length > 0;
  if (wasDisabled) {
    for (const scope of [SettingScope.User, SettingScope.Workspace]) {
      const entries = readDisabledEntries(settings, scope);
      if (identities.some((identity) => entries.includes(identity))) {
        writeDisabledEntries(
          settings,
          scope,
          removeDisabledEntries(entries, identities),
        );
      }
    }
    return scopesStillDisabling(settings, target).length > 0;
  }
  writeDisabledEntries(
    settings,
    SettingScope.User,
    addDisabledEntry(
      readDisabledEntries(settings, SettingScope.User),
      target.key,
    ),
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
): void {
  const { scope, eventName } = hook;
  const { definitionIndex, hookIndex } = hook.location;
  if (scope !== SettingScope.User && scope !== SettingScope.Workspace) {
    throw new Error(
      'System hooks live in an administrator-owned settings file and cannot be removed here.',
    );
  }
  const file = settings.forScope(scope);
  const rawHooks = (file.originalSettings as Record<string, unknown>)['hooks'];
  if (!isRecord(rawHooks) || !Array.isArray(rawHooks[eventName])) {
    throw new Error(
      `No ${eventName} hooks are configured in ${scope} settings.`,
    );
  }
  const definitions = structuredClone(rawHooks[eventName]) as unknown[];
  const definition = definitions[definitionIndex];
  if (!isRecord(definition) || !Array.isArray(definition['hooks'])) {
    throw new Error(`The ${eventName} definition no longer exists.`);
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
}
