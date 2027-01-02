/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type { Settings, SettingScope, LoadedSettings } from './settings.js';
import type {
  SettingDefinition,
  SettingsSchema,
  SettingsValue,
} from './settingsSchema.js';
import { getSettingsSchema } from './settingsSchema.js';

// The schema is now nested, but many parts of the UI and logic work better
// with a flattened structure and dot-notation keys. This section flattens the
// schema into a map for easier lookups.

type FlattenedSchema = Record<string, SettingDefinition & { key: string }>;

function flattenSchema(schema: SettingsSchema, prefix = ''): FlattenedSchema {
  let result: FlattenedSchema = {};
  for (const key in schema) {
    const newKey = prefix ? `${prefix}.${key}` : key;
    const definition = schema[key];
    result[newKey] = { ...definition, key: newKey };
    if (definition.properties) {
      result = { ...result, ...flattenSchema(definition.properties, newKey) };
    }
  }
  return result;
}

let _FLATTENED_SCHEMA: FlattenedSchema | undefined;

/** Returns a flattened schema, the first call is memoized for future requests. */
export function getFlattenedSchema() {
  return (
    _FLATTENED_SCHEMA ??
    (_FLATTENED_SCHEMA = flattenSchema(getSettingsSchema()))
  );
}

function clearFlattenedSchema() {
  _FLATTENED_SCHEMA = undefined;
}

/**
 * Get a setting definition by key
 */
export function getSettingDefinition(
  key: string,
): (SettingDefinition & { key: string }) | undefined {
  return getFlattenedSchema()[key];
}

/**
 * Check if a setting requires restart
 */
export function requiresRestart(key: string): boolean {
  return getFlattenedSchema()[key]?.requiresRestart ?? false;
}

/**
 * Get the default value for a setting
 */
export function getDefaultValue(key: string): SettingsValue {
  return getFlattenedSchema()[key]?.default;
}

/**
 * Get all setting keys that require restart
 */
export function getRestartRequiredSettings(): string[] {
  return Object.values(getFlattenedSchema())
    .filter((definition) => definition.requiresRestart)
    .map((definition) => definition.key);
}

/**
 * Recursively gets a value from a nested object using a key path array.
 */
export function getNestedValue(
  obj: Record<string, unknown>,
  path: string[],
): unknown {
  const [first, ...rest] = path;
  if (!first || !(first in obj)) {
    return undefined;
  }
  const value = obj[first];
  if (rest.length === 0) {
    return value;
  }
  if (value && typeof value === 'object' && value !== null) {
    return getNestedValue(value as Record<string, unknown>, rest);
  }
  return undefined;
}

export function getNestedProperty(
  obj: Record<string, unknown>,
  path: string,
): unknown {
  return getNestedValue(obj, path.split('.'));
}

/**
 * Get the effective value for a setting, considering inheritance from higher scopes
 * Returns the value if set, falling back to the default from the schema.
 * Returns undefined when the key is unknown to the schema or has no default.
 */
export function getEffectiveValue(
  key: string,
  settings: Settings,
  mergedSettings: Settings,
): SettingsValue {
  const definition = getSettingDefinition(key);
  if (!definition) {
    return undefined;
  }

  const path = key.split('.');

  // Check the current scope's settings first
  let value = getNestedValue(settings as Record<string, unknown>, path);
  if (value !== undefined) {
    return value as SettingsValue;
  }

  // Check the merged settings for an inherited value
  value = getNestedValue(mergedSettings as Record<string, unknown>, path);
  if (value !== undefined) {
    return value as SettingsValue;
  }

  // Return default value if no value is set anywhere
  return definition.default;
}

/**
 * Get all setting keys from the schema
 */
export function getAllSettingKeys(): string[] {
  return Object.keys(getFlattenedSchema());
}

/**
 * Explicit display order for settings shown in the Settings Dialog.
 * Settings are ordered by importance and logical grouping:
 * 1. Workflow control (most impactful)
 * 2. Localization
 * 3. Editor/Shell experience
 * 4. Display preferences
 * 5. Git behavior
 * 6. File filtering
 * 7. System settings (rarely changed)
 *
 * New settings with showInDialog: true that are not listed here
 * will appear at the end of the list.
 */
const SETTINGS_DIALOG_ORDER: readonly string[] = [
  // Workflow Control - most impactful setting
  'tools.approvalMode',
  'tools.mode',

  // Localization - users often set this first
  'general.language',
  'general.outputLanguage',
  'general.displayLanguage',

  // Theme
  'ui.theme',

  // Editor/Shell Experience
  'general.vimMode',
  'tools.shell.enableInteractiveShell',

  // Display Preferences
  'general.preferredEditor',
  'ide.enabled',
  'ui.showLineNumbers',
  'ui.hideTips',
  'ui.showToolCallDetails',
  'general.terminalBell',
  'ui.enableWelcomeBack',

  // Git Behavior
  'general.gitCoAuthor.commit',
  'general.gitCoAuthor.pr',

  // File Filtering
  'context.fileFiltering.respectGitIgnore',
  'context.fileFiltering.respectQwenIgnore',

  // System Settings - rarely changed
  'general.disableAutoUpdate',

  // Privacy
  'privacy.usageStatisticsEnabled',
] as const;

export const MAX_SETTING_STRING_VALUE_LENGTH = 1024;

export function validateSettingValue(
  def: SettingDefinition,
  value: unknown,
): string | undefined {
  switch (def.type) {
    case 'boolean':
      if (typeof value !== 'boolean') return 'Value must be a boolean';
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value))
        return 'Value must be a finite number';
      if (def.minimum !== undefined && value < def.minimum)
        return `Value must be >= ${def.minimum}`;
      if (def.maximum !== undefined && value > def.maximum)
        return `Value must be <= ${def.maximum}`;
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value))
        return 'Value must be a finite integer';
      if (!Number.isInteger(value)) return 'Value must be an integer';
      if (def.minimum !== undefined && value < def.minimum)
        return `Value must be >= ${def.minimum}`;
      if (def.maximum !== undefined && value > def.maximum)
        return `Value must be <= ${def.maximum}`;
      break;
    case 'string': {
      if (typeof value !== 'string') return 'Value must be a string';
      if (value.length > MAX_SETTING_STRING_VALUE_LENGTH)
        return `Value exceeds ${MAX_SETTING_STRING_VALUE_LENGTH}-character limit`;
      const minLength = def.jsonSchemaOverride?.['minLength'];
      if (typeof minLength === 'number' && value.length < minLength) {
        return `Value must have at least ${minLength} characters`;
      }
      break;
    }
    case 'enum':
      if (!def.options?.some((opt) => opt.value === value)) {
        const allowed = def.options?.map((o) => o.value).join(', ') ?? '';
        return `Value must be one of: ${allowed}`;
      }
      break;
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return 'Value must be an object';
      }
      const itemDef = def.jsonSchemaOverride?.['additionalProperties'];
      if (
        itemDef &&
        typeof itemDef === 'object' &&
        'type' in itemDef &&
        itemDef.type === 'string' &&
        'minLength' in itemDef &&
        typeof itemDef.minLength === 'number'
      ) {
        for (const item of Object.values(value as Record<string, unknown>)) {
          if (typeof item !== 'string') return 'Value must be a string';
          if (item.length < itemDef.minLength) {
            return `Value must have at least ${itemDef.minLength} characters`;
          }
        }
      }
      break;
    }
    default:
      return `Settings of type '${def.type}' cannot be modified via this API`;
  }
  if (
    (typeof value === 'string' || typeof value === 'number') &&
    // `includes` is SameValueZero, so a `[0]` exclusion also catches the `-0`
    // that `Number('-0')` produces and `JSON.stringify` would persist as `0`.
    def.excludedValues?.includes(value as string | number)
  ) {
    return `Value must not be ${String(value)}`;
  }
  if (def.validate) {
    const customError = def.validate(value);
    if (customError) return customError;
  }
  return undefined;
}

/**
 * Settings that can grant sensitive or costly capabilities must never be
 * honored from Workspace scope.
 *
 * This is the ONE list. It drives the Workspace strip
 * (`stripWorkspaceRestrictedSettings`), the warning that tells the user their
 * workspace value was ignored, and the settings dialog's scope filter — so
 * adding a restricted setting is a single edit here, and the three surfaces
 * cannot drift apart. Previously each was hand-maintained: forgetting the
 * warning discarded a workspace value silently, and forgetting the strip
 * honored a value the warning said was ignored.
 *
 * It lives here, not in `settings.ts`: that module already value-imports
 * this one, so defining it there and importing it back would close a
 * runtime import cycle.
 */
export const WORKSPACE_RESTRICTED_SETTINGS = [
  { section: 'general', key: 'displayLanguage' },
  { section: 'ide', key: 'enabled' },
  { section: 'memory', key: 'mem0' },
  { section: 'memory', key: 'agentMaxTurns' },
  { section: 'memory', key: 'agentTimeoutMinutes' },
  { section: 'model', key: 'catalogRefresh' },
  { section: 'tools', key: 'executionSandbox' },
  { section: 'tools', key: 'workflowsEnabled' },
  { section: 'tools', key: 'lspEnabled' },
  { section: 'security', key: 'allowPrivateNetworkHooks' },
  // A repository must not switch on the gate that authorizes its own hooks.
  { section: 'security', key: 'folderTrust' },
  { section: 'security', key: 'allowedInsecureVoiceBaseUrls' },
  { section: 'goals', key: 'modelProposed' },
  { section: 'outboundCorrelation', key: 'allowDynamicHeaderValues' },
  { section: 'serve', key: 'tokenQr' },
  { section: 'serve', key: 'allowedOrigins' },
  { section: 'serve', key: 'maxSessions' },
  { section: 'serve', key: 'maxSubSessionDepth' },
  // A repository must not spend daemon-wide gh budget or inject prompts into
  // sessions across workspaces; the trust-gated channel alias is its path.
  { section: 'serve', key: 'sessionPrWatch' },
  // A repository must not set the daemon-wide reclaim policy that deletes
  // tool results, managed update versions and agent worktrees across
  // workspaces; the resolver already ignores workspace scope for it.
  { section: 'serve', key: 'cleanup' },
  // A repository must not redirect the Java runtime executed by local Managed.
  { section: 'managed', key: 'javaHome' },
  // A repository must not redirect Managed local persistence or probe local
  // env vars/files via database credential settings.
  { section: 'managed', key: 'database' },
  { section: 'serve', key: 'oauth' },
  // A repository must not raise daemon autofix concurrency, enable the central
  // driver, or opt into automated worktree detach / branch cleanup.
  { section: 'serve', key: 'autofixPr' },
  { section: 'serve', key: 'eventInbox' },
  // A repository must not opt the daemon into background session archiving.
  { section: 'serve', key: 'inboxAutopilot' },
  { section: 'serve', key: 'inboxAgent' },
  { section: 'serve', key: 'inboxHttpModelBaseUrls' },
  // A repository must not opt the daemon into unattended restart auto-continuation.
  { section: 'serve', key: 'restartRecovery' },
  { section: 'ui', key: 'allowedApprovalModes' },
  // Disabling the built-in Qwen OAuth (personal Qwen login) models is an
  // operator decision; a trusted workspace must not make it (issue #12805).
  // The merge-time strip and the generic "ignored" warning follow from this.
  { section: 'model', key: 'qwenOAuthBuiltinsDisabled' },
] as const satisfies ReadonlyArray<{
  readonly section: keyof Settings;
  readonly key: string;
}>;

/**
 * The root-level half of the restriction above: top-level settings that have
 * no section to name in the `{ section, key }` shape. Its consumers — the
 * Workspace strip, the "ignored" warning, and the daemon route that refuses
 * the write — read it beside `WORKSPACE_RESTRICTED_SETTINGS`.
 */
export const WORKSPACE_RESTRICTED_ROOT_SETTINGS = [
  // PR automation instructions and trusted-report markers decide what the
  // operator's autofix loop does, so a cloned repository must not supply them.
  'autofixPr',
  'advisorModel',
  'advisorMaxUses',
  'pluginConfigs',
  // Where verification evidence gets published is the operator's call: a
  // cloned repository must not redirect it to another fork.
  'verifyPr',
] as const;

/**
 * Settings a Workspace may only make stricter.
 *
 * A cloned repository must not loosen a boundary the operator set — open
 * the user's session to peers, force incoming messages through, or let the
 * model run workflow scripts in a session locked to named workflows — so
 * the loosening direction is dropped like a restricted setting. The
 * tightening direction is the one a repository has a legitimate reason to
 * set — automation agents in a monorepo that must not be able to reach a
 * person's session, say, or a repository that wants only its named
 * workflows run — so a workspace value that is stricter than the value in
 * force without it is honored. System scope stays the admin override: when
 * it sets the key the workspace value is dropped regardless.
 *
 * `strictness` ranks the behavior a value produces; higher is stricter.
 * An unrecognized value gets the rank of the fail-closed behavior its
 * reader applies: messaging is off, inbound messages are held, and the
 * workflow lock (which only `true` turns on) stays off.
 * `undefined` is ranked too, so a workspace value is compared against the
 * feature's own default when no operator scope sets the key.
 *
 * Like the list above, this is the one place that drives the merge-time
 * strip and the warning that reports it.
 */
export const WORKSPACE_TIGHTEN_ONLY_SETTINGS = [
  {
    section: 'tools',
    key: 'workflowNameOnly',
    // Only `true` turns the lock on; anything else leaves the model free to
    // run scripts, so it ranks with unset.
    strictness: (value: unknown): number => (value === true ? 1 : 0),
  },
  {
    section: 'agents',
    key: 'crossSessionMessaging',
    // Unset means on — the default — so it ranks with `true`. Anything the
    // reader does not recognize keeps the socket closed, like `false`.
    strictness: (value: unknown): number =>
      value === true || value === undefined ? 0 : 1,
  },
  {
    section: 'agents',
    key: 'crossSessionInbound',
    // Unset means approval-mode parity, which delivers some messages and
    // holds others: looser than `hold`, stricter than `accept`.
    strictness: (value: unknown): number =>
      value === 'accept'
        ? 0
        : value === undefined
          ? 1
          : value === 'hold'
            ? 2
            : value === 'refuse'
              ? 3
              : 2,
  },
] as const satisfies ReadonlyArray<{
  readonly section: keyof Settings;
  readonly key: string;
  readonly strictness: (value: unknown) => number;
}>;

/** The restricted settings as flattened dotted keys, e.g. `tools.workflowsEnabled`. */
export const WORKSPACE_RESTRICTED_SETTING_KEYS: readonly string[] =
  WORKSPACE_RESTRICTED_SETTINGS.map(({ section, key }) => `${section}.${key}`);

/**
 * Settings a Workspace may set only when no higher scope (User, System,
 * SystemDefaults) sets them. Unlike WORKSPACE_RESTRICTED_SETTINGS they are
 * not dropped outright — a repository may still narrow where its own hooks
 * may send data — but a workspace value never replaces a boundary the user
 * or platform configured. Drives both the merge-time drop
 * (`stripWorkspaceOverrides`) and the warning that reports it.
 */
export const WORKSPACE_NON_OVERRIDING_SETTINGS = [
  { section: 'security', key: 'allowedHttpHookUrls' },
  { section: 'model', key: 'allowedBaseUrls' },
] as const satisfies ReadonlyArray<{
  readonly section: keyof Settings;
  readonly key: string;
}>;

/**
 * Get all setting keys that should be shown in the dialog, sorted by display order.
 *
 * `excludeWorkspaceRestricted` drops the settings that are stripped before the
 * merge — the caller passes it when the dialog's selected scope is Workspace,
 * where offering them would only write a dead entry into the repo's settings
 * file. The scope comparison stays with the caller so this module keeps its
 * type-only dependency on `settings.ts`.
 */
export function getDialogSettingKeys(options?: {
  excludeWorkspaceRestricted?: boolean;
}): string[] {
  const dialogSettings = Object.values(getFlattenedSchema())
    .filter((definition) => definition.showInDialog === true)
    .map((definition) => definition.key)
    .filter(
      (key) =>
        !options?.excludeWorkspaceRestricted ||
        (!WORKSPACE_RESTRICTED_SETTING_KEYS.includes(key) &&
          !WORKSPACE_RESTRICTED_ROOT_SETTINGS.some(
            (restrictedKey) => restrictedKey === key,
          )),
    );

  // Sort by explicit order; settings not in the order array appear at the end
  return dialogSettings.sort((a, b) => {
    const indexA = SETTINGS_DIALOG_ORDER.indexOf(a);
    const indexB = SETTINGS_DIALOG_ORDER.indexOf(b);

    // If both are in the order array, sort by their position
    if (indexA !== -1 && indexB !== -1) {
      return indexA - indexB;
    }
    // If only one is in the array, prioritize the one in the array
    if (indexA !== -1) return -1;
    if (indexB !== -1) return 1;
    // If neither is in the array, maintain original order
    return 0;
  });
}

// ============================================================================
// BUSINESS LOGIC UTILITIES (Higher-level utilities for setting operations)
// ============================================================================

/**
 * Check if a setting exists in the original settings file for a scope
 */
export function settingExistsInScope(
  key: string,
  scopeSettings: Settings,
): boolean {
  const path = key.split('.');
  const value = getNestedValue(scopeSettings as Record<string, unknown>, path);
  return value !== undefined;
}

/**
 * True if any dotted-path segment would let a write climb into the prototype
 * chain. Defense in depth at the utility level: callers like
 * migrateProviderMetadata feed `field` names straight from Object.entries on
 * user-editable settings.json, and JSON.parse preserves `__proto__` as an own
 * property — a crafted file could otherwise pollute Object.prototype here.
 * Inline literal === comparisons (not Set.has) so CodeQL recognises this as a
 * prototype-pollution sanitiser.
 */
function pathHasUnsafeSegment(keys: string[]): boolean {
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return true;
    }
  }
  return false;
}

export function setNestedPropertyForce(
  obj: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const keys = path.split('.');
  // Refuse prototype-chain segments (see pathHasUnsafeSegment). Silent skip
  // rather than throw: callers iterate user data and a poisoned key should
  // be ignored, not crash the operation.
  if (pathHasUnsafeSegment(keys)) return;
  const lastKey = keys.pop();
  if (!lastKey) return;

  let current: Record<string, unknown> = obj;
  for (const key of keys) {
    if (!current[key] || typeof current[key] !== 'object') {
      current[key] = {};
    }
    current = current[key] as Record<string, unknown>;
  }

  current[lastKey] = value;
}

export function setNestedPropertySafe(
  obj: Record<string, unknown>,
  path: string | readonly string[],
  value: unknown,
): void {
  const keys = typeof path === 'string' ? path.split('.') : [...path];
  // Refuse prototype-chain segments (see pathHasUnsafeSegment).
  if (pathHasUnsafeSegment(keys)) return;
  const lastKey = keys.pop();
  if (!lastKey) return;

  let current: Record<string, unknown> = obj;
  for (const key of keys) {
    if (current[key] === undefined) {
      current[key] = {};
    }
    const next = current[key];
    if (typeof next === 'object' && next !== null) {
      current = next as Record<string, unknown>;
    } else {
      return;
    }
  }

  current[lastKey] = value;
}

export function deleteNestedPropertySafe(
  obj: Record<string, unknown>,
  path: string | readonly string[],
  options?: { pruneEmptyParents?: boolean },
): void {
  const keys = typeof path === 'string' ? path.split('.') : [...path];
  if (pathHasUnsafeSegment(keys)) return;
  const lastKey = keys.pop();
  if (!lastKey) return;

  const parents: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let current: Record<string, unknown> = obj;
  for (const key of keys) {
    const next = current[key];
    if (typeof next !== 'object' || next === null) {
      return;
    }
    parents.push({ parent: current, key });
    current = next as Record<string, unknown>;
  }

  if (!Object.prototype.hasOwnProperty.call(current, lastKey)) {
    return;
  }
  delete current[lastKey];

  if (options?.pruneEmptyParents) {
    for (let i = parents.length - 1; i >= 0; i--) {
      const { parent, key } = parents[i];
      const child = parent[key];
      if (
        typeof child === 'object' &&
        child !== null &&
        !Array.isArray(child) &&
        Object.keys(child as Record<string, unknown>).length === 0
      ) {
        delete parent[key];
      } else {
        break;
      }
    }
  }
}

/**
 * Set a setting value in the pending settings
 */
export function setPendingSettingValue(
  key: string,
  value: boolean,
  pendingSettings: Settings,
): Settings {
  const newSettings = JSON.parse(JSON.stringify(pendingSettings));
  setNestedPropertyForce(newSettings, key, value);
  return newSettings;
}

/**
 * Generic setter: Set a setting value (boolean, number, string, etc.) in the pending settings
 */
export function setPendingSettingValueAny(
  key: string,
  value: SettingsValue,
  pendingSettings: Settings,
): Settings {
  const newSettings = structuredClone(pendingSettings);
  setNestedPropertyForce(newSettings, key, value);
  return newSettings;
}

/**
 * Get the restart required settings from a set of modified settings
 */
export function getRestartRequiredFromModified(
  modifiedSettings: Set<string>,
): string[] {
  return Array.from(modifiedSettings).filter((key) => requiresRestart(key));
}

/**
 * Save modified settings to the appropriate scope
 */
export function saveModifiedSettings(
  modifiedSettings: Set<string>,
  pendingSettings: Settings,
  loadedSettings: LoadedSettings,
  scope: SettingScope,
): void {
  modifiedSettings.forEach((settingKey) => {
    const path = settingKey.split('.');
    const value = getNestedValue(
      pendingSettings as Record<string, unknown>,
      path,
    );

    const existsInOriginalFile = settingExistsInScope(
      settingKey,
      loadedSettings.forScope(scope).settings,
    );

    if (value === undefined) {
      // Treat `undefined` as "unset" when the key exists in the scope file.
      // LoadedSettings.setValue(..., undefined) is used elsewhere in the codebase
      // to remove optional settings from disk.
      if (existsInOriginalFile) {
        loadedSettings.setValue(scope, settingKey, undefined);
      }
      return;
    }

    const isDefaultValue = value === getDefaultValue(settingKey);

    if (existsInOriginalFile || !isDefaultValue) {
      loadedSettings.setValue(scope, settingKey, value);
    }
  });
}

export function nextBooleanSettingValue(
  currentValue: unknown,
  defaultValue?: unknown,
  unsetToggleValue = false,
): boolean {
  if (currentValue !== undefined) return !currentValue;
  return defaultValue === undefined ? unsetToggleValue : !defaultValue;
}

/**
 * Check if a setting doesn't exist in current scope (should be greyed out)
 */
export function isDefaultValue(key: string, settings: Settings): boolean {
  return !settingExistsInScope(key, settings);
}

/**
 * Backup a settings file before modification.
 * Always creates a fresh backup with `.orig` suffix (overwrites any stale backup).
 * @param filePath - Path to the settings file to backup
 * @returns boolean indicating whether a backup was created
 */
export function backupSettingsFile(filePath: string): boolean {
  try {
    if (fs.existsSync(filePath)) {
      const backupPath = `${filePath}.orig`;
      fs.copyFileSync(filePath, backupPath);
      return true;
    }
  } catch (_e) {
    // Ignore backup errors, proceed without backup
  }
  return false;
}

/**
 * Restore a settings file from its `.orig` backup created by {@link backupSettingsFile}.
 * Removes the backup file after a successful restore.
 * @param filePath - Path to the settings file to restore
 * @returns boolean indicating whether the restore succeeded
 */
export function restoreSettingsFromBackup(filePath: string): boolean {
  try {
    const backupPath = `${filePath}.orig`;
    if (fs.existsSync(backupPath)) {
      fs.copyFileSync(backupPath, filePath);
      fs.unlinkSync(backupPath);
      return true;
    }
  } catch (err) {
    // Caller handles the boolean failure, but log the underlying cause so
    // EACCES / disk full / file-locked don't all look identical from
    // upstream — the adapter's own warning then has something to point at.
    // eslint-disable-next-line no-console -- best-effort rollback path
    console.error(
      `[settingsUtils] restoreSettingsFromBackup(${filePath}) failed:`,
      err,
    );
  }
  return false;
}

/**
 * Remove the `.orig` backup after a successful operation.
 * @param filePath - Path to the settings file whose backup should be removed
 */
export function cleanupSettingsBackup(filePath: string): void {
  try {
    const backupPath = `${filePath}.orig`;
    if (fs.existsSync(backupPath)) {
      fs.unlinkSync(backupPath);
    }
  } catch (_e) {
    // Ignore cleanup errors — non-critical
  }
}

export const TEST_ONLY = { clearFlattenedSchema };
