/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { homedir } from 'node:os';
import process from 'node:process';
import { isValidAdvisorMaxUses } from '@qwen-code/qwen-code-core/config/config-constants.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  FatalConfigError,
  getErrorMessage,
} from '@qwen-code/qwen-code-core/utils/errors.js';
import { stripRuntimeSnapshotPrefix } from '@qwen-code/qwen-code-core/utils/runtimeModelPrefix.js';
import type {
  MCPServerConfig,
  McpServerScope,
} from '@qwen-code/qwen-code-core';
import stripJsonComments from 'strip-json-comments';
import {
  parseExecutionSandboxSettings,
  readBareModeOperatorSettings,
  readOperatorSandboxSettings,
  selectOperatorCatalogRefresh,
  selectOperatorExecutionSandbox,
  selectOperatorModelControls,
  stripUtf8Bom,
} from './execution-sandbox-settings.js';
import { isWorkspaceTrusted } from './trustedFolders.js';
import { hasOwnModelProviders } from './modelProvidersScope.js';
import {
  type Settings,
  type MemoryImportFormat,
  type SettingsSchema,
  type SettingDefinition,
  getSettingsSchema,
} from './settingsSchema.js';
import { applyVerifyPrCoordinateEnv } from './verify-pr-coordinates.js';
import { SERVE_GITHUB_PR_TASKS_SETTINGS } from './serve-settings.js';
import { resolveEnvVarsInObjectWithHooks } from '@qwen-code/qwen-code-core/envVarResolver';
import { setMcpEnvSourceFilter } from '@qwen-code/qwen-code-core/tools/mcp-env-resolver.js';
import {
  deleteNestedPropertySafe,
  getNestedProperty,
  setNestedPropertySafe,
  validateSettingValue,
  WORKSPACE_NON_OVERRIDING_SETTINGS,
  WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  WORKSPACE_RESTRICTED_SETTINGS,
  WORKSPACE_TIGHTEN_ONLY_SETTINGS,
} from './settingsUtils.js';
import { customDeepMerge, type MergeStrategy } from '../utils/deepMerge.js';
import { updateSettingsFilePreservingFormat } from '../utils/jsonc-editor.js';
import { runMigrations, needsMigration } from './migration/index.js';
import {
  V1_TO_V2_MIGRATION_MAP,
  V2_CONTAINER_KEYS,
} from './migration/versions/v1-to-v2-shared.js';
import {
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  SETTINGS_DIRECTORY_NAME,
  getHomeEnvFallbackVars,
  isWorkspaceSourcedEnvKey,
  loadEnvironment,
  preResolveHomeEnvOverrides,
  recordWorkspaceSettingsEnv,
} from './environment.js';
import {
  DEFAULT_DARK_THEME_NAME,
  DEFAULT_LIGHT_THEME_NAME,
} from './default-theme-names.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
  spawnedEnvironmentView,
} from './storage-paths-lite.js';
import { readConfigFile } from './read-config-file.js';

export {
  DEFAULT_EXCLUDED_ENV_VARS,
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  getHomeEnvFallbackVars,
  loadEnvironment,
  preResolveHomeEnvOverrides,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
  resetHomeEnvBootstrapForTesting,
  setUpCloudShellEnvironment,
  SETTINGS_DIRECTORY_NAME,
} from './environment.js';
export { getSystemDefaultsPath, getSystemSettingsPath };
export type { EnvReloadResult } from './environment.js';

const debugLogger = createDebugLogger('SETTINGS');

function getMergeStrategyForPath(path: string[]): MergeStrategy | undefined {
  let current: SettingDefinition | undefined = undefined;
  let currentSchema: SettingsSchema | undefined = getSettingsSchema();

  for (const key of path) {
    if (!currentSchema || !currentSchema[key]) {
      return undefined;
    }
    current = currentSchema[key];
    currentSchema = current.properties;
  }

  return current?.mergeStrategy;
}

export type { Settings, MemoryImportFormat };

// Lazy getters: must NOT be top-level consts. `QWEN_HOME` may be resolved
// from `~/.env` or `~/.qwen/.env` by `preResolveHomeEnvOverrides()` in
// `loadSettings()`, which runs after this module is imported. A const
// captured here would freeze the pre-bootstrap value and split state across
// callers.
export function getUserSettingsPath(): string {
  return Storage.getGlobalSettingsPath();
}
export function getUserSettingsDir(): string {
  return path.dirname(getUserSettingsPath());
}

// Settings version to track migration state
export const SETTINGS_VERSION = 4;
export const SETTINGS_VERSION_KEY = '$version';

/**
 * Migrate legacy tool permission settings (tools.core / tools.allowed / tools.exclude)
 * to the new permissions.allow / permissions.ask / permissions.deny format.
 *
 * Conversion rules:
 *   tools.allowed  → permissions.allow (bypass confirmation)
 *   tools.exclude  → permissions.deny  (block tools)
 *   tools.core     → permissions.allow (only listed tools enabled)
 *                    + permissions.deny with a wildcard deny-all if needed
 *
 * DELIBERATELY UNWIRED — nothing calls this, and settings.md documents the
 * legacy keys as "not automatically migrated; still honoured at startup".
 * Do not wire it up as written: the `tools.core` → `permissions.allow` arm
 * below encodes exactly the conflation #10075 was reported for and #10098
 * removed. `permissions.allow` is pure auto-approval and cannot restrict
 * registration, so that arm would delete a user's `tools.core` allowlist
 * and silently replace it with a no-op. A real migration maps `tools.core`
 * to `tools.eager` (defer unlisted tools) or `permissions.deny` (remove
 * them) — see the migration table in
 * docs/users/configuration/settings.md.
 *
 * Returns the updated settings object, or null if no migration is needed.
 */
export function migrateLegacyPermissions(
  settings: Record<string, unknown>,
): Record<string, unknown> | null {
  const tools = settings['tools'] as Record<string, unknown> | undefined;
  if (!tools) return null;

  const hasLegacy =
    Array.isArray(tools['core']) ||
    Array.isArray(tools['allowed']) ||
    Array.isArray(tools['exclude']);

  if (!hasLegacy) return null;

  const result = structuredClone(settings) as Record<string, unknown>;
  const resultTools = result['tools'] as Record<string, unknown>;
  const permissions = (result['permissions'] as Record<string, unknown>) ?? {};
  result['permissions'] = permissions;

  const mergeInto = (key: string, items: string[]) => {
    const existing = Array.isArray(permissions[key])
      ? (permissions[key] as string[])
      : [];
    const merged = Array.from(new Set([...existing, ...items]));
    permissions[key] = merged;
  };

  // tools.allowed → permissions.allow
  if (Array.isArray(resultTools['allowed'])) {
    mergeInto('allow', resultTools['allowed'] as string[]);
    delete resultTools['allowed'];
  }

  // tools.exclude → permissions.deny
  if (Array.isArray(resultTools['exclude'])) {
    mergeInto('deny', resultTools['exclude'] as string[]);
    delete resultTools['exclude'];
  }

  // tools.core → permissions.allow (explicit enables)
  // IMPORTANT: tools.core has whitelist semantics: "only these tools can run".
  // To preserve this, we also add deny rules for all tools NOT in the list.
  // A wildcard deny-all followed by specific allows achieves this because
  // allow rules take precedence over the catch-all deny in the evaluation order:
  //   deny = [everything not listed], allow = [listed tools]
  // However, since our priority is deny > allow, we cannot use a blanket deny.
  // Instead we just migrate to allow (auto-approve) and let the coreTools
  // semantics continue to work through the Config.getCoreTools() path until
  // the old API is fully removed.
  if (Array.isArray(resultTools['core'])) {
    mergeInto('allow', resultTools['core'] as string[]);
    delete resultTools['core'];
  }

  return result;
}

export type { DnsResolutionOrder } from './settingsSchema.js';

export enum SettingScope {
  User = 'User',
  Workspace = 'Workspace',
  System = 'System',
  SystemDefaults = 'SystemDefaults',
}

function mergeTrustCheckSettings(
  systemDefaults: Settings,
  user: Settings,
  system: Settings,
): Settings {
  return customDeepMerge(
    getMergeStrategyForPath,
    {},
    systemDefaults,
    user,
    system,
  ) as Settings;
}

export function getOperatorTrustSettings(
  settings: Pick<LoadedSettings, 'forScope'>,
): Settings {
  return mergeTrustCheckSettings(
    settings.forScope(SettingScope.SystemDefaults).settings,
    settings.forScope(SettingScope.User).settings,
    settings.forScope(SettingScope.System).settings,
  );
}

export interface CheckpointingSettings {
  enabled?: boolean;
}

export interface AccessibilitySettings {
  enableLoadingPhrases?: boolean;
  screenReader?: boolean;
}

export interface SettingsError {
  message: string;
  path: string;
}

export interface SettingsFile {
  settings: Settings;
  originalSettings: Settings;
  path: string;
  rawJson?: string;
}

const REMOVED_MODEL_SETTINGS = ['loopProtection', 'skipLoopDetection'];
const REMOVED_EXPERIMENTAL_SETTINGS = {
  unifiedAgentLoop: 'the agent loop can no longer be switched',
  eventBusAgentLoop: 'the agent loop can no longer be switched',
  todoStopGuard: 'the Todo Stop Guard no longer exists',
};

function getSettingsFileKeyWarnings(
  settings: Record<string, unknown>,
  settingsFilePath: string,
): string[] {
  const version = settings[SETTINGS_VERSION_KEY];
  if (typeof version !== 'number' || version < SETTINGS_VERSION) {
    return [];
  }

  const warnings: string[] = [];
  const ignoredLegacyKeys = new Set<string>();

  // Ignored legacy keys (V1 top-level keys that moved to a nested V2 path).
  for (const [oldKey, newPath] of Object.entries(V1_TO_V2_MIGRATION_MAP)) {
    if (oldKey === newPath) {
      continue;
    }
    if (!(oldKey in settings)) {
      continue;
    }

    const oldValue = settings[oldKey];

    // If this key is a V2 container (like 'model') and it's already an object,
    // it's likely already in V2 format. Don't warn.
    if (
      V2_CONTAINER_KEYS.has(oldKey) &&
      typeof oldValue === 'object' &&
      oldValue !== null &&
      !Array.isArray(oldValue)
    ) {
      continue;
    }

    ignoredLegacyKeys.add(oldKey);
    warnings.push(
      REMOVED_MODEL_SETTINGS.some((key) => newPath === `model.${key}`)
        ? `Warning: Legacy setting '${oldKey}' was removed (loop detection no longer exists) and will be ignored in ${settingsFilePath}.`
        : `Warning: Legacy setting '${oldKey}' will be ignored in ${settingsFilePath}. Please use '${newPath}' instead.`,
    );
  }

  const model = settings['model'];
  for (const key of REMOVED_MODEL_SETTINGS) {
    if (isPlainObject(model) && model[key] !== undefined) {
      warnings.push(
        `Warning: Setting 'model.${key}' was removed (loop detection no longer exists) and will be ignored in ${settingsFilePath}.`,
      );
    }
  }

  const experimental = settings['experimental'];
  for (const [key, reason] of Object.entries(REMOVED_EXPERIMENTAL_SETTINGS)) {
    if (isPlainObject(experimental) && experimental[key] !== undefined) {
      warnings.push(
        `Warning: Setting 'experimental.${key}' was removed (${reason}) and will be ignored in ${settingsFilePath}.`,
      );
    }
  }

  // Unknown top-level keys — log silently to debug output.
  const schemaKeys = new Set(Object.keys(getSettingsSchema()));
  for (const key of Object.keys(settings)) {
    if (key === SETTINGS_VERSION_KEY) {
      continue;
    }
    if (ignoredLegacyKeys.has(key)) {
      continue;
    }
    if (schemaKeys.has(key)) {
      continue;
    }

    debugLogger.warn(
      `Unknown setting '${key}' will be ignored in ${settingsFilePath}.`,
    );
  }

  const autofixPr = settings['autofixPr'];
  if (isPlainObject(autofixPr)) {
    const allowed = new Set(
      Object.keys(getSettingsSchema().autofixPr?.properties ?? {}),
    );
    for (const key of Object.keys(autofixPr)) {
      if (!allowed.has(key)) {
        const warning = `Warning: Unknown setting 'autofixPr.${key}' will be ignored in ${settingsFilePath}.`;
        debugLogger.warn(warning);
        warnings.push(warning);
      }
    }
  }

  return warnings;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasAnyProviderEntries(modelProviders: unknown): boolean {
  if (!isPlainObject(modelProviders)) {
    return false;
  }

  return Object.values(modelProviders).some(
    (providerModels) =>
      Array.isArray(providerModels) && providerModels.length > 0,
  );
}

function getModelProvidersOverrideWarnings(
  loadedSettings: LoadedSettings,
): string[] {
  // Untrusted workspaces are ignored in merge, so they cannot shadow user modelProviders.
  if (!loadedSettings.isTrusted) {
    return [];
  }

  const userOriginal = loadedSettings.user
    .originalSettings as unknown as Record<string, unknown>;
  const workspaceOriginal = loadedSettings.workspace
    .originalSettings as unknown as Record<string, unknown>;

  if (
    !hasOwnModelProviders(userOriginal) ||
    !hasOwnModelProviders(workspaceOriginal)
  ) {
    return [];
  }

  const userModelProviders = userOriginal['modelProviders'];
  const workspaceModelProviders = workspaceOriginal['modelProviders'];
  const workspaceIsEmptyModelProviders =
    isPlainObject(workspaceModelProviders) &&
    Object.keys(workspaceModelProviders).length === 0;

  if (
    !workspaceIsEmptyModelProviders ||
    !hasAnyProviderEntries(userModelProviders)
  ) {
    return [];
  }

  return [
    `Warning: '${loadedSettings.workspace.path}' defines an empty 'modelProviders' object. ` +
      `This has no effect with current merge behavior, but may indicate a configuration error. ` +
      `If REPLACE semantics are introduced for 'modelProviders' in the future, this would override user-level model providers in '${loadedSettings.user.path}'.`,
  ];
}

/**
 * Collects migration and configuration warnings.
 *
 * For `$version: 2` settings files, we do not apply implicit migrations.
 * Instead, we surface actionable, de-duplicated warnings in the terminal UI.
 */
export function getSettingsWarnings(loadedSettings: LoadedSettings): string[] {
  const warningSet = new Set(loadedSettings.githubPrTaskSettingsWarnings);

  // Add migration warnings first
  for (const warning of loadedSettings.migrationWarnings) {
    warningSet.add(`Warning: ${warning}`);
  }

  // Scope objects are always present on a production LoadedSettings; the
  // optional chaining keeps this helper total for partial loaded-settings
  // shapes (e.g. tests that stub loadSettings with a minimal object).
  const systemSettings = loadedSettings.system?.settings ?? ({} as Settings);
  const systemDefaultsSettings =
    loadedSettings.systemDefaults?.settings ?? ({} as Settings);
  const userSettings = loadedSettings.user?.settings ?? ({} as Settings);

  for (const scope of [SettingScope.User, SettingScope.Workspace]) {
    const settingsFile = loadedSettings.forScope(scope);
    if (settingsFile.rawJson === undefined) {
      continue;
      // File not present / not loaded.
    }
    const settingsObject = settingsFile.originalSettings as unknown as Record<
      string,
      unknown
    >;

    for (const warning of getSettingsFileKeyWarnings(
      settingsObject,
      settingsFile.path,
    )) {
      warningSet.add(warning);
    }
  }

  for (const warning of getModelProvidersOverrideWarnings(loadedSettings)) {
    warningSet.add(warning);
  }

  // Settings restricted to trusted scopes are stripped from Workspace during
  // the merge; warn so the user knows their workspace setting has no effect.
  // Driven by WORKSPACE_RESTRICTED_SETTINGS so the warning cannot drift from
  // the strip that produces it.
  const workspaceFile = loadedSettings.forScope(SettingScope.Workspace);
  if (workspaceFile.rawJson !== undefined) {
    for (const key of WORKSPACE_RESTRICTED_ROOT_SETTINGS) {
      if (workspaceFile.originalSettings[key] === undefined) continue;
      warningSet.add(
        `Warning: ${key} in workspace settings (${workspaceFile.path}) is ignored. This setting is only honored from User, System, or SystemDefaults scope settings.`,
      );
    }
    for (const { section, key } of WORKSPACE_RESTRICTED_SETTINGS) {
      const sectionValue = workspaceFile.originalSettings[section] as
        | Record<string, unknown>
        | undefined;
      if (sectionValue?.[key] === undefined) continue;
      warningSet.add(
        `Warning: ${section}.${key} in workspace settings (${workspaceFile.path}) is ignored. This setting is only honored from User, System, or SystemDefaults scope settings.`,
      );
    }
    for (const ref of WORKSPACE_NON_OVERRIDING_SETTINGS) {
      if (!isSettingDefined(workspaceFile.originalSettings, ref)) continue;
      const definingScope = [
        SettingScope.System,
        SettingScope.User,
        SettingScope.SystemDefaults,
      ].find((scope) =>
        isSettingDefined(loadedSettings.forScope(scope).originalSettings, ref),
      );
      if (definingScope === undefined) continue;
      warningSet.add(
        `Warning: ${ref.section}.${ref.key} in workspace settings (${workspaceFile.path}) is ignored because ${definingScope} scope settings also set it. A workspace value is honored only when no User, System, or SystemDefaults scope sets this setting.`,
      );
    }
    // Tighten-only keys: the same verdict the merge applied, so the
    // warning and the strip cannot disagree about a value. A value that
    // merely repeats what is already in force is dropped without a
    // warning — it lost nothing.
    for (const entry of WORKSPACE_TIGHTEN_ONLY_SETTINGS) {
      const verdict = tightenOnlyVerdict(entry, workspaceFile.settings, {
        system: systemSettings,
        systemDefaults: systemDefaultsSettings,
        user: userSettings,
      });
      if (verdict === undefined || verdict.kept) continue;
      const key = `${entry.section}.${entry.key}`;
      if (verdict.reason === 'system-sets') {
        warningSet.add(
          `Warning: ${key} in workspace settings (${workspaceFile.path}) is ignored because System scope settings also set it.`,
        );
      } else if (verdict.reason === 'looser') {
        warningSet.add(
          `Warning: ${key} in workspace settings (${workspaceFile.path}) is ignored because it would loosen the ${verdict.against} value. A workspace may only make this setting stricter.`,
        );
      }
    }
  }
  // model.qwenOAuthBuiltinsDisabled disables the built-in Qwen OAuth
  // (personal Qwen login) models. It is an operator decision: workspace-
  // scope attempts are stripped from the merge (with the generic
  // WORKSPACE_RESTRICTED_SETTINGS warning above), so the disable must never
  // be silent — name the operator scope that set it (issue #12805).
  if (loadedSettings.merged.model?.qwenOAuthBuiltinsDisabled === true) {
    const pinningScope = [
      { name: 'System', settings: systemSettings },
      { name: 'User', settings: userSettings },
      { name: 'SystemDefaults', settings: systemDefaultsSettings },
    ].find((scope) => scope.settings.model?.qwenOAuthBuiltinsDisabled === true);
    warningSet.add(
      `Warning: model.qwenOAuthBuiltinsDisabled is set in ${pinningScope?.name ?? 'operator'} scope settings, disabling the built-in Qwen OAuth (personal Qwen login) models. Remove it in that scope to re-enable personal Qwen login.`,
    );
  }
  // Core falls back to unlimited for an invalid value instead of refusing to
  // start; say so, since the user asked for a limit.
  const advisorMaxUses: unknown = loadedSettings.merged.advisorMaxUses;
  if (
    advisorMaxUses !== undefined &&
    advisorMaxUses !== null &&
    !isValidAdvisorMaxUses(advisorMaxUses)
  ) {
    warningSet.add(
      `Warning: advisorMaxUses must be a non-negative integer (0 means unlimited); ignoring ${JSON.stringify(advisorMaxUses)}. Advisor consultations are not limited in this session.`,
    );
  }
  return [...warningSet];
}

/**
 * Stamp every MCP server in a scope's settings with its provenance `scope`
 * BEFORE the merge, so the winning entry of the shallow `mcpServers` merge
 * carries the scope it actually came from. This drives both the approval gate
 * (`'workspace'` is gated) and precedence (`'workspace'`/`'system'` outrank a
 * `.mcp.json` server). User/default scopes are left unstamped (trusted, lower
 * precedence than `.mcp.json`). Returns a shallow copy — never mutates input.
 * See issue #4615.
 */
function tagMcpServerScope(
  settings: Settings,
  scope: McpServerScope,
): Settings {
  const servers = settings.mcpServers;
  if (!servers || Object.keys(servers).length === 0) {
    return settings;
  }
  const tagged: Record<string, MCPServerConfig> = {};
  for (const [name, config] of Object.entries(servers)) {
    tagged[name] = { ...config, scope };
  }
  return { ...settings, mcpServers: tagged };
}

type SettingKeyRef = {
  readonly section: keyof Settings;
  readonly key: string;
};

function isSettingDefined(
  settings: Settings,
  { section, key }: SettingKeyRef,
): boolean {
  const sectionValue = settings[section] as Record<string, unknown> | undefined;
  return sectionValue?.[key] !== undefined;
}

/**
 * Return `settings` without the given keys. Returns a shallow copy, and the
 * input unchanged when it carries none of them.
 */
function stripSettingKeys(
  settings: Settings,
  keys: Iterable<SettingKeyRef>,
): Settings {
  let stripped: Settings | undefined;
  for (const { section, key } of keys) {
    const source = (stripped ?? settings)[section] as
      | Record<string, unknown>
      | undefined;
    if (source?.[key] === undefined) continue;
    const { [key]: _removed, ...rest } = source;
    stripped = { ...(stripped ?? settings), [section]: rest } as Settings;
  }
  return stripped ?? settings;
}

/**
 * Strip the workspace-restricted settings before merging so a repository
 * cannot opt the user into those capabilities.
 */
function stripWorkspaceRestrictedSettings(settings: Settings): Settings {
  let stripped = settings;
  for (const key of WORKSPACE_RESTRICTED_ROOT_SETTINGS) {
    if (stripped[key] === undefined) continue;
    const { [key]: _restricted, ...rest } = stripped;
    stripped = rest as Settings;
  }
  return stripSettingKeys(stripped, WORKSPACE_RESTRICTED_SETTINGS);
}

/**
 * Drop the workspace's WORKSPACE_NON_OVERRIDING_SETTINGS values that a
 * higher scope also defines. A repository may narrow where its own HTTP
 * hooks send data, but it must never replace a whitelist the user or
 * platform configured: an empty whitelist means "allow all", so a replaced
 * list is a widened one.
 */
function stripWorkspaceOverrides(
  workspace: Settings,
  higherScopes: readonly Settings[],
): Settings {
  return stripSettingKeys(
    workspace,
    WORKSPACE_NON_OVERRIDING_SETTINGS.filter((ref) =>
      higherScopes.some((scope) => isSettingDefined(scope, ref)),
    ),
  );
}

/**
 * True when the effective `model.allowedBaseUrls` was set ONLY in workspace
 * scope (a trusted workspace defines it and no operator scope — System,
 * User, or SystemDefaults — does). A workspace list still narrows the
 * configured provider endpoints, but it must not fail closed for the Qwen
 * OAuth dynamic endpoint: disabling personal Qwen login is an operator
 * decision (issue #12805). Callers use this to thread the flag through to
 * ModelRegistry / ModelConfigResolver.
 */
export function isAllowedBaseUrlsWorkspaceOnly(
  loadedSettings: LoadedSettings,
): boolean {
  if (!loadedSettings.isTrusted) {
    return false;
  }
  const ref: SettingKeyRef = { section: 'model', key: 'allowedBaseUrls' };
  if (!isSettingDefined(loadedSettings.workspace.settings, ref)) {
    return false;
  }
  return (
    !isSettingDefined(loadedSettings.system.settings, ref) &&
    !isSettingDefined(loadedSettings.user.settings, ref) &&
    !isSettingDefined(loadedSettings.systemDefaults.settings, ref)
  );
}

/**
 * The managed model policy (issue #12805) as `ModelsConfig` options, read
 * from one LoadedSettings: the allowlist travels with its workspace-only
 * exemption and the operator builtins disable, so a site that builds a
 * registry cannot pass the list without the rest (a site that passed only
 * the list dropped the built-ins a workspace-only list must keep).
 * `allowedModelBaseUrls` is `undefined` when no policy is set — never
 * coerced to `[]`.
 */
export function readModelPolicyOptions(loadedSettings: LoadedSettings): {
  allowedModelBaseUrls: readonly string[] | undefined;
  qwenOAuthBuiltinsDisabled: boolean;
  allowedBaseUrlsWorkspaceOnly: boolean;
} {
  const model = loadedSettings.merged.model;
  return {
    allowedModelBaseUrls: model?.allowedBaseUrls,
    qwenOAuthBuiltinsDisabled: model?.qwenOAuthBuiltinsDisabled === true,
    allowedBaseUrlsWorkspaceOnly:
      isAllowedBaseUrlsWorkspaceOnly(loadedSettings),
  };
}

type TightenOnlyEntry = (typeof WORKSPACE_TIGHTEN_ONLY_SETTINGS)[number];

type TightenOnlyVerdict =
  | { kept: true }
  | { kept: false; reason: 'system-sets' }
  | {
      kept: false;
      reason: 'looser';
      against: 'User' | 'SystemDefaults' | 'default';
    }
  | { kept: false; reason: 'same' };

/**
 * Decide one tighten-only key for a workspace, or `undefined` when the
 * workspace does not set it.
 *
 * System wins outright, as it does for every setting. Otherwise the
 * workspace value is compared against the value that would be in force
 * without it — User's when User sets the key, since User overrides
 * SystemDefaults in the merge, else SystemDefaults', else the feature's
 * default. Strictly stricter is kept; equal is dropped silently; looser is
 * dropped with a warning. Comparing against the stricter of User and
 * SystemDefaults instead would call a workspace value "equal" to a
 * SystemDefaults value that User already loosened, and drop the one
 * tightening that would have taken effect.
 */
function tightenOnlyVerdict(
  entry: TightenOnlyEntry,
  workspace: Settings,
  scopes: { system: Settings; systemDefaults: Settings; user: Settings },
): TightenOnlyVerdict | undefined {
  const read = (settings: Settings): unknown =>
    (settings[entry.section] as Record<string, unknown> | undefined)?.[
      entry.key
    ];
  const candidate = read(workspace);
  if (candidate === undefined) return undefined;
  if (read(scopes.system) !== undefined) {
    return { kept: false, reason: 'system-sets' };
  }
  const userValue = read(scopes.user);
  const systemDefaultsValue = read(scopes.systemDefaults);
  const against: 'User' | 'SystemDefaults' | 'default' =
    userValue !== undefined
      ? 'User'
      : systemDefaultsValue !== undefined
        ? 'SystemDefaults'
        : 'default';
  const baseline = entry.strictness(
    userValue !== undefined ? userValue : systemDefaultsValue,
  );
  const rank = entry.strictness(candidate);
  if (rank > baseline) return { kept: true };
  if (rank === baseline) return { kept: false, reason: 'same' };
  return { kept: false, reason: 'looser', against };
}

/**
 * The merge's verdict for a candidate workspace write of a tighten-only key,
 * or `undefined` when the key is not tighten-only. Shares `tightenOnlyVerdict`
 * with the merge so a write guard and the strip cannot disagree about a value.
 */
export function workspaceTightenOnlyVerdict(
  key: string,
  value: unknown,
  scopes: { system: Settings; systemDefaults: Settings; user: Settings },
): TightenOnlyVerdict | undefined {
  const entry = WORKSPACE_TIGHTEN_ONLY_SETTINGS.find(
    (candidate) => `${candidate.section}.${candidate.key}` === key,
  );
  if (!entry) return undefined;
  return tightenOnlyVerdict(
    entry,
    { [entry.section]: { [entry.key]: value } } as Settings,
    scopes,
  );
}

/**
 * Drop the workspace's tighten-only values that would not make the
 * setting stricter than the operator scopes already have it.
 */
function stripWorkspaceLoosenings(
  workspace: Settings,
  scopes: { system: Settings; systemDefaults: Settings; user: Settings },
): Settings {
  return stripSettingKeys(
    workspace,
    WORKSPACE_TIGHTEN_ONLY_SETTINGS.filter((entry) => {
      const verdict = tightenOnlyVerdict(entry, workspace, scopes);
      return verdict !== undefined && !verdict.kept;
    }),
  );
}

type ToolSettings = NonNullable<Settings['tools']>;

export function resolveToolMode(tools: ToolSettings | undefined) {
  if (tools?.mode !== undefined) return tools.mode;
  if (typeof tools?.codeModeOnly !== 'boolean') return undefined;
  return tools.codeModeOnly ? 'code_mode' : 'direct';
}

function normalizeLegacyToolMode(settings: Settings): Settings {
  const tools: ToolSettings | undefined = settings.tools;
  if (
    tools &&
    typeof tools === 'object' &&
    Object.hasOwn(tools, 'codeModeOnly')
  ) {
    const mode = resolveToolMode(tools);
    if (mode !== undefined) tools.mode = mode;
    delete tools.codeModeOnly;
  }
  return settings;
}

function mergeSettings(
  system: Settings,
  systemDefaults: Settings,
  user: Settings,
  workspace: Settings,
  isTrusted: boolean,
): Settings {
  const safeWorkspace = isTrusted
    ? tagMcpServerScope(
        stripWorkspaceLoosenings(
          stripWorkspaceOverrides(stripWorkspaceRestrictedSettings(workspace), [
            systemDefaults,
            user,
            system,
          ]),
          { system, systemDefaults, user },
        ),
        'workspace',
      )
    : ({} as Settings);

  // Settings are merged with the following precedence (last one wins for
  // single values):
  // 1. System Defaults
  // 2. User Settings
  // 3. Workspace Settings
  // 4. System Settings (as overrides)
  const merged = customDeepMerge(
    getMergeStrategyForPath,
    {}, // Start with an empty object
    systemDefaults,
    user,
    safeWorkspace,
    tagMcpServerScope(system, 'system'),
  ) as Settings;
  const operatorMem0 = [systemDefaults, user, system].reduce<
    NonNullable<Settings['memory']>['mem0'] | null
  >(
    (selected, scope) =>
      scope.memory === null
        ? null
        : scope.memory?.mem0 !== undefined
          ? scope.memory.mem0
          : selected,
    undefined,
  );
  if (operatorMem0 === null) {
    if (merged.memory && typeof merged.memory === 'object') {
      delete merged.memory.mem0;
    }
  } else if (operatorMem0 !== undefined) {
    const memory = merged.memory;
    const operatorMemory = customDeepMerge(
      getMergeStrategyForPath,
      ...[systemDefaults, user, system]
        .filter((scope) => scope.memory !== undefined)
        .map((scope) => ({ memory: scope.memory })),
    )['memory'] as Settings['memory'];
    merged.memory = {
      ...(operatorMemory && typeof operatorMemory === 'object'
        ? operatorMemory
        : {}),
      ...(memory && typeof memory === 'object' && !Array.isArray(memory)
        ? memory
        : {}),
      mem0: operatorMem0,
    };
    const operatorExternalContext =
      tagMcpServerScope(system, 'system').mcpServers?.['external-context'] ??
      user.mcpServers?.['external-context'] ??
      systemDefaults.mcpServers?.['external-context'];
    if (operatorExternalContext) {
      merged.mcpServers = {
        ...merged.mcpServers,
        'external-context': operatorExternalContext,
      };
    }
  }
  const executionSandbox = selectOperatorExecutionSandbox(
    systemDefaults,
    user,
    system,
  );
  const legacySandbox = [systemDefaults, user, system].reduce<
    NonNullable<Settings['tools']>['sandbox']
  >((current, scope) => scope.tools?.sandbox ?? current, undefined);
  // Restore the complete operator object even if a project replaced `tools`
  // with null, a scalar, or an array during the ordinary settings merge.
  if (executionSandbox) {
    const tools = merged.tools;
    merged.tools = {
      ...(tools && typeof tools === 'object' && !Array.isArray(tools)
        ? tools
        : {}),
      executionSandbox,
    };
    if (legacySandbox === undefined) {
      delete merged.tools.sandbox;
    } else {
      merged.tools.sandbox = legacySandbox;
    }
  } else if (merged.tools && typeof merged.tools === 'object') {
    delete merged.tools.executionSandbox;
  }
  const operatorCatalogRefresh = selectOperatorCatalogRefresh(
    systemDefaults,
    user,
    system,
  );
  // Same shape as the executionSandbox restore: a project that replaces the
  // whole `model` section cannot reset the operator's refresh opt-out.
  if (operatorCatalogRefresh !== undefined) {
    const model = merged.model;
    merged.model = {
      ...(model && typeof model === 'object' && !Array.isArray(model)
        ? model
        : {}),
      catalogRefresh: operatorCatalogRefresh,
    } as Settings['model'];
  }
  // Same class of restore for the managed model policy (issue #12805): a
  // trusted project that replaces the whole `model` section with null, an
  // array, or a scalar has no key for the workspace strips to delete, so
  // without this the operator's allowlist and builtins disable would be
  // silently discarded — a workspace would be able to widen exactly what the
  // policy forbids.
  const operatorModelControls = selectOperatorModelControls(
    systemDefaults,
    user,
    system,
  );
  if (
    operatorModelControls.allowedBaseUrls !== undefined ||
    operatorModelControls.qwenOAuthBuiltinsDisabled !== undefined
  ) {
    const model = merged.model;
    merged.model = {
      ...(model && typeof model === 'object' && !Array.isArray(model)
        ? model
        : {}),
      ...operatorModelControls,
    } as Settings['model'];
  }
  return merged;
}

export class LoadedSettings {
  constructor(
    system: SettingsFile,
    systemDefaults: SettingsFile,
    user: SettingsFile,
    workspace: SettingsFile,
    isTrusted: boolean,
    migratedInMemoryScopes: Set<SettingScope>,
    migrationWarnings: string[] = [],
    corruptedPath: string | undefined = undefined,
    wasRecovered: boolean = false,
    workspaceSettingsActive: boolean = true,
    precomputedMerged?: Settings,
  ) {
    this.system = system;
    this.systemDefaults = systemDefaults;
    this.user = user;
    this.workspace = workspace;
    this.isTrusted = isTrusted;
    this.migratedInMemoryScopes = migratedInMemoryScopes;
    this.migrationWarnings = migrationWarnings;
    this.corruptedPath = corruptedPath;
    this.wasRecovered = wasRecovered;
    this.workspaceSettingsActive = workspaceSettingsActive;
    this._merged = precomputedMerged ?? this.computeMergedSettings();
  }

  readonly system: SettingsFile;
  readonly systemDefaults: SettingsFile;
  readonly user: SettingsFile;
  readonly workspace: SettingsFile;
  readonly isTrusted: boolean;
  readonly migratedInMemoryScopes: Set<SettingScope>;
  readonly migrationWarnings: string[];
  readonly corruptedPath: string | undefined;
  readonly wasRecovered: boolean;
  readonly workspaceSettingsActive: boolean;
  corruptionDialogDismissed: boolean = false;

  private _merged: Settings;

  get merged(): Settings {
    return this._merged;
  }

  get githubPrTaskSettingsWarnings(): string[] {
    const warnings: string[] = [];
    for (const file of [this.system, this.systemDefaults, this.user]) {
      const repositories =
        file.settings.serve?.eventInbox?.githubPrTasks?.repositories;
      if (repositories === undefined) continue;
      const error = validateSettingValue(
        SERVE_GITHUB_PR_TASKS_SETTINGS.properties.repositories,
        repositories,
      );
      if (error) {
        warnings.push(
          `Warning: Invalid 'serve.eventInbox.githubPrTasks.repositories' in ${file.path}. ${error}.`,
        );
      }
    }
    return warnings;
  }

  private computeMergedSettings(): Settings {
    return mergeSettings(
      this.system.settings,
      this.systemDefaults.settings,
      this.user.settings,
      this.workspace.settings,
      this.isTrusted,
    );
  }

  forScope(scope: SettingScope): SettingsFile {
    switch (scope) {
      case SettingScope.User:
        return this.user;
      case SettingScope.Workspace:
        return this.workspace;
      case SettingScope.System:
        return this.system;
      case SettingScope.SystemDefaults:
        return this.systemDefaults;
      default:
        throw new Error(`Invalid scope: ${scope}`);
    }
  }

  setValue(
    scope: SettingScope,
    key: string | readonly string[],
    value: unknown,
    assertCanCommit?: () => void,
    opts: { throwOnWriteFailure?: boolean } = {},
  ): void {
    // Never persist a runtime snapshot ID to model.name (it re-wraps on restart).
    if (key === 'model.name' && typeof value === 'string') {
      value = stripRuntimeSnapshotPrefix(value);
    }
    assertCanCommit?.();
    const settingsFile = this.forScope(scope);
    const replacePath = key === 'mcpServers' ? key.split('.') : [];
    if (opts.throwOnWriteFailure) {
      saveSettings(
        settingsFile,
        createSettingsUpdate(key, value),
        replacePath,
        {
          throwOnWriteFailure: true,
        },
      );
    }
    if (value === undefined) {
      deleteNestedPropertySafe(settingsFile.settings, key, {
        pruneEmptyParents: true,
      });
      deleteNestedPropertySafe(settingsFile.originalSettings, key, {
        pruneEmptyParents: true,
      });
    } else {
      setNestedPropertySafe(settingsFile.settings, key, value);
      setNestedPropertySafe(settingsFile.originalSettings, key, value);
    }
    this._merged = this.computeMergedSettings();
    if (!opts.throwOnWriteFailure) {
      saveSettings(settingsFile, createSettingsUpdate(key, value), replacePath);
    }
  }

  setTopLevelValues(scope: SettingScope, values: Partial<Settings>): void {
    const settingsFile = this.forScope(scope);
    saveSettings(settingsFile, values, [], { throwOnWriteFailure: true });
    for (const [key, value] of Object.entries(values)) {
      setNestedPropertySafe(settingsFile.settings, key, value);
      setNestedPropertySafe(settingsFile.originalSettings, key, value);
    }
    this._merged = this.computeMergedSettings();
  }

  setValues(
    writes: ReadonlyArray<{
      scope: SettingScope;
      key: string;
      value: unknown;
    }>,
    onScopeCommitted?: (scope: SettingScope) => void,
    assertCanCommit?: (scope?: SettingScope) => void,
  ): void {
    const dirtyScopes = new Set<SettingScope>();
    const prunedWrites = new Set<string>();
    const updatesByScope = new Map<SettingScope, Record<string, unknown>>();
    for (const write of writes) {
      const value =
        write.key === 'model.name' && typeof write.value === 'string'
          ? stripRuntimeSnapshotPrefix(write.value)
          : write.value;
      const settingsFile = this.forScope(write.scope);
      const updates = updatesByScope.get(write.scope) ?? {};
      updatesByScope.set(write.scope, updates);
      if (value === undefined) {
        deleteNestedPropertySafe(settingsFile.settings, write.key, {
          pruneEmptyParents: true,
        });
        if (
          getNestedProperty(
            settingsFile.originalSettings as Record<string, unknown>,
            write.key,
          ) !== undefined
        ) {
          // The batched disk update needs the explicit undefined to remove the key.
          setNestedPropertySafe(
            settingsFile.originalSettings,
            write.key,
            undefined,
          );
          setNestedPropertySafe(updates, write.key, undefined);
          prunedWrites.add(`${write.scope}\0${write.key}`);
          dirtyScopes.add(write.scope);
        }
      } else {
        setNestedPropertySafe(settingsFile.settings, write.key, value);
        setNestedPropertySafe(settingsFile.originalSettings, write.key, value);
        setNestedPropertySafe(updates, write.key, value);
        dirtyScopes.add(write.scope);
      }
    }
    this._merged = this.computeMergedSettings();
    const scopeList = Array.from(dirtyScopes);
    if (scopeList.length === 0) {
      assertCanCommit?.();
      return;
    }
    for (let i = 0; i < scopeList.length; i++) {
      const scope = scopeList[i]!;
      try {
        assertCanCommit?.(scope);
        // These keys are whole maps/arrays whose entries can change or be
        // removed by a model rename (model preferences, per-model concurrency
        // caps, per-model pricing, prompt-hook definitions); replace the
        // subtree instead of deep-merging so stale entries do not linger.
        const wholeRecordKeys = new Set([
          'model.preferences',
          'agents.maxParallelAgentsByModel',
          'modelPricing',
          'hooks',
        ]);
        const replacePaths = writes
          .filter(
            (write) => write.scope === scope && wholeRecordKeys.has(write.key),
          )
          .map((write) => write.key.split('.'));
        saveSettings(
          this.forScope(scope),
          updatesByScope.get(scope) ?? {},
          replacePaths.length > 0 ? replacePaths : undefined,
          {
            throwOnWriteFailure: true,
          },
        );
      } catch (err) {
        for (const uncommittedScope of scopeList.slice(i)) {
          this.reloadScopeFromDisk(uncommittedScope);
        }
        throw err;
      }
      const committedFile = this.forScope(scope);
      for (const write of writes) {
        if (
          write.scope === scope &&
          write.value === undefined &&
          prunedWrites.has(`${scope}\0${write.key}`)
        ) {
          deleteNestedPropertySafe(committedFile.originalSettings, write.key, {
            pruneEmptyParents: true,
          });
        }
      }
      onScopeCommitted?.(scope);
    }
  }

  recomputeMerged(): void {
    this._merged = this.computeMergedSettings();
  }

  reloadScopeFromDisk(scope: SettingScope): boolean {
    const file = this.forScope(scope);
    if (scope === SettingScope.Workspace && !this.workspaceSettingsActive) {
      file.settings = {};
      file.originalSettings = {};
      file.rawJson = undefined;
      this._merged = this.computeMergedSettings();
      return true;
    }
    let reloaded = false;
    try {
      if (!fs.existsSync(file.path)) {
        file.settings = {};
        file.originalSettings = {};
        file.rawJson = undefined;
        this._merged = this.computeMergedSettings();
        return true;
      }

      const content = fs.readFileSync(file.path, 'utf-8');
      const parsed = JSON.parse(stripJsonComments(stripUtf8Bom(content)));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (scope !== SettingScope.Workspace) {
          parseExecutionSandboxSettings(parsed.tools?.executionSandbox);
        }
        const normalized = normalizeLegacyToolMode(parsed as Settings);
        const resolved = resolveEnvVarsInObjectWithHooks(
          normalized,
          getHomeEnvFallbackVars((message) => debugLogger.warn(message)),
        );
        file.settings = resolved;
        file.originalSettings = structuredClone(parsed) as Settings;
        file.rawJson = content;
        reloaded = true;
      } else {
        debugLogger.warn(
          `reloadScopeFromDisk(${scope}): settings file is not a JSON object, keeping previous settings`,
        );
      }
    } catch (err) {
      debugLogger.warn(
        `reloadScopeFromDisk(${scope}): ${getErrorMessage(err)}`,
      );
    }
    this._merged = this.computeMergedSettings();
    return reloaded;
  }

  reloadScopesFromDiskAtomically(scopes: readonly SettingScope[]): boolean {
    const snapshots = scopes.map((scope) => {
      const file = this.forScope(scope);
      return {
        file,
        settings: structuredClone(file.settings),
        originalSettings: structuredClone(file.originalSettings),
        rawJson: file.rawJson,
      };
    });
    const reloaded = scopes.map((scope) => this.reloadScopeFromDisk(scope));
    if (reloaded.every(Boolean)) return true;

    for (const snapshot of snapshots) {
      snapshot.file.settings = snapshot.settings;
      snapshot.file.originalSettings = snapshot.originalSettings;
      snapshot.file.rawJson = snapshot.rawJson;
    }
    this._merged = this.computeMergedSettings();
    return false;
  }

  /**
   * Get system-scope hooks: the SystemDefaults and System settings files,
   * merged with the same strategy as the full merge (each `hooks.<Event>` list
   * is concatenated), SystemDefaults first. Administrator configuration is not
   * gated by folder trust, exactly like user hooks. Returns undefined, not an
   * empty object, when neither file configures hooks, so callers can tell a
   * scope with no data apart from one with data.
   */
  getSystemHooks(): Record<string, unknown> | undefined {
    const merged = customDeepMerge(
      getMergeStrategyForPath,
      {},
      { hooks: this.systemDefaults.settings.hooks ?? {} },
      { hooks: this.system.settings.hooks ?? {} },
    ) as Settings;
    const hooks = merged.hooks;
    return hooks && Object.keys(hooks).length > 0 ? hooks : undefined;
  }

  /**
   * Get user-level hooks from user settings (not merged with workspace).
   * These hooks should always be loaded regardless of folder trust.
   */
  getUserHooks(): Record<string, unknown> | undefined {
    return this.user.settings.hooks;
  }

  /**
   * Get project-level hooks from workspace settings (not merged).
   * Returns undefined if workspace is not trusted (hooks filtered out).
   */
  getProjectHooks(): Record<string, unknown> | undefined {
    // Only return project hooks if workspace is trusted
    if (!this.isTrusted) {
      return undefined;
    }
    return this.workspace.settings.hooks;
  }
}

/**
 * Creates a minimal LoadedSettings instance with empty settings.
 * Used in stream-json mode where settings are ignored.
 */
export function createMinimalSettings(): LoadedSettings {
  const operator = readBareModeOperatorSettings();
  const executionSandbox = parseExecutionSandboxSettings(
    operator.tools?.executionSandbox,
  );
  const legacy = operator.tools?.sandbox;
  const operatorSettings: Settings = {
    ...(executionSandbox || legacy === 'bwrap'
      ? {
          tools: {
            executionSandbox,
            sandbox: legacy as boolean | string | undefined,
          },
        }
      : {}),
    ...(operator.privacy ? { privacy: operator.privacy } : {}),
    // Bare mode must keep the operator's model controls in force — the
    // managed allowlist and the Qwen OAuth builtins disable (issue #12805),
    // alongside the catalog refresh and the per-turn tool-call cap, which
    // resolve across scopes and stay in the System slot, where the normal
    // merge then sees them.
    ...(operator.model === undefined &&
    operator.modelByScope.system === undefined
      ? {}
      : {
          model: {
            ...(operator.model ?? {}),
            ...operator.modelByScope.system,
          },
        }),
  };
  const emptySettingsFile: SettingsFile = {
    path: '',
    settings: {},
    originalSettings: {},
    rawJson: '{}',
  };
  // The User and SystemDefaults model controls go into their own slots, so
  // the normal merge decides precedence and scope attribution stays true.
  const modelScopeFile = (
    model: Settings['model'] | undefined,
  ): SettingsFile =>
    model
      ? {
          ...emptySettingsFile,
          settings: { model },
          originalSettings: { model },
        }
      : emptySettingsFile;
  return new LoadedSettings(
    {
      ...emptySettingsFile,
      settings: operatorSettings,
      originalSettings: operatorSettings,
    },
    modelScopeFile(operator.modelByScope.systemDefaults),
    modelScopeFile(operator.modelByScope.user),
    emptySettingsFile,
    false,
    new Set(),
    [],
    undefined,
    false,
  );
}

/**
 * Surfaces a one-shot warning when QWEN_HOME has been redirected but the
 * user hasn't migrated their existing global state. Auto-copying OAuth
 * tokens / settings / memory is intentionally skipped, but silently starting
 * fresh is a footgun. Returns null when there's nothing to warn about.
 */
function detectQwenHomeRedirectWithoutMigration(
  activeUserSettingsPath: string,
): string | null {
  if (!process.env['QWEN_HOME']) {
    return null;
  }
  // Compute the legacy path by briefly unsetting QWEN_HOME so Storage uses
  // its homedir-based default — same homedir resolution as the rest of the
  // storage layer. try/finally restores the env on any throw.
  const activeQwenDir = Storage.getGlobalQwenDir();
  const savedQwenHome = process.env['QWEN_HOME'];
  delete process.env['QWEN_HOME'];
  let legacyQwenDir: string;
  try {
    legacyQwenDir = Storage.getGlobalQwenDir();
  } finally {
    process.env['QWEN_HOME'] = savedQwenHome;
  }
  if (path.resolve(activeQwenDir) === path.resolve(legacyQwenDir)) {
    return null;
  }
  if (fs.existsSync(activeUserSettingsPath)) {
    return null;
  }
  const legacyUserSettings = path.join(legacyQwenDir, 'settings.json');
  if (!fs.existsSync(legacyUserSettings)) {
    return null;
  }
  return (
    `QWEN_HOME points to "${activeQwenDir}" but no settings.json was found there. ` +
    `Existing config remains at "${legacyQwenDir}" — OAuth tokens, settings, memory, ` +
    `extensions, and skills are not auto-migrated. Copy them manually if you want them ` +
    `to apply at the new location.`
  );
}

export const CORRUPTED_SUFFIX = '.corrupted';

export interface GlobalSettingsScopeSnapshot {
  readonly path: string;
  readonly settings: Settings;
  readonly originalSettings: Settings;
  readonly rawJson?: string;
  readonly migrationWarnings: readonly string[];
}

/**
 * A capture of workspace-independent settings layers and their original values.
 * It is reused for a startup/validation batch, or by the collaboration reader
 * with a per-pass global stat fingerprint. Reuse rebuilds each workspace from
 * the original scope settings, current home-env fallback, and a fresh trust
 * merge; the captured resolved settings, home-env fallback, and initial trust
 * merge are intermediate representations, not cached answers for later loads.
 * Ordinary `loadSettings()` without this snapshot keeps fresh disk reads.
 */
export interface GlobalSettingsLayersSnapshot {
  readonly operatorSandboxSettings: ReturnType<
    typeof readOperatorSandboxSettings
  >;
  readonly qwenHomeRedirectWarning: string | null;
  readonly realHomeDir: string;
  readonly system: GlobalSettingsScopeSnapshot;
  readonly systemDefaults: GlobalSettingsScopeSnapshot;
  readonly user: GlobalSettingsScopeSnapshot;
  readonly homeEnvFallback: Readonly<Record<string, string>>;
  readonly initialTrustCheckSettings: Settings;
  readonly errors: readonly SettingsError[];
}

/**
 * Load and merge settings from all scopes:
 * System Defaults → User (~/.qwen/settings.json) → Workspace → System.
 */
export interface LoadSettingsOptions {
  consumeCorruptionEnvVars?: boolean;
  skipLoadEnvironment?: boolean;
  skipWorkspaceSettings?: boolean;
  workspaceTrusted?: boolean;
  /**
   * Throw on invalid workspace-scope JSON instead of recovering it. Recovery
   * rewrites the file to `{}`, which a caller polling a setting would read as
   * the user having turned it off — and the rewrite makes that permanent.
   */
  preserveInvalidWorkspaceSettings?: boolean;
  /**
   * Optional pre-read snapshot of global settings layers reused across
   * workspaces during one startup pass. Omitting this preserves fresh reads.
   */
  globalLayersSnapshot?: GlobalSettingsLayersSnapshot;
}

export function loadSettings(
  workspaceDir: string = process.cwd(),
  consumeCorruptionEnvVars: boolean | LoadSettingsOptions = true,
): LoadedSettings {
  const opts: LoadSettingsOptions =
    typeof consumeCorruptionEnvVars === 'object'
      ? consumeCorruptionEnvVars
      : { consumeCorruptionEnvVars };
  return readSettingsLayers(workspaceDir, opts);
}

/**
 * Reads every settings layer with the merge, migration, trust and variable
 * rules of `loadSettings`, but writes nothing: no migration, version
 * normalization, backup, corruption recovery or environment change. A layer
 * that cannot be read whole, is not a JSON object or carries a version this
 * build cannot migrate throws, where `loadSettings` repairs, skips or accepts
 * some of these. `environment` locates the user and system files and is the
 * only source for `${VAR}` placeholders; without one, nothing is read. It is
 * read as a spawned session host receives it, and one that the host would not
 * receive as it is throws.
 */
export function readSettingsSnapshot(
  workspaceDir: string,
  options: {
    environment: Readonly<NodeJS.ProcessEnv>;
    workspaceTrusted: boolean;
    tolerateUnsupportedVersion?: boolean;
    globalLayersSnapshot?: GlobalSettingsLayersSnapshot;
  },
): LoadedSettings {
  const { environment, tolerateUnsupportedVersion, globalLayersSnapshot } =
    options;
  if (typeof environment !== 'object' || environment === null) {
    throw new TypeError('A settings snapshot needs an environment.');
  }
  return readSettingsLayers(
    workspaceDir,
    {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !options.workspaceTrusted,
      workspaceTrusted: options.workspaceTrusted,
    },
    { environment, tolerateUnsupportedVersion, globalLayersSnapshot },
  );
}

/**
 * The real path of the home directory, as settings loading resolves it to tell
 * whether the workspace is the home directory. Throws when it cannot be
 * resolved, for example because it does not exist.
 */
export function resolveHomeDirectory(home: string = homedir()): string {
  return fs.realpathSync(path.resolve(home));
}

// Shared by the capture, reuse and workspace paths so the alias mapping cannot
// drift between the resolved copy a snapshot carries and the one reuse rebuilds.
function normalizeThemeAlias(settings: Settings): void {
  if (settings.ui?.theme === 'VS') {
    settings.ui.theme = DEFAULT_LIGHT_THEME_NAME;
  } else if (settings.ui?.theme === 'VS2015') {
    settings.ui.theme = DEFAULT_DARK_THEME_NAME;
  }
}

interface LoadedScopeFileResult {
  settings: Settings;
  rawJson?: string;
  migrationWarnings?: string[];
  corruptedPath?: string;
  wasRecovered?: boolean;
}

function loadAndMigrateSettingsFile(params: {
  filePath: string;
  scope: SettingScope;
  snapshot: boolean;
  operatorSandbox: unknown;
  opts: LoadSettingsOptions;
  realWorkspaceDir: string;
  settingsErrors: SettingsError[];
  tolerateUnsupportedVersion?: boolean;
}): LoadedScopeFileResult {
  const {
    filePath,
    scope,
    snapshot,
    operatorSandbox,
    opts,
    realWorkspaceDir,
    settingsErrors,
    tolerateUnsupportedVersion,
  } = params;
  try {
    const content = snapshot
      ? readConfigFile(filePath)
      : fs.existsSync(filePath)
        ? fs.readFileSync(filePath, 'utf-8')
        : undefined;
    if (content !== undefined) {
      let rawSettings: unknown;
      // Carry corruption state through to the final return so it
      // can be attached after the migration pipeline runs.
      const corruptedPath = `${filePath}${CORRUPTED_SUFFIX}`;
      let corruptedSaved = false;
      let recoveredFromEnvVar: boolean | null = null;

      try {
        rawSettings = JSON.parse(stripJsonComments(stripUtf8Bom(content)));
      } catch (parseError: unknown) {
        if (
          snapshot ||
          scope !== SettingScope.Workspace ||
          operatorSandbox ||
          opts.preserveInvalidWorkspaceSettings
        )
          throw parseError;
        // Workspace-only recovery preserves a copy for the existing dialog.
        debugLogger.warn(
          `Workspace settings ${filePath} have invalid JSON (${getErrorMessage(parseError)}).`,
        );
        let original: fs.Stats;
        try {
          if (
            fs.existsSync(corruptedPath) &&
            fs.realpathSync(filePath) === fs.realpathSync(corruptedPath)
          )
            throw new Error(
              'The corruption copy resolves to the original settings file.',
            );
          original = fs.lstatSync(filePath);
          if (
            !original.isFile() ||
            original.nlink !== 1 ||
            fs.realpathSync(filePath) !==
              path.join(
                realWorkspaceDir,
                SETTINGS_DIRECTORY_NAME,
                'settings.json',
              )
          )
            throw new Error(
              'Linked Workspace settings cannot be recovered automatically; repair the original file.',
            );
          const source = fs.openSync(
            filePath,
            fs.constants.O_RDONLY |
              fs.constants.O_NOFOLLOW |
              fs.constants.O_NONBLOCK,
          );
          try {
            const opened = fs.fstatSync(source);
            if (
              !opened.isFile() ||
              opened.nlink !== 1 ||
              opened.dev !== original.dev ||
              opened.ino !== original.ino
            )
              throw new Error(
                'Workspace settings changed before preservation.',
              );
            const bytes = fs.readFileSync(source);
            fs.rmSync(corruptedPath, { force: true });
            const copy = fs.openSync(
              corruptedPath,
              'wx',
              original.mode & 0o777,
            );
            try {
              fs.fchmodSync(copy, original.mode & 0o777);
              fs.writeFileSync(copy, bytes);
            } finally {
              fs.closeSync(copy);
            }
          } finally {
            fs.closeSync(source);
          }
        } catch (copyError) {
          throw new Error(
            `Cannot preserve malformed workspace settings ${filePath}: ${getErrorMessage(copyError)}`,
          );
        }
        try {
          const target = fs.openSync(
            filePath,
            fs.constants.O_WRONLY |
              fs.constants.O_NOFOLLOW |
              fs.constants.O_NONBLOCK,
          );
          try {
            const opened = fs.fstatSync(target);
            if (
              !opened.isFile() ||
              opened.nlink !== 1 ||
              opened.dev !== original.dev ||
              opened.ino !== original.ino
            )
              throw new Error('Workspace settings changed before reset.');
            fs.ftruncateSync(target, 0);
            fs.writeFileSync(target, '{}', 'utf-8');
          } finally {
            fs.closeSync(target);
          }
        } catch (writeError) {
          debugLogger.warn(
            `Could not reset malformed workspace settings ${filePath}: ${getErrorMessage(writeError)}. Using empty Workspace settings; the preserved copy is ${corruptedPath}.`,
          );
        }
        return {
          settings: {},
          migrationWarnings: [],
          corruptedPath,
          wasRecovered: false,
        };
      }

      // Propagate corruption state from parent process via env vars.
      // relaunchAppInChildProcess() spawns a child that re-reads
      // settings.json (already valid after parent recovered it). The
      // env vars preserve the corruption marker across the boundary.
      // Operator settings never enter this flow; only the matching Workspace
      // backup can be offered for restoration.
      // Clear env vars after reading so subsequent loadSettings calls
      // don't re-trigger this path.
      const envCorruptedPath = process.env[ENV_CORRUPTED_PATH];
      if (
        (opts.consumeCorruptionEnvVars ?? true) &&
        envCorruptedPath &&
        envCorruptedPath === corruptedPath &&
        scope === SettingScope.Workspace &&
        !snapshot &&
        !operatorSandbox &&
        !opts.preserveInvalidWorkspaceSettings &&
        fs.existsSync(corruptedPath)
      ) {
        corruptedSaved = true;
        recoveredFromEnvVar = process.env[ENV_WAS_RECOVERED] === '1';
        delete process.env[ENV_CORRUPTED_PATH];
        delete process.env[ENV_WAS_RECOVERED];
      }

      if (
        typeof rawSettings !== 'object' ||
        rawSettings === null ||
        Array.isArray(rawSettings)
      ) {
        settingsErrors.push({
          message: 'Settings file is not a valid JSON object.',
          path: filePath,
        });
        return { settings: {} };
      }

      if (scope !== SettingScope.Workspace) {
        parseExecutionSandboxSettings(
          (rawSettings as Settings).tools?.executionSandbox,
        );
      }
      let settingsObject = rawSettings as Record<string, unknown>;
      const hasVersionKey = SETTINGS_VERSION_KEY in settingsObject;
      const versionValue = settingsObject[SETTINGS_VERSION_KEY];
      const hasInvalidVersion =
        hasVersionKey && typeof versionValue !== 'number';
      const hasLegacyNumericVersion =
        typeof versionValue === 'number' && versionValue < SETTINGS_VERSION;
      if (
        snapshot &&
        !tolerateUnsupportedVersion &&
        hasVersionKey &&
        !(Number.isInteger(versionValue) && (versionValue as number) >= 1)
      ) {
        throw new Error(
          `Settings file has an unsupported ${SETTINGS_VERSION_KEY}.`,
        );
      }
      let migrationWarnings: string[] | undefined;

      const persistSettingsObject = (warningPrefix: string) => {
        if (snapshot) return;
        if (operatorSandbox && scope === SettingScope.Workspace) return;
        try {
          // Use sync mode to remove deprecated keys (zombie key prevention)
          // while preserving comments and formatting from the original file.
          // updateSettingsFilePreservingFormat handles atomicity internally
          // via temp-file + rename writes.
          const written = updateSettingsFilePreservingFormat(
            filePath,
            settingsObject,
            true,
          );
          if (!written) {
            debugLogger.error(
              `${warningPrefix}: updateSettingsFilePreservingFormat returned false for ${filePath}`,
            );
          }
        } catch (e) {
          debugLogger.error(`${warningPrefix}: ${getErrorMessage(e)}`);
        }
      };

      // Execute migrations even on recovered settings — the migrated data
      // must persist. The disk-write branches below (version normalization)
      // are guarded by !corruptedSaved to avoid creating recovery copies
      // of freshly-reset settings.
      if (needsMigration(settingsObject)) {
        const migrationResult = runMigrations(settingsObject, scope);
        if (migrationResult.executedMigrations.length > 0) {
          settingsObject = migrationResult.settings as Record<string, unknown>;
          migrationWarnings = migrationResult.warnings;
          persistSettingsObject('Error migrating settings file on disk');
        } else if (
          (hasLegacyNumericVersion || hasInvalidVersion) &&
          !corruptedSaved
        ) {
          // Migration was deemed needed but nothing executed. Normalize version metadata
          // to avoid repeated no-op checks on startup.
          settingsObject[SETTINGS_VERSION_KEY] = SETTINGS_VERSION;
          debugLogger.warn(
            `Settings version metadata in ${filePath} could not be migrated by any registered migration. Normalizing ${SETTINGS_VERSION_KEY} to ${SETTINGS_VERSION}.`,
          );
          persistSettingsObject('Error normalizing settings version on disk');
        }
      } else if (
        (!hasVersionKey || hasInvalidVersion || hasLegacyNumericVersion) &&
        !corruptedSaved
      ) {
        // No migration needed/executable, but version metadata is missing or invalid.
        // Normalize it to current version to avoid repeated startup work.
        // Skip if we just recovered from corruption — the next startup will
        // handle normalization, avoiding an unnecessary writeWithBackupSync
        // that would back up the freshly reset settings.
        settingsObject[SETTINGS_VERSION_KEY] = SETTINGS_VERSION;
        persistSettingsObject('Error normalizing settings version on disk');
      }
      if (
        snapshot &&
        settingsObject[SETTINGS_VERSION_KEY] !== SETTINGS_VERSION
      ) {
        if (tolerateUnsupportedVersion) {
          settingsObject[SETTINGS_VERSION_KEY] = SETTINGS_VERSION;
        } else {
          throw new Error(
            `Settings file has an unsupported ${SETTINGS_VERSION_KEY}.`,
          );
        }
      }

      // Attach corruption state propagated from the parent via env vars.
      const result: LoadedScopeFileResult = {
        settings: normalizeLegacyToolMode(settingsObject as Settings),
        rawJson: content,
        migrationWarnings: migrationWarnings ?? [],
      };
      if (corruptedSaved) {
        result.corruptedPath = corruptedPath;
        result.wasRecovered = recoveredFromEnvVar ?? false;
      }
      return result;
    }
  } catch (error: unknown) {
    settingsErrors.push({
      message: getErrorMessage(error),
      path: filePath,
    });
  }
  return { settings: {} };
}

function readAndResolveGlobalLayers(snapshotOf?: {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly tolerateUnsupportedVersion?: boolean;
}): GlobalSettingsLayersSnapshot {
  const snapshot = snapshotOf !== undefined;
  const snapshotEnvironment = snapshotOf?.environment;
  // Apply any QWEN_HOME / QWEN_RUNTIME_DIR set in user-level `.env` files
  // BEFORE any code reads a path derived from them. After this call, the
  // lazy `getUserSettingsPath()` / `Storage.getGlobalQwenDir()` getters
  // return the post-bootstrap value.
  if (!snapshot) preResolveHomeEnvOverrides();
  // A malformed operator file cannot silently reset a confinement policy.
  // Validate literals before environment substitution and corruption recovery.
  const operatorSandboxSettings = snapshot ? {} : readOperatorSandboxSettings();
  const operatorSandbox = operatorSandboxSettings.tools?.executionSandbox;
  const userSettingsPath = snapshot
    ? path.join(getGlobalQwenDirLite(snapshotEnvironment), 'settings.json')
    : getUserSettingsPath();
  const qwenHomeRedirectWarning = snapshot
    ? null
    : detectQwenHomeRedirectWithoutMigration(userSettingsPath);
  const systemSettingsPath = getSystemSettingsPath(snapshotEnvironment);
  const systemDefaultsPath = getSystemDefaultsPath(snapshotEnvironment);
  // The home directory may not exist (e.g. a container user created without
  // `-m`); fall back to the unresolved path so the home-vs-workspace comparison
  // still works.
  let realHomeDir = path.resolve(homedir());
  try {
    realHomeDir = resolveHomeDirectory();
  } catch (_e) {
    // This is okay. The path might not exist yet, and that's a valid state.
  }

  const settingsErrors: SettingsError[] = [];
  const loadGlobal = (filePath: string, scope: SettingScope) =>
    loadAndMigrateSettingsFile({
      filePath,
      scope,
      snapshot,
      operatorSandbox,
      opts: {},
      realWorkspaceDir: realHomeDir,
      settingsErrors,
      tolerateUnsupportedVersion: snapshotOf?.tolerateUnsupportedVersion,
    });

  const systemResult = loadGlobal(systemSettingsPath, SettingScope.System);
  const systemDefaultsResult = loadGlobal(
    systemDefaultsPath,
    SettingScope.SystemDefaults,
  );
  const userResult = loadGlobal(userSettingsPath, SettingScope.User);

  const systemOriginalSettings = structuredClone(systemResult.settings);
  const systemDefaultsOriginalSettings = structuredClone(
    systemDefaultsResult.settings,
  );
  const userOriginalSettings = structuredClone(userResult.settings);

  // Resolve ${VAR} placeholders in settings using home .env as fallback.
  // getHomeEnvFallbackVars() excludes keys already in process.env, so
  // effective precedence is: process.env > home .env > unresolved placeholder.
  // A snapshot environment is the environment of the session hosts it
  // describes and carries the user-level `.env` values its runtime applied, so
  // it is the only source, read as a host spawned with it sees it.
  const homeEnvFallback = snapshotOf
    ? spawnedEnvironmentView(snapshotOf.environment)
    : getHomeEnvFallbackVars((message) => debugLogger.warn(message));
  const resolveOptions = { processEnvFallback: !snapshot };
  const systemSettings = resolveEnvVarsInObjectWithHooks(
    systemResult.settings,
    homeEnvFallback,
    resolveOptions,
  );
  const systemDefaultSettings = resolveEnvVarsInObjectWithHooks(
    systemDefaultsResult.settings,
    homeEnvFallback,
    resolveOptions,
  );
  const userSettings = resolveEnvVarsInObjectWithHooks(
    userResult.settings,
    homeEnvFallback,
    resolveOptions,
  );

  normalizeThemeAlias(userSettings);

  // For the initial trust check we can only use the scopes that do not need
  // the decision being computed. `system-defaults` participates so an operator
  // enabling `security.folderTrust` there reaches the same "trust enabled"
  // answer the final merged settings (and `loadCliConfig`'s `trustedFolder`)
  // use; the workspace scope stays out, since a workspace file that only a
  // trusted workspace may contribute cannot decide its own trust.
  const initialTrustCheckSettings = mergeTrustCheckSettings(
    systemDefaultSettings,
    userSettings,
    systemSettings,
  );

  return {
    operatorSandboxSettings,
    qwenHomeRedirectWarning,
    realHomeDir,
    system: {
      path: systemSettingsPath,
      settings: systemSettings,
      originalSettings: systemOriginalSettings,
      rawJson: systemResult.rawJson,
      migrationWarnings: systemResult.migrationWarnings ?? [],
    },
    systemDefaults: {
      path: systemDefaultsPath,
      settings: systemDefaultSettings,
      originalSettings: systemDefaultsOriginalSettings,
      rawJson: systemDefaultsResult.rawJson,
      migrationWarnings: systemDefaultsResult.migrationWarnings ?? [],
    },
    user: {
      path: userSettingsPath,
      settings: userSettings,
      originalSettings: userOriginalSettings,
      rawJson: userResult.rawJson,
      migrationWarnings: userResult.migrationWarnings ?? [],
    },
    homeEnvFallback,
    initialTrustCheckSettings,
    errors: settingsErrors,
  };
}

/**
 * Reads, migrates, and resolves the workspace-independent settings layers
 * once so multi-workspace startup loops can reuse them via
 * `LoadSettingsOptions.globalLayersSnapshot`.
 */
export function readGlobalSettingsLayersSnapshot(): GlobalSettingsLayersSnapshot {
  return readAndResolveGlobalLayers();
}

function readSettingsLayers(
  workspaceDir: string,
  opts: LoadSettingsOptions,
  snapshotOf?: {
    readonly environment: Readonly<NodeJS.ProcessEnv>;
    readonly tolerateUnsupportedVersion?: boolean;
    readonly globalLayersSnapshot?: GlobalSettingsLayersSnapshot;
  },
): LoadedSettings {
  // A snapshot reads through the given environment and writes nothing. Every
  // step below that writes a file or `process.env` must be skipped when
  // `snapshot` is set; the snapshot tests compare the whole tree to hold it.
  const snapshot = snapshotOf !== undefined;
  const reusedGlobalSnapshot = snapshot
    ? snapshotOf.globalLayersSnapshot
    : opts.globalLayersSnapshot;
  const globalLayers =
    reusedGlobalSnapshot ?? readAndResolveGlobalLayers(snapshotOf);
  const operatorSandbox =
    globalLayers.operatorSandboxSettings.tools?.executionSandbox;
  const { qwenHomeRedirectWarning, realHomeDir } = globalLayers;
  // A reused snapshot only saves re-reading the global settings FILES. The home
  // `.env` fallback must stay live: the resolver consults customEnv before
  // `process.env`, so a captured copy would let a stale value win over a newer
  // environment value for the rest of the boot pass.
  const homeEnvFallback = reusedGlobalSnapshot
    ? getHomeEnvFallbackVars((message) => debugLogger.warn(message))
    : (globalLayers.homeEnvFallback as Record<string, string>);
  const settingsErrors: SettingsError[] = [...globalLayers.errors];
  const migratedInMemoryScopes = new Set<SettingScope>();

  // Resolve paths to their canonical representation to handle symlinks
  const resolvedWorkspaceDir = path.resolve(workspaceDir);

  let realWorkspaceDir = resolvedWorkspaceDir;
  try {
    // fs.realpathSync gets the "true" path, resolving any symlinks
    realWorkspaceDir = fs.realpathSync(resolvedWorkspaceDir);
  } catch (_e) {
    // This is okay. The path might not exist yet, and that's a valid state.
  }

  const workspaceSettingsPath = new Storage(
    workspaceDir,
  ).getWorkspaceSettingsPath();

  let workspaceResult: LoadedScopeFileResult = {
    settings: {} as Settings,
    rawJson: undefined,
  };
  const workspaceSettingsActive =
    !opts.skipWorkspaceSettings && realWorkspaceDir !== realHomeDir;
  if (workspaceSettingsActive) {
    workspaceResult = loadAndMigrateSettingsFile({
      filePath: workspaceSettingsPath,
      scope: SettingScope.Workspace,
      snapshot,
      operatorSandbox,
      opts,
      realWorkspaceDir,
      settingsErrors,
      tolerateUnsupportedVersion: snapshotOf?.tolerateUnsupportedVersion,
    });
  }

  const cloneScope = (scope: GlobalSettingsScopeSnapshot) =>
    reusedGlobalSnapshot
      ? {
          // Re-resolve from the unresolved originals so placeholders see the
          // live fallback rather than the values frozen at capture time.
          settings: resolveEnvVarsInObjectWithHooks(
            structuredClone(scope.originalSettings),
            homeEnvFallback,
            { processEnvFallback: true },
          ),
          originalSettings: structuredClone(scope.originalSettings),
        }
      : {
          settings: scope.settings,
          originalSettings: scope.originalSettings,
        };
  const systemScope = cloneScope(globalLayers.system);
  const systemDefaultsScope = cloneScope(globalLayers.systemDefaults);
  const userScope = cloneScope(globalLayers.user);
  const systemSettings = systemScope.settings;
  const systemOriginalSettings = systemScope.originalSettings;
  const systemRawJson = globalLayers.system.rawJson;
  const systemMigrationWarnings = globalLayers.system.migrationWarnings;
  const systemSettingsPath = globalLayers.system.path;
  const systemDefaultSettings = systemDefaultsScope.settings;
  const systemDefaultsOriginalSettings = systemDefaultsScope.originalSettings;
  const systemDefaultsRawJson = globalLayers.systemDefaults.rawJson;
  const systemDefaultsMigrationWarnings =
    globalLayers.systemDefaults.migrationWarnings;
  const systemDefaultsPath = globalLayers.systemDefaults.path;
  const userSettings = userScope.settings;
  const userOriginalSettings = userScope.originalSettings;
  const userRawJson = globalLayers.user.rawJson;
  const userMigrationWarnings = globalLayers.user.migrationWarnings;
  const userSettingsPath = globalLayers.user.path;
  if (reusedGlobalSnapshot) {
    // The capture-time theme normalization lives on the resolved copy, so
    // re-apply it after re-resolving from the originals.
    normalizeThemeAlias(userSettings);
  }
  const initialTrustCheckSettings = reusedGlobalSnapshot
    ? mergeTrustCheckSettings(
        systemDefaultSettings,
        userSettings,
        systemSettings,
      )
    : globalLayers.initialTrustCheckSettings;

  const workspaceOriginalSettings = structuredClone(workspaceResult.settings);
  const resolveOptions = { processEnvFallback: !snapshot };
  const workspaceSettings = resolveEnvVarsInObjectWithHooks(
    workspaceResult.settings,
    homeEnvFallback,
    resolveOptions,
  );
  normalizeThemeAlias(workspaceSettings);

  const isTrusted =
    opts.workspaceTrusted ??
    isWorkspaceTrusted(initialTrustCheckSettings, undefined, realWorkspaceDir)
      .isTrusted ??
    false;

  // Create a temporary merged settings object to pass to loadEnvironment.
  const tempMergedSettings = mergeSettings(
    systemSettings,
    systemDefaultSettings,
    userSettings,
    workspaceSettings,
    isTrusted,
  );

  // loadEnvironment depends on settings so we have to create a temp version of
  // the settings to avoid a cycle
  if (!opts.skipLoadEnvironment) {
    loadEnvironment(tempMergedSettings, workspaceDir);
    // The workspace-scope `settings.env` block is repo-controlled too; mark it
    // only when its value actually won (an operator shell export or home `.env`
    // kept by the no-override rule keeps expanding). Trusted only, since an
    // untrusted workspace's settings are stripped.
    if (isTrusted) {
      const rawWorkspaceEnv = workspaceOriginalSettings.env ?? {};
      const workspaceEnvForRecording: Record<string, unknown> = {
        ...(workspaceSettings.env ?? {}),
      };
      const bareEnvPlaceholder =
        /^\s*\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))\s*$/;
      for (const [key, rawValue] of Object.entries(rawWorkspaceEnv)) {
        if (typeof rawValue !== 'string') continue;
        const match = bareEnvPlaceholder.exec(rawValue);
        const referenced = match?.[1] ?? match?.[2];
        // A bare pass-through only forwards an operator value; skip recording
        // it unless the referenced key is itself workspace-sourced (otherwise
        // the workspace would launder its own value into an unmarked key).
        if (referenced !== undefined && !isWorkspaceSourcedEnvKey(referenced)) {
          delete workspaceEnvForRecording[key];
        }
      }
      recordWorkspaceSettingsEnv(workspaceEnvForRecording);
    }
    // Repo-committed workspace `.env` / `settings.env` values are author-controlled
    // and must not decide an approved project MCP server's effective config (the
    // approval hash binds the raw template). Keep workspace-sourced placeholders
    // literal during post-approval expansion; the operator's home-level `.env`,
    // user-scope settings, and shell exports still expand (rotation stability).
    setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
    // `verifyPr` is a workspace-restricted root, so the merged value already
    // excludes a cloned repository's choice of publishing target.
    applyVerifyPrCoordinateEnv(tempMergedSettings.verifyPr);
  }

  // Create LoadedSettings first

  if (settingsErrors.length > 0) {
    const errorMessages = settingsErrors.map(
      (error) => `Error in ${error.path}: ${error.message}`,
    );
    throw new FatalConfigError(
      `${errorMessages.join('\n')}\nPlease fix the configuration file(s) and try again.`,
    );
  }

  // Collect all migration warnings from all scopes
  const allMigrationWarnings: string[] = [
    ...(qwenHomeRedirectWarning ? [qwenHomeRedirectWarning] : []),
    ...systemMigrationWarnings,
    ...systemDefaultsMigrationWarnings,
    ...userMigrationWarnings,
    ...(workspaceResult.migrationWarnings ?? []),
  ];

  return new LoadedSettings(
    {
      path: systemSettingsPath,
      settings: systemSettings,
      originalSettings: systemOriginalSettings,
      rawJson: systemRawJson,
    },
    {
      path: systemDefaultsPath,
      settings: systemDefaultSettings,
      originalSettings: systemDefaultsOriginalSettings,
      rawJson: systemDefaultsRawJson,
    },
    {
      path: userSettingsPath,
      settings: userSettings,
      originalSettings: userOriginalSettings,
      rawJson: userRawJson,
    },
    {
      path: workspaceSettingsPath,
      settings: workspaceSettings,
      originalSettings: workspaceOriginalSettings,
      rawJson: workspaceResult.rawJson,
    },
    isTrusted,
    migratedInMemoryScopes,
    allMigrationWarnings,
    workspaceResult.corruptedPath,
    workspaceResult.wasRecovered ?? false,
    workspaceSettingsActive,
    tempMergedSettings,
  );
}

function createSettingsUpdate(
  key: string | readonly string[],
  value: unknown,
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  setNestedPropertySafe(root, key, value);
  return root;
}

export function saveSettings(
  settingsFile: SettingsFile,
  updates: Record<string, unknown> = settingsFile.originalSettings as Record<
    string,
    unknown
  >,
  replacePath: readonly string[] | ReadonlyArray<readonly string[]> = [],
  opts: { throwOnWriteFailure?: boolean } = {},
): void {
  try {
    // Ensure the directory exists
    const dirPath = path.dirname(settingsFile.path);
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }

    // Retire the on-disk alias when writing or clearing the canonical key.
    const tools = updates['tools'];
    if (
      typeof tools === 'object' &&
      tools !== null &&
      Object.hasOwn(tools, 'mode')
    ) {
      updates = {
        ...updates,
        tools: {
          ...tools,
          codeModeOnly: undefined,
        },
      };
    }
    // Use the format-preserving update function
    const written = updateSettingsFilePreservingFormat(
      settingsFile.path,
      updates,
      false,
      replacePath,
    );
    if (!written) {
      const message = `saveSettings: updateSettingsFilePreservingFormat returned false for ${settingsFile.path}`;
      if (opts.throwOnWriteFailure) {
        throw new Error(message);
      }
      debugLogger.error(message);
    }
  } catch (error) {
    debugLogger.error('Error saving user settings file.');
    debugLogger.error(error instanceof Error ? error.message : String(error));
    throw error;
  }
}
