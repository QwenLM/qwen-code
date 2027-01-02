/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import type { WorkspaceGeneratedUiReloadResult } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import {
  boundActionTemplateEntries,
  validateBoundActionEntries,
} from '@qwen-code/channel-base/bound-session-prompt';
import { isBaseUrlAllowed } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { DEFAULT_PCT } from '@qwen-code/qwen-code-core/services/chatCompressionService.js';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import {
  getOperatorTrustSettings,
  loadSettings,
  readModelPolicyOptions,
  readSettingsSnapshot,
  SettingScope,
  workspaceTightenOnlyVerdict,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import {
  redactMcpServersSetting,
  restoreRedactedMcpServersSetting,
} from '../support/config/mcp-server-secrets.js';
import {
  errorMessage,
  isAcpMethodNotFoundError,
} from '../server/acp-method-not-found.js';
import {
  getSettingsSchema,
  type SettingDefinition,
  type SettingEnumOption,
  type SettingsType,
  type SettingsValue,
} from '@qwen-code/settings/config/settingsSchema.js';
import {
  getDialogSettingKeys,
  getNestedProperty,
  getSettingDefinition,
  validateSettingValue,
  WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  WORKSPACE_RESTRICTED_SETTING_KEYS,
  WORKSPACE_TIGHTEN_ONLY_SETTINGS,
} from '@qwen-code/settings/config/settingsUtils.js';
import {
  brandSettingValues,
  validateBrandSetting,
} from '../support/services/web-shell-brand.js';
import {
  isSessionEffortPolicy,
  isSessionModelPolicy,
  isSessionPolicyKey,
  policyOptions,
  validPolicyWrite,
} from '../session-model-policy.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import {
  resolveOutputLanguageOrPreserveAuto,
  WorkspaceLanguageConflict,
} from '../support/i18n/languageUtils.js';
import { SUPPORTED_LANGUAGES } from '@qwen-code/settings/i18n/languages.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import { SESSION_PR_WATCH_ACTION_VOCABULARY } from '../server/pr-watch-config.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  findUnregisteredAllowlistDrop,
  isAuxModelSelectorSettingKey,
  publicAuxModelSelectorValue,
} from '../support/utils/aux-model-selector.js';
import type {
  DaemonFastModelDiagnostic,
  DaemonSettingUpdateResult,
} from '@qwen-code/sdk/daemon';
import { diagnoseFastModelSetting } from '../fast-model-diagnostic.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  validateWorkspaceVoiceState,
  WorkspaceVoiceError,
} from '../support/services/voice-service.js';
import { validateVoiceLanguageValue } from '../support/services/voice-settings.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrite,
  type WorkspaceSettingsWrites,
} from '../workspace-service/types.js';
import {
  LIVE_RELOAD_AUX_MODEL_KEYS,
  resolveAuxModelSettingWrites,
} from '../aux-model-setting-write.js';
import {
  AUTOFIX_PR_OPERATOR_SETTING_KEYS,
  isAutofixPrOperatorSettingKey,
  isAutofixPrRestrictedKey,
  validateAutofixPrSettingValue,
} from '../server/autofix-round-precompress.js';
import { sendVoiceError } from './workspace-voice.js';
import {
  readEffectiveUiLanguage,
  syncUserLanguage,
  syncWorkspaceRuntimeLanguage,
} from './language-sync.js';

const TUI_ONLY_SETTINGS = new Set([
  'general.vimMode',
  'general.terminalBell',
  'general.notificationMode',
  'general.preferredEditor',
  'ide.enabled',
  'ui.showLineNumbers',
  'ui.showToolCallArgs',
  'ui.renderMode',
  'ui.useTerminalBuffer',
  'ui.mouseTracking',
  'ui.arrowKeysScrollTranscript',
  'ui.showScrollbar',
  'ui.hideBanner',
  'ui.enableWelcomeBack',
]);

// Suggestions for the output-language row. Values are the full names
// `normalizeOutputLanguage` persists; hosts still accept free-form input
// because the setting supports any language name.
const OUTPUT_LANGUAGE_OPTIONS = SUPPORTED_LANGUAGES.map(
  ({ fullName, nativeName }) => ({
    value: fullName,
    label:
      nativeName && nativeName !== fullName
        ? `${nativeName} (${fullName})`
        : fullName,
  }),
);

// `voiceModel`, `imageModel`, `advisorModel`, `compactionModel`, and
// `visionBridgeTimeoutMs` are `showInDialog: false` (so not in the dialog
// allowlist), but the Web Shell settings panel still renders their rows and
// needs to read + persist them (`visionBridgeTimeoutMs` is also written by Web
// Shell's `/model --vision --timeout`); for `voiceModel` the daemon
// `/voice/stream` then reads it back via `loadSettings`.
const BRAND_SETTINGS = ['ui.brand.name', 'ui.brand.logoPath'] as const;
const DICTATION_SETTINGS = new Set([
  'general.voice.enabled',
  'general.voice.mode',
  'general.voice.language',
]);

const SESSION_PR_WATCH_ACTIONS_KEY = 'serve.sessionPrWatch.actions';
const SESSION_PR_WATCH_ACTION_SOURCE = {
  settingName: SESSION_PR_WATCH_ACTIONS_KEY,
  ownerLabel: 'in workspace settings',
} as const;

function validateSessionPrWatchActionsSetting(
  value: unknown,
): string | undefined {
  try {
    const entries = boundActionTemplateEntries(
      value,
      SESSION_PR_WATCH_ACTION_SOURCE,
    );
    if (entries) {
      validateBoundActionEntries(
        entries,
        SESSION_PR_WATCH_ACTION_SOURCE,
        SESSION_PR_WATCH_ACTION_VOCABULARY,
      );
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function normalizeSessionPrWatchActionsSetting(
  value: unknown,
): Record<string, string> {
  const entries = boundActionTemplateEntries(
    value,
    SESSION_PR_WATCH_ACTION_SOURCE,
  );
  const validated = validateBoundActionEntries(
    entries ?? [],
    SESSION_PR_WATCH_ACTION_SOURCE,
    SESSION_PR_WATCH_ACTION_VOCABULARY,
  );
  const normalized: Record<string, string> = {};
  for (const [k, v] of validated) {
    normalized[k] = v;
  }
  return normalized;
}

const WEB_SHELL_SETTINGS = new Set([
  ...BRAND_SETTINGS,
  'serve.newSessionModel',
  'serve.subSessionModel',
  'serve.newSessionEffort',
  'serve.subSessionEffort',
  'ui.allowedApprovalModes',
  'ui.compactMode',
  // Not `showInDialog`, but the Web Shell settings panel renders and persists
  // its row; without this the follow-up chip opt-in is unreachable from the UI.
  'ui.followupSuggestionCount',
  'serve.maxSessions',
  SESSION_PR_WATCH_ACTIONS_KEY,
  'voiceModel',
  ...DICTATION_SETTINGS,
  'imageModel',
  'videoModel',
  'advisorModel',
  'compactionModel',
  'visionBridgeTimeoutMs',
  'mcpServers',
  'worktree.defaultForNewSessions',
  'worktree.root',
  'worktree.maxRetained',
  'worktree.cleanArchived',
  'context.autoCompactThreshold',
  ...AUTOFIX_PR_OPERATOR_SETTING_KEYS,
]);

const LIVE_WEB_SHELL_SETTINGS = [
  'experimental.liveVoice.enabled',
  'experimental.liveVoice.shortcut',
] as const;

const LIVE_MANAGED_SETTINGS = new Set<string>(LIVE_WEB_SHELL_SETTINGS);

// The primary /workspace/settings route may write the global user scope
// (~/.qwen/settings.json). The trust-gated workspace-qualified route stays
// workspace-only by design.
const VALID_WRITE_SCOPES = new Set(['workspace', 'user'] as const);
const QUALIFIED_WRITE_SCOPES = new Set(['workspace'] as const);
// Derive each narrowed scope union from the route's own accepted-scope set
// rather than from the SDK declaration, so narrowing the SDK union still fails
// at the call site and each route has a single scope source of truth.
function isWriteScope<T extends string>(
  allowed: ReadonlySet<T>,
  value: unknown,
): value is T {
  return (
    typeof value === 'string' && (allowed as ReadonlySet<string>).has(value)
  );
}
const mcpServerMutationQueues = new Map<string, Promise<void>>();

export interface McpServerSettingMutation {
  operation: 'set' | 'remove';
  name: string;
}

interface SettingDescriptor {
  key: string;
  type: SettingsType;
  label: string;
  category: string;
  description?: string;
  requiresRestart: boolean;
  scopePolicy?: 'user-only' | 'tighten-only';
  minimum?: number;
  maximum?: number;
  default: SettingsValue;
  unsetToggleValue?: boolean;
  options?: readonly SettingEnumOption[];
  writableScopes?: ReadonlyArray<'workspace' | 'user'>;
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
    /** Operator-scope (System/SystemDefaults/User) effective, excluding workspace. */
    userEffective?: unknown;
  };
}

interface SettingsResponse {
  v: 1;
  warnings?: Array<{
    type: 'corrupted';
    recovered: boolean;
  }>;
  settings: SettingDescriptor[];
  dictationSettings?: SettingDescriptor[];
  fastModelDiagnostic?: DaemonFastModelDiagnostic;
}

const SECURITY_SENSITIVE_SETTINGS = new Set(['tools.approvalMode']);

const REASONING_EFFORT_NONE_OPTION: SettingEnumOption = {
  value: 'none',
  label: 'Off',
};

function optionsForWebShellSetting(
  key: string,
  def: SettingDefinition,
): readonly SettingEnumOption[] | undefined {
  if (key === 'model.reasoningEffort' && def.options?.length) {
    return def.options.some((option) => option.value === 'none')
      ? def.options
      : [REASONING_EFFORT_NONE_OPTION, ...def.options];
  }
  if (def.options?.length) return def.options;
  if (key === 'general.outputLanguage') return OUTPUT_LANGUAGE_OPTIONS;
  return undefined;
}

function validateWebShellSettingValue(
  key: string,
  def: SettingDefinition,
  value: unknown,
): string | undefined {
  if (
    key === 'general.voice.language' &&
    typeof value === 'string' &&
    !validateVoiceLanguageValue(value).ok
  ) {
    return 'Expected a single voice language';
  }
  if (
    key === 'general.outputLanguage' &&
    typeof value === 'string' &&
    (!value.trim() || /[\p{Cc}\u2028\u2029]|--/u.test(value))
  ) {
    return 'Expected a single language name';
  }
  if (key === 'model.reasoningEffort' && def.options?.length) {
    return validateSettingValue(
      { ...def, options: optionsForWebShellSetting(key, def) },
      value,
    );
  }
  if (key === SESSION_PR_WATCH_ACTIONS_KEY) {
    return (
      validateSettingValue(def, value) ??
      validateSessionPrWatchActionsSetting(value)
    );
  }
  return validateSettingValue(def, value);
}

/** Both restriction lists, for the membership test the write guard needs. */
const WORKSPACE_RESTRICTED_KEYS = new Set<string>([
  ...WORKSPACE_RESTRICTED_SETTING_KEYS,
  ...WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  ...BRAND_SETTINGS,
  SESSION_PR_WATCH_ACTIONS_KEY,
  ...AUTOFIX_PR_OPERATOR_SETTING_KEYS,
]);

const WORKSPACE_TIGHTEN_ONLY_KEYS = new Set<string>(
  WORKSPACE_TIGHTEN_ONLY_SETTINGS.map(
    ({ section, key }) => `${section}.${key}`,
  ),
);

/**
 * Refuse a workspace-scope write of a setting the merge strips anyway.
 *
 * R8-1: `stripWorkspaceRestrictedSettings` drops these before every merge, so
 * persisting one at workspace scope writes a committable dead entry into the
 * repo's `.qwen/settings.json` and answers 200 + `requiresRestart: true` while
 * the feature never turns on — GET then reports `workspace: true` beside
 * `effective: false`, and the warnings channel carries only `corrupted`, so the
 * client never learns the write was inert. `tools.workflowsEnabled` is the
 * first restricted key with `showInDialog: true`, which is what puts it in
 * `getAllowedKeys()` and made this reachable. The TUI dialog already filters
 * these; this is the same trap one layer over.
 *
 * User scope is untouched — that scope honors the key.
 *
 * Returns true when the request was answered and the caller must stop.
 */
function rejectWorkspaceRestrictedWrite(
  res: Response,
  scope: string,
  key: string,
): boolean {
  if (scope !== 'workspace') return false;
  if (WORKSPACE_RESTRICTED_KEYS.has(key) || isAutofixPrRestrictedKey(key)) {
    res.status(400).json({
      error: `Setting "${key}" is not honored from workspace scope; set it at user scope instead`,
      code: 'workspace_restricted_setting',
    });
    return true;
  }
  return false;
}

/**
 * Decides a workspace-scope tighten-only write.
 *
 * `looser` is refused: the merge strips it, so accepting one persists a
 * committable dead key while GET serves `workspace: false` beside
 * `effective: true`.
 *
 * `same` and `system-sets` both mean the merge already strips the workspace
 * value. If the workspace stores an override, the write is a *clear*: the key
 * must be deleted, because persisting the incoming value would leave a dead
 * key the merge keeps stripping and the panel keeps badging. Deleting an
 * already-stripped override loosens nothing, so this is also the only way to
 * remove an override that System later made dead. With no stored override the
 * write is a no-op and is refused for the same dead-key reason.
 */
function decideWorkspaceTightenOnlyWrite(
  res: Response,
  scope: string,
  key: string,
  value: unknown,
  workspaceCwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  workspaceTrusted: boolean,
  routeLabel: string,
): 'allow' | 'clear' | 'reject' {
  if (scope !== 'workspace') return 'allow';
  if (!WORKSPACE_TIGHTEN_ONLY_KEYS.has(key)) return 'allow';
  let loaded: ReturnType<typeof readSettingsSnapshot>;
  try {
    // Snapshot read keeps a refused write non-destructive (no corruption
    // rewrite or `.corrupted` backup), evaluates ${VAR} against the runtime's
    // environment to match GET, and keeps load failures inside the route's
    // JSON error contract.
    loaded = readSettingsSnapshot(workspaceCwd, {
      environment,
      workspaceTrusted,
      tolerateUnsupportedVersion: true,
    });
  } catch (error) {
    writeStderrLine(
      `qwen serve: ${routeLabel} failed to load settings for tighten-only check: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    res.status(500).json({
      error: 'Failed to load settings',
      code: 'internal_error',
    });
    return 'reject';
  }
  const verdict = workspaceTightenOnlyVerdict(key, value, {
    system: loaded.system.settings,
    systemDefaults: loaded.systemDefaults.settings,
    user: loaded.user.settings,
  });
  if (!verdict || verdict.kept) return 'allow';
  if (verdict.reason === 'same' || verdict.reason === 'system-sets') {
    const section = key.slice(0, key.lastIndexOf('.'));
    const leaf = key.slice(key.lastIndexOf('.') + 1);
    const stored = (loaded.workspace.settings as Record<string, unknown>)[
      section
    ] as Record<string, unknown> | undefined;
    if (stored && Object.prototype.hasOwnProperty.call(stored, leaf)) {
      return 'clear';
    }
  }
  const reason =
    verdict.reason === 'system-sets'
      ? 'System scope settings also set it'
      : verdict.reason === 'looser'
        ? `it would loosen the ${verdict.against} value`
        : 'it would not make the setting stricter and no workspace override exists to clear';
  res.status(400).json({
    error: `Setting "${key}" is tighten-only at workspace scope: ${reason}. A workspace may only make this setting stricter.`,
    code: 'workspace_tighten_only_setting',
  });
  return 'reject';
}

/** Keys the daemon may serve to Web Shell clients; exported for tests. */
export function getAllowedKeys(
  includeLiveVoice = false,
  includeDictation = true,
): Set<string> {
  const keys = new Set(
    getDialogSettingKeys().filter(
      (k) => !TUI_ONLY_SETTINGS.has(k) && !SECURITY_SENSITIVE_SETTINGS.has(k),
    ),
  );
  for (const key of WEB_SHELL_SETTINGS) {
    keys.add(key);
  }
  if (!includeDictation) {
    for (const key of DICTATION_SETTINGS) keys.delete(key);
  }
  if (includeLiveVoice) {
    for (const key of LIVE_WEB_SHELL_SETTINGS) keys.add(key);
  }
  return keys;
}

/**
 * Builds the GET settings payload from a non-destructive snapshot.
 *
 * Unlike `loadSettings`, `readSettingsSnapshot` never repairs a malformed file
 * or writes a `.corrupted` backup, so malformed settings throw and the GET
 * route answers `500` (`code: 'internal_error'`) rather than silently
 * recovering and emitting `warnings: [{ type: 'corrupted' }]`. The optional
 * `warnings` field stays on `SettingsResponse` for wire compatibility with
 * clients talking to older daemons.
 */
function buildSettingsResponse(
  boundWorkspace: string,
  keys: ReadonlySet<string>,
  environment: Readonly<NodeJS.ProcessEnv>,
  workspaceTrusted = true,
  policyEnvAvailable = true,
  qualified = false,
): SettingsResponse {
  const loaded = readSettingsSnapshot(boundWorkspace, {
    environment,
    workspaceTrusted,
    tolerateUnsupportedVersion: true,
  });
  // Operator-scope merge (System/SystemDefaults/User) without the workspace
  // layer, so a user-scope reset can honor System values even when a
  // workspace override exists.
  const operatorMerged = getOperatorTrustSettings(loaded) as Record<
    string,
    unknown
  >;
  const settings: SettingDescriptor[] = [];
  // Older clients render unknown rows but route their edits to the primary.
  const dictationSettings: SettingDescriptor[] = [];
  for (const key of keys) {
    const dictation = DICTATION_SETTINGS.has(key);
    if (dictation && qualified && loaded.workspaceSettingsActive === false)
      continue;
    const def = getSettingDefinition(key);
    if (!def) continue;
    if (isSessionPolicyKey(key) && !policyEnvAvailable) continue;
    if (dictation && (!workspaceTrusted || !policyEnvAvailable)) continue;
    if (isSessionModelPolicy(key)) {
      const options = policyOptions(loaded, key, environment);
      const validValues = new Set(options.map((option) => option.value));
      const normalizeSaved = (raw: unknown): string | undefined => {
        if (typeof raw !== 'string') return undefined;
        const normalized = raw.trim();
        if (!normalized) return undefined;
        return validValues.has(normalized) ? normalized : 'unavailable';
      };
      const user = normalizeSaved(
        getNestedProperty(loaded.user.settings as Record<string, unknown>, key),
      );
      const workspace = workspaceTrusted
        ? normalizeSaved(
            getNestedProperty(
              loaded.workspace.settings as Record<string, unknown>,
              key,
            ),
          )
        : undefined;
      const userEffective = user ?? 'default';
      const effective = workspace ?? userEffective;
      if (user === 'unavailable' || workspace === 'unavailable') {
        options.push({
          value: 'unavailable',
          label: 'Channel unavailable — select another',
        });
      }
      settings.push({
        key,
        type: 'enum',
        label: def.label,
        description: def.description,
        category: def.category,
        requiresRestart: false,
        default: def.default,
        options,
        writableScopes: ['workspace', 'user'],
        values: {
          effective,
          userEffective,
          ...(user !== undefined ? { user } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
        },
      });
      continue;
    }

    if (isSessionEffortPolicy(key)) {
      const options = optionsForWebShellSetting(key, def) ?? [];
      const validValues = new Set(options.map((option) => option.value));
      const normalizeSaved = (raw: unknown): string | undefined => {
        if (typeof raw !== 'string') return undefined;
        const normalized = raw.trim();
        return normalized && validValues.has(normalized)
          ? normalized
          : undefined;
      };
      const user = normalizeSaved(
        getNestedProperty(loaded.user.settings as Record<string, unknown>, key),
      );
      const workspace = workspaceTrusted
        ? normalizeSaved(
            getNestedProperty(
              loaded.workspace.settings as Record<string, unknown>,
              key,
            ),
          )
        : undefined;
      const userEffective = user ?? 'default';
      const effective = workspace ?? userEffective;
      settings.push({
        key,
        type: 'enum',
        label: def.label,
        description: def.description,
        category: def.category,
        requiresRestart: false,
        default: def.default,
        options,
        writableScopes: ['workspace', 'user'],
        values: {
          effective,
          userEffective,
          ...(user !== undefined ? { user } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
        },
      });
      continue;
    }

    const mergedEffective = getNestedProperty(
      loaded.merged as Record<string, unknown>,
      key,
    );
    const userVal = getNestedProperty(
      loaded.user.settings as Record<string, unknown>,
      key,
    );
    const wsVal = getNestedProperty(
      loaded.workspace.settings as Record<string, unknown>,
      key,
    );

    // Aux-model selectors persist as `authType:id\0baseUrl`; the suffix can
    // embed userinfo credentials, so the served value is the scrubbed one.
    const publicValue = (value: unknown) =>
      key === 'mcpServers'
        ? redactMcpServersSetting(value)
        : typeof value === 'string' && isAuxModelSelectorSettingKey(key)
          ? publicAuxModelSelectorValue(value)
          : value;
    // The schema leaves this default undefined so nothing is persisted; hosts
    // still need the documented trigger (85%) to display and to reset to.
    const defaultValue =
      key === 'context.autoCompactThreshold' ? DEFAULT_PCT : def.default;
    const isUserOnlyEffective =
      LIVE_MANAGED_SETTINGS.has(key) ||
      key === 'autofixPr' ||
      key.startsWith('autofixPr.');
    const effective = isUserOnlyEffective
      ? (userVal ?? defaultValue)
      : (mergedEffective ?? defaultValue);
    const operatorVal = getNestedProperty(operatorMerged, key);
    const userLevelEffective = isUserOnlyEffective
      ? (userVal ?? defaultValue)
      : (operatorVal ?? defaultValue);
    const values: SettingDescriptor['values'] = {
      effective: publicValue(effective),
      userEffective: publicValue(userLevelEffective),
    };
    if (userVal !== undefined) values.user = publicValue(userVal);
    if (wsVal !== undefined && !LIVE_MANAGED_SETTINGS.has(key)) {
      values.workspace = publicValue(wsVal);
    }

    // `general.outputLanguage` declares no schema options, but hosts render a
    // combobox, so it ships the supported language names as suggestions.
    const options = optionsForWebShellSetting(key, def);

    const scopePolicy: SettingDescriptor['scopePolicy'] =
      WORKSPACE_RESTRICTED_KEYS.has(key)
        ? 'user-only'
        : WORKSPACE_TIGHTEN_ONLY_KEYS.has(key)
          ? 'tighten-only'
          : undefined;
    const writableScopes: ReadonlyArray<'workspace' | 'user'> =
      key === 'general.outputLanguage' || (qualified && dictation)
        ? ['workspace']
        : LIVE_MANAGED_SETTINGS.has(key) || SECURITY_SENSITIVE_SETTINGS.has(key)
          ? []
          : WORKSPACE_RESTRICTED_KEYS.has(key) ||
              (dictation && loaded.workspaceSettingsActive === false)
            ? ['user']
            : ['workspace', 'user'];

    (dictation ? dictationSettings : settings).push({
      key,
      type: def.type,
      label: def.label,
      category: dictation ? 'Model' : def.category,
      ...(def.description ? { description: def.description } : {}),
      requiresRestart: key !== 'general.outputLanguage' && def.requiresRestart,
      ...(scopePolicy ? { scopePolicy } : {}),
      ...(def.minimum !== undefined ? { minimum: def.minimum } : {}),
      ...(def.maximum !== undefined ? { maximum: def.maximum } : {}),
      default: defaultValue,
      ...(def.unsetToggleValue !== undefined
        ? { unsetToggleValue: def.unsetToggleValue }
        : {}),
      ...(options?.length ? { options } : {}),
      writableScopes,
      values:
        key === 'ui.brand.name' || key === 'ui.brand.logoPath'
          ? brandSettingValues(loaded, key)
          : values,
    });
  }

  const fastModelDiagnostic = diagnoseFastModelSetting({
    fastModel: (loaded.merged as Record<string, unknown>)['fastModel'],
    settings: loaded.merged,
    environment,
  });

  return {
    v: 1,
    settings,
    ...(dictationSettings.length ? { dictationSettings } : {}),
    ...(fastModelDiagnostic ? { fastModelDiagnostic } : {}),
  };
}

const SCOPE_MAP: Record<string, SettingScope> = {
  user: SettingScope.User,
  workspace: SettingScope.Workspace,
};

/**
 * A settings write refused by the managed model policy (issue #12805). The
 * HTTP handlers answer it as a 400 carrying the message — it is an
 * operator-actionable refusal, not a persistence failure.
 */
export class SettingWritePolicyError extends Error {}

function sendSettingWritePolicyError(res: Response, err: unknown): boolean {
  if (!(err instanceof SettingWritePolicyError)) return false;
  res.status(400).json({ error: err.message, code: 'invalid_value' });
  return true;
}

export function prepareSettingWrites(
  workspace: string,
  scope: SettingScope,
  key: string,
  value: unknown,
  mcpServerMutation?: McpServerSettingMutation,
  workspaceTrusted = true,
): {
  persistedValue: unknown;
  publicValue: unknown;
  companionWriteFactory?: (fresh: LoadedSettings) => WorkspaceSettingsWrite[];
} {
  if (key === 'general.voice.language' && typeof value === 'string') {
    return { persistedValue: value.trim(), publicValue: value.trim() };
  }
  if (key !== 'mcpServers') {
    // Managed endpoint allowlist (issue #12805): the Web Shell can write
    // back an advisor/image selector the daemon model listing emitted — that
    // listing reads raw scopes, so a policy-excluded model is offerable in
    // every selector form (endpoint-qualified, empty suffix, bare). Judge the
    // selector, not its suffix shape: refuse an off-list endpoint suffix,
    // and refuse a selector whose model the registry dropped with no
    // registered route left — the same predicate the next CLI start uses to
    // refuse it. Endpoint-less values for registered (or exempt built-in)
    // models still persist. The policy is read first and the registry is
    // built only when one is in force: with no allowlist the write never
    // needed the registry, and building one validates the whole
    // modelProviders config, so an unrelated invalid entry would turn a
    // valid write into an opaque server error (issue #12805).
    if (
      (key === 'advisorModel' || key === 'imageModel') &&
      typeof value === 'string' &&
      value.trim() !== ''
    ) {
      const loaded = loadSettings(workspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: !workspaceTrusted,
        workspaceTrusted,
      });
      const policy = loaded.merged.model?.allowedBaseUrls;
      if (policy !== undefined) {
        const models = new ModelsConfig({
          modelProvidersConfig: loaded.merged.modelProviders,
          providerProtocolConfig: loaded.merged.providerProtocol,
          ...readModelPolicyOptions(loaded),
          // The registry's allowlist judge needs the env baseUrl layer,
          // exactly as a session's Config hands it over (issue #12805).
          env: process.env,
        });
        const endpointIndex = value.indexOf('\0');
        const suffix = endpointIndex < 0 ? '' : value.slice(endpointIndex + 1);
        if (suffix && !isBaseUrlAllowed(suffix, policy)) {
          throw new SettingWritePolicyError(
            `${key} endpoint is not in the managed allowlist 'model.allowedBaseUrls'; choose a model on an allowed endpoint or ask the operator to add it to the allowlist.`,
          );
        }
        const dropped = findUnregisteredAllowlistDrop(models, value, {
          fastModel: loaded.merged.fastModel,
        });
        if (dropped) {
          throw new SettingWritePolicyError(
            `${key} model '${dropped.id}' was excluded from the model registry by the managed allowlist 'model.allowedBaseUrls'; choose a model on an allowed endpoint or ask the operator to allow its endpoint.`,
          );
        }
      }
    }
    const { persistedValue: resolvedPersistedValue, companionWriteFactory } =
      resolveAuxModelSettingWrites({
        workspace,
        scope,
        key,
        value:
          key === 'general.outputLanguage' && typeof value === 'string'
            ? resolveOutputLanguageOrPreserveAuto(value.trim())
            : value,
        workspaceTrusted,
      });
    const persistedValue =
      key === SESSION_PR_WATCH_ACTIONS_KEY
        ? normalizeSessionPrWatchActionsSetting(resolvedPersistedValue)
        : resolvedPersistedValue;
    return {
      persistedValue,
      // Aux-model selectors persist with their endpoint suffix (runtime
      // routing resolves against it), but the value answered to and
      // broadcast to clients must not carry userinfo credentials.
      publicValue:
        typeof persistedValue === 'string' && isAuxModelSelectorSettingKey(key)
          ? publicAuxModelSelectorValue(persistedValue)
          : persistedValue,
      ...(companionWriteFactory ? { companionWriteFactory } : {}),
    };
  }
  const existing =
    loadSettings(workspace, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !workspaceTrusted,
      workspaceTrusted,
    }).forScope(scope).settings.mcpServers ?? {};
  let nextValue = value;
  if (mcpServerMutation) {
    const servers = { ...existing };
    if (mcpServerMutation.operation === 'set') {
      servers[mcpServerMutation.name] = value as (typeof servers)[string];
    } else {
      delete servers[mcpServerMutation.name];
    }
    nextValue = servers;
  }
  const persistedValue = restoreRedactedMcpServersSetting(nextValue, existing);
  return {
    persistedValue,
    publicValue: redactMcpServersSetting(persistedValue),
  };
}

export function prepareSettingWrite(
  workspace: string,
  scope: SettingScope,
  key: string,
  value: unknown,
  mcpServerMutation?: McpServerSettingMutation,
  workspaceTrusted = true,
): { persistedValue: unknown; publicValue: unknown } {
  const { persistedValue, publicValue } = prepareSettingWrites(
    workspace,
    scope,
    key,
    value,
    mcpServerMutation,
    workspaceTrusted,
  );
  return { persistedValue, publicValue };
}

function parseMcpServerMutation(
  key: string,
  value: unknown,
): McpServerSettingMutation | undefined {
  if (value === undefined) return undefined;
  if (key !== 'mcpServers' || typeof value !== 'object' || value === null) {
    throw new Error('mcpServerMutation is only valid for mcpServers');
  }
  const operation = (value as Record<string, unknown>)['operation'];
  const name = (value as Record<string, unknown>)['name'];
  if (
    (operation !== 'set' && operation !== 'remove') ||
    typeof name !== 'string' ||
    !name.trim()
  ) {
    throw new Error('mcpServerMutation requires a valid operation and name');
  }
  return { operation, name };
}

// Shared by the primary and workspace-qualified mutation handlers: both SDK
// clients send the same DELETE contract, so target resolution lives in one
// place. In unset mode each field is read from a body own-property when
// present, otherwise from the query, so a mixed body/query DELETE behaves
// identically on both routes; set mode reads scope, key and value from the
// body only. A present-but-null value is returned as-is and refused
// downstream.
function parseSettingMutationTarget(
  req: Request,
  body: Record<string, unknown>,
  mode: 'set' | 'unset',
) {
  const scope =
    mode === 'unset' && !Object.prototype.hasOwnProperty.call(body, 'scope')
      ? req.query['scope']
      : body['scope'];
  const key =
    mode === 'unset' && !Object.prototype.hasOwnProperty.call(body, 'key')
      ? req.query['key']
      : body['key'];
  const value = mode === 'set' ? body['value'] : undefined;
  return { scope, key, value };
}

export function needsMcpServerMutationLock(
  mcpServerMutation: McpServerSettingMutation | undefined,
  mode: 'set' | 'unset',
  key: string,
): boolean {
  return (
    mcpServerMutation !== undefined ||
    (mode === 'unset' && key === 'mcpServers')
  );
}

function settingUpdateResponse(params: {
  key: string;
  scope: DaemonSettingUpdateResult['scope'];
  mode: 'set' | 'unset';
  publicValue: unknown;
  def: SettingDefinition;
  generatedUiReload?: {
    requiresRestart: boolean;
    restartCheckCoversAllWorkspaces?: boolean;
  };
  liveSyncFailed: boolean;
}): DaemonSettingUpdateResult {
  const {
    key,
    scope,
    mode,
    publicValue,
    def,
    generatedUiReload,
    liveSyncFailed,
  } = params;
  return {
    key,
    scope,
    ...(mode === 'unset' ? { unset: true } : { value: publicValue }),
    requiresRestart:
      (key !== 'general.outputLanguage' &&
        (generatedUiReload?.requiresRestart ?? def.requiresRestart)) ||
      liveSyncFailed,
    restartCheckCoversAllWorkspaces:
      generatedUiReload?.restartCheckCoversAllWorkspaces,
  };
}

async function persistSettingWithCompanions(params: {
  workspace: string;
  environment: Readonly<NodeJS.ProcessEnv>;
  scope: SettingScope;
  key: string;
  value: unknown;
  companionWriteFactory?: (fresh: LoadedSettings) => WorkspaceSettingsWrite[];
  persistSetting: WorkspaceSettingsRouteDeps['persistSetting'];
  persistSettings?: WorkspaceSettingsRouteDeps['persistSettings'];
  assertGenerationOpen?: () => void;
}): Promise<void> {
  const {
    workspace,
    scope,
    key,
    value,
    companionWriteFactory,
    persistSetting,
    persistSettings,
    assertGenerationOpen,
  } = params;
  if (DICTATION_SETTINGS.has(key)) {
    if (!persistSettings) throw new Error('Dictation settings unavailable');
    const { environment } = params;
    await persistSettings(
      workspace,
      (fresh) => {
        if (
          scope === SettingScope.Workspace &&
          (fresh.workspaceSettingsActive === false || fresh.isTrusted === false)
        ) {
          throw new WorkspaceVoiceError(
            403,
            'workspace_settings_unavailable',
            'Workspace settings cannot be edited',
          );
        }
        if (key === 'general.voice.enabled' && value === true) {
          // A workspace-only provider must not authorize global dictation.
          const settings =
            scope === SettingScope.User
              ? readSettingsSnapshot(workspace, {
                  environment,
                  workspaceTrusted: false,
                })
              : fresh;
          validateWorkspaceVoiceState(
            settings,
            { enabled: true },
            { env: environment },
          );
        }
        return [{ scope, key, value }];
      },
      assertGenerationOpen,
      environment,
    );
    return;
  }
  if (companionWriteFactory) {
    if (!persistSettings) {
      throw new Error(
        'persistSettings is required for companion settings writes',
      );
    }
    await persistSettings(
      workspace,
      (fresh) => [...companionWriteFactory(fresh), { scope, key, value }],
      assertGenerationOpen,
    );
    return;
  }
  if (assertGenerationOpen) {
    await persistSetting(workspace, scope, key, value, assertGenerationOpen);
  } else {
    await persistSetting(workspace, scope, key, value);
  }
}

export async function withMcpServerMutationLock<T>(
  workspace: string,
  scope: SettingScope,
  operation: () => Promise<T>,
): Promise<T> {
  const key = `${workspace}\0${scope}`;
  const previous = mcpServerMutationQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  mcpServerMutationQueues.set(key, tail);
  try {
    return await run;
  } finally {
    if (mcpServerMutationQueues.get(key) === tail) {
      mcpServerMutationQueues.delete(key);
    }
  }
}

// The daemon-side settings lock serializes the disk persist only; it is
// released before these routes sample the post-write effective value and
// push it to live sessions. Two concurrent Session Workflow writes could
// then read back each other's state and push out of persist order, leaving
// live sessions on a gate value that contradicts the file. Chain the whole
// persist → readback → push critical section per workspace so each push
// reflects its own write and pushes land in persist order. This nests
// inside (never around) the daemon lock via persistSetting, so there is no
// lock-ordering cycle. Same promise-chain pattern as
// withMcpServerMutationLock above.
const sessionWorkflowWriteQueues = new Map<string, Promise<void>>();
export async function withSessionWorkflowWriteLock<T>(
  workspace: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous =
    sessionWorkflowWriteQueues.get(workspace) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  sessionWorkflowWriteQueues.set(workspace, tail);
  try {
    return await run;
  } finally {
    if (sessionWorkflowWriteQueues.get(workspace) === tail) {
      sessionWorkflowWriteQueues.delete(workspace);
    }
  }
}

interface GeneratedUiRuntime {
  bridge: Pick<
    AcpSessionBridge,
    | 'invokeWorkspaceCommand'
    | 'sessionCount'
    | 'getWorkspaceRuntimeLifecycleSnapshot'
  >;
  workspaceCwd: string;
}

/**
 * Applies a written `experimental.generatedUi` to the live sessions of each
 * runtime before observers hear of the change, so their re-read sees the new
 * status. Returns whether a session must be recreated for the value to take
 * effect: one that started without the feature, or one on a runtime that
 * could not apply it (logged). A runtime with no live sessions has nothing
 * to apply.
 */
async function reloadLiveGeneratedUi(
  runtimes: readonly GeneratedUiRuntime[],
  listAllRuntimes?: () => readonly GeneratedUiRuntime[],
): Promise<{
  requiresRestart: boolean;
  restartCheckCoversAllWorkspaces?: boolean;
}> {
  const restart = await Promise.all(
    runtimes.map(async ({ bridge, workspaceCwd }) => {
      try {
        const result = (await bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceReload,
          { cwd: workspaceCwd, generatedUiOnly: true },
        )) as WorkspaceGeneratedUiReloadResult;
        return result?.restartRequired === true;
      } catch (err) {
        if (err instanceof SessionNotFoundError) return false;
        writeStderrLine(
          `qwen serve: Generated UI setting push to ${workspaceCwd} failed: ${errorMessage(err)}`,
        );
        return true;
      }
    }),
  );
  const requiresRestart = restart.includes(true);
  const restartCheckCoversAllWorkspaces =
    !requiresRestart &&
    listAllRuntimes?.().every(
      (runtime) =>
        runtimes.some(
          (target) =>
            target.bridge === runtime.bridge &&
            target.workspaceCwd === runtime.workspaceCwd,
        ) ||
        (runtime.bridge.sessionCount === 0 &&
          runtime.bridge.getWorkspaceRuntimeLifecycleSnapshot?.().activeWork !==
            true),
    );
  return {
    requiresRestart,
    ...(restartCheckCoversAllWorkspaces && { restartCheckCoversAllWorkspaces }),
  };
}

export interface WorkspaceSettingsRouteDeps {
  boundWorkspace: string;
  env: Readonly<NodeJS.ProcessEnv>;
  isWorkspaceTrusted?: () => boolean;
  workspaceRegistry: WorkspaceRegistry;
  /** Whether the primary runtime exposes an effective env for policy rows. */
  policyEnvAvailable?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  persistSetting: (
    workspace: string,
    scope: SettingScope,
    key: string,
    value: unknown,
    assertGenerationOpen?: () => void,
  ) => Promise<void>;
  persistSettings?: (
    workspace: string,
    writes: WorkspaceSettingsWrites,
    assertGenerationOpen?: () => void,
    snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
  ) => Promise<void>;
  syncAuxModel?: (
    scope: SettingScope,
    key: string,
    routeLabel: string,
  ) => Promise<{ status: 'applied' | 'deferred' | 'failed' }>;
  updateSessionWorkflow: (enabled: boolean) => Promise<unknown>;
  /**
   * Fan a user-scope Session Workflow write out to the non-primary workspace
   * runtimes. A user-scope write persists to the global user file and flips
   * the effective gate for every workspace, but `updateSessionWorkflow` only
   * reaches the primary bridge; each sibling runtime owns its own bridge and
   * would otherwise keep deriving the stale gate. Best-effort by contract:
   * implementations must not throw for an unreachable sibling.
   */
  updateSiblingSessionWorkflows?: () => Promise<void | {
    requiresRestart?: boolean;
  }>;
  /** The runtimes a Generated UI setting write reaches; none over SSH. */
  generatedUiRuntimes?: (userScope: boolean) => readonly GeneratedUiRuntime[];
  broadcastSettingsChanged: (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
  ) => void;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  includeLiveVoice?: boolean;
}

// A user-scoped write can be shadowed by a workspace-scoped value (workspace
// wins the merge), so live sessions must follow the post-write effective value
// rather than the raw value that was just written.
export function readEffectiveSessionWorkflow(
  boundWorkspace: string,
  workspaceTrusted: boolean,
): boolean {
  const loaded = loadSettings(boundWorkspace, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !workspaceTrusted,
    workspaceTrusted,
  });
  return (
    getNestedProperty(
      loaded.merged as Record<string, unknown>,
      'experimental.sessionWorkflow',
    ) === true
  );
}

async function updateLiveSessionWorkflow(
  update: (enabled: boolean) => Promise<unknown>,
  enabled: boolean,
  workspace: string,
  res: Response,
): Promise<'ok' | 'requires_restart' | 'failed'> {
  try {
    await update(enabled);
    return 'ok';
  } catch (err) {
    if (err instanceof SessionNotFoundError) return 'ok';
    if (isAcpMethodNotFoundError(err)) return 'requires_restart';
    writeStderrLine(
      `qwen serve: failed to update the live Session Workflow setting for ${workspace}: ${err instanceof Error ? err.message : String(err)}`,
    );
    res.status(500).json({
      error: 'Failed to update the live Session Workflow setting',
      code: 'runtime_update_error',
    });
    return 'failed';
  }
}

/**
 * Outcome of a settings write that may include a live Session Workflow push,
 * split so the caller can decide whether change notifications must still go
 * out:
 * - 'ok': persist (and the live push, when applicable) succeeded; the caller
 *   sends the 200 and the change notification.
 * - 'ok_requires_restart': persist succeeded, and the live push rejected with
 *   JSON-RPC -32601 (unsupported by the engine); the caller sends 200 with
 *   `requiresRestart: true` and broadcasts the change notification.
 * - 'unchanged_failure': the request failed before the on-disk value changed
 *   (persist error, or the runtime generation closed around the persist); an
 *   error response was already sent and no change notification may go out.
 * - 'disk_changed_push_failed': the on-disk value changed but the live push
 *   failed afterwards (e.g. bridge channel closed, push timeout). An error
 *   response was already sent to the requester, but the file DID change, so
 *   observers must still receive the change notification instead of staying
 *   stale until daemon restart.
 */
type SettingsWriteOutcome =
  | 'ok'
  | 'ok_requires_restart'
  | 'unchanged_failure'
  | 'disk_changed_push_failed';

export function registerWorkspaceSettingsRoutes(
  app: Application,
  deps: WorkspaceSettingsRouteDeps,
): void {
  const {
    boundWorkspace,
    mutate,
    safeBody,
    persistSetting,
    broadcastSettingsChanged,
    parseAndValidateClientId,
  } = deps;

  const allowedKeys = getAllowedKeys(
    deps.includeLiveVoice === true,
    !!deps.persistSettings,
  );

  app.get('/workspace/settings', (_req: Request, res: Response) => {
    try {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      assertGenerationOpen();
      const response = buildSettingsResponse(
        boundWorkspace,
        allowedKeys,
        deps.env,
        deps.isWorkspaceTrusted?.() ?? true,
        deps.policyEnvAvailable?.() ?? true,
      );
      res.status(200).json(response);
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      writeStderrLine(
        `qwen serve: GET /workspace/settings error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to load settings',
        code: 'internal_error',
      });
    }
  });

  const handlePrimaryMutation = async (
    req: Request,
    res: Response,
    mode: 'set' | 'unset',
  ) => {
    const routeLabel =
      mode === 'unset'
        ? 'DELETE /workspace/settings'
        : 'POST /workspace/settings';
    const assertGenerationOpen =
      deps.captureGenerationAssertion?.() ?? (() => {});
    const body = safeBody(req);
    const { scope, key, value } = parseSettingMutationTarget(req, body, mode);
    let mcpServerMutation: McpServerSettingMutation | undefined;
    if (mode === 'set') {
      try {
        mcpServerMutation = parseMcpServerMutation(
          typeof key === 'string' ? key : '',
          body['mcpServerMutation'],
        );
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'invalid_mcp_server_mutation',
        });
        return;
      }
    }

    if (!isWriteScope(VALID_WRITE_SCOPES, scope)) {
      res.status(400).json({
        error: `scope must be one of: ${[...VALID_WRITE_SCOPES].join(', ')}`,
        code: 'invalid_scope',
      });
      return;
    }

    if (
      (scope === 'workspace' ||
        (typeof key === 'string' && DICTATION_SETTINGS.has(key))) &&
      deps.isWorkspaceTrusted?.() === false
    ) {
      res.status(403).json({
        error: 'Workspace is not trusted.',
        code: 'untrusted_workspace',
      });
      return;
    }

    if (typeof key !== 'string' || !key) {
      res.status(400).json({
        error: 'key is required and must be a string',
        code: 'invalid_key',
      });
      return;
    }

    if (
      isAutofixPrRestrictedKey(key) &&
      rejectWorkspaceRestrictedWrite(res, scope, key)
    )
      return;

    if (
      !allowedKeys.has(key) ||
      (key === 'general.outputLanguage' && scope !== 'workspace')
    ) {
      res.status(400).json({
        error: `Setting "${key}" is not modifiable via this API`,
        code: 'disallowed_key',
      });
      return;
    }

    if (rejectWorkspaceRestrictedWrite(res, scope, key)) return;

    if (LIVE_MANAGED_SETTINGS.has(key)) {
      res.status(400).json({
        error: `Setting "${key}" must be changed through the Live setup API`,
        code: 'live_managed_setting',
      });
      return;
    }

    if (mode === 'set' && (value === undefined || value === null)) {
      res.status(400).json({
        error: 'value is required',
        code: 'missing_value',
      });
      return;
    }

    const def = getSettingDefinition(key);
    if (!def) {
      res.status(400).json({
        error: `Unknown setting: ${key}`,
        code: 'unknown_key',
      });
      return;
    }

    if (mode === 'set') {
      const validationError =
        key === 'ui.allowedApprovalModes'
          ? Array.isArray(value) &&
            value.every((item) => def.items?.enum?.includes(item)) &&
            new Set(value).size === value.length
            ? undefined
            : 'Expected a list of distinct Web Shell approval modes'
          : isAutofixPrOperatorSettingKey(key)
            ? validateAutofixPrSettingValue(key, value)
            : (validateWebShellSettingValue(key, def, value) ??
              validateBrandSetting(key, value, deps.env));
      if (validationError) {
        res.status(400).json({
          error: validationError,
          code: 'invalid_value',
        });
        return;
      }
    }

    if (
      ((isSessionPolicyKey(key) || DICTATION_SETTINGS.has(key)) &&
        deps.policyEnvAvailable?.() === false) ||
      !validPolicyWrite(
        boundWorkspace,
        deps.env,
        key,
        scope,
        mode === 'set' ? value : undefined,
        deps.isWorkspaceTrusted?.() ?? true,
      )
    ) {
      res.status(400).json({
        error: isSessionEffortPolicy(key)
          ? 'Session effort policy is unavailable for this workspace.'
          : 'Choose an available model in settings.',
        code: 'invalid_value',
      });
      return;
    }
    const tightenOnlyWrite =
      mode === 'set'
        ? decideWorkspaceTightenOnlyWrite(
            res,
            scope,
            key,
            value,
            boundWorkspace,
            deps.env,
            deps.isWorkspaceTrusted?.() ?? true,
            routeLabel,
          )
        : 'allow';
    if (tightenOnlyWrite === 'reject') return;
    // A tighten-only 'clear' deletes the workspace override through the same
    // path an explicit unset uses, instead of persisting an inert default.
    const effectiveMode = tightenOnlyWrite === 'clear' ? 'unset' : mode;

    const clientId = parseAndValidateClientId(req, res);
    if (clientId === null) return;

    const settingScope = SCOPE_MAP[scope];
    if (!settingScope) {
      res.status(400).json({
        error: `scope must be one of: ${[...VALID_WRITE_SCOPES].join(', ')}`,
        code: 'invalid_scope',
      });
      return;
    }
    let publicValue: unknown = value;
    const persistAndPushSessionWorkflow =
      async (): Promise<SettingsWriteOutcome> => {
        try {
          const persist = async () => {
            let persistedValue: unknown;
            let companionWriteFactory:
              | ((fresh: LoadedSettings) => WorkspaceSettingsWrite[])
              | undefined;
            if (effectiveMode === 'set') {
              const prepared = prepareSettingWrites(
                boundWorkspace,
                settingScope,
                key,
                value,
                mcpServerMutation,
                deps.isWorkspaceTrusted?.() ?? true,
              );
              publicValue = prepared.publicValue;
              persistedValue = prepared.persistedValue;
              companionWriteFactory = prepared.companionWriteFactory;
            } else {
              publicValue = undefined;
              persistedValue = undefined;
            }
            await persistSettingWithCompanions({
              workspace: boundWorkspace,
              environment: deps.env,
              scope: settingScope,
              key,
              value: persistedValue,
              companionWriteFactory,
              persistSetting,
              persistSettings: deps.persistSettings,
              ...(deps.captureGenerationAssertion
                ? { assertGenerationOpen }
                : {}),
            });
          };
          if (needsMcpServerMutationLock(mcpServerMutation, mode, key)) {
            await withMcpServerMutationLock(
              boundWorkspace,
              settingScope,
              persist,
            );
          } else {
            await persist();
          }
        } catch (err) {
          const cause =
            err instanceof WorkspaceSettingsPartialPersistError
              ? err.cause
              : err;
          if (sendGenerationClosedError(res, cause)) return 'unchanged_failure';
          if (sendSettingWritePolicyError(res, cause)) {
            return 'unchanged_failure';
          }
          if (DICTATION_SETTINGS.has(key) && sendVoiceError(res, cause)) {
            return 'unchanged_failure';
          }
          writeStderrLine(
            `qwen serve: ${routeLabel} persist error (key=${key}, scope=${scope}, workspace=${boundWorkspace}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          if (err instanceof WorkspaceLanguageConflict) {
            res
              .status(409)
              .json({ error: err.message, code: 'output_language_conflict' });
          } else {
            res.status(500).json({
              error: 'Failed to persist setting',
              code: 'persist_error',
            });
          }
          return 'unchanged_failure';
        }

        try {
          assertGenerationOpen();
        } catch (err) {
          if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
          throw err;
        }
        if (key === 'experimental.sessionWorkflow') {
          const livePushOutcome = await updateLiveSessionWorkflow(
            deps.updateSessionWorkflow,
            readEffectiveSessionWorkflow(
              boundWorkspace,
              deps.isWorkspaceTrusted?.() ?? true,
            ),
            boundWorkspace,
            res,
          );
          // A user-scope write lands in the global user file, so the gate
          // flips for every workspace on the host; the primary push above
          // only reached the primary bridge. Fan the re-derivation out to
          // the sibling runtimes (best-effort, non-throwing by contract).
          // A workspace-scope write only touched this workspace's file, so
          // siblings keep their own value and need no push.
          let siblingRequiresRestart = false;
          if (settingScope === SettingScope.User) {
            const siblingOutcome = await deps.updateSiblingSessionWorkflows?.();
            siblingRequiresRestart = siblingOutcome?.requiresRestart === true;
          }
          if (livePushOutcome === 'failed') {
            // The persist above already changed the file; only the live
            // push failed. The caller must still emit the change
            // notification so observers converge on the new disk value.
            return 'disk_changed_push_failed';
          }
          try {
            assertGenerationOpen();
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            throw err;
          }
          if (
            livePushOutcome === 'requires_restart' ||
            siblingRequiresRestart
          ) {
            return 'ok_requires_restart';
          }
        }
        return 'ok';
      };
    // Session Workflow writes serialize the whole persist → readback →
    // push sequence; other keys keep the plain (persist-only) path.
    const writeOutcome: SettingsWriteOutcome =
      key === 'experimental.sessionWorkflow'
        ? await withSessionWorkflowWriteLock(
            boundWorkspace,
            persistAndPushSessionWorkflow,
          )
        : await persistAndPushSessionWorkflow();
    if (writeOutcome === 'unchanged_failure') return;
    // Once pushed to live sessions, their answer replaces the schema's
    // restart flag, which still applies to writes from other clients.
    const { generatedUiRuntimes } = deps;
    const userScope = settingScope === SettingScope.User;
    const generatedUiReload =
      key === 'experimental.generatedUi' && generatedUiRuntimes
        ? await reloadLiveGeneratedUi(
            generatedUiRuntimes(userScope),
            userScope ? undefined : () => generatedUiRuntimes(true),
          )
        : undefined;
    // Broadcast whenever the on-disk value changed — including the
    // push-failed case, where the requester already received a 500 but
    // every other observer would otherwise stay stale (file says one thing,
    // their cached settings say another) until the next write or restart.
    try {
      broadcastSettingsChanged(key, publicValue, scope, clientId);
    } catch (err) {
      writeStderrLine(
        `qwen serve: ${routeLabel} broadcast error (key=${key}, scope=${scope}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (writeOutcome === 'disk_changed_push_failed') return;

    let liveSyncFailed =
      key === 'general.outputLanguage' ||
      writeOutcome === 'ok_requires_restart';
    if (
      key === 'general.outputLanguage' ||
      (key === 'general.language' && effectiveMode === 'unset')
    ) {
      const workspaceLanguage = readEffectiveUiLanguage(
        boundWorkspace,
        deps.isWorkspaceTrusted?.() ?? true,
      );
      // A user-scope reset falls back to the user/default language; workspace
      // overrides still apply to each runtime individually below.
      const daemonLanguage =
        settingScope === SettingScope.User
          ? readEffectiveUiLanguage(boundWorkspace, false)
          : workspaceLanguage;
      if (workspaceLanguage !== undefined && daemonLanguage !== undefined) {
        if (settingScope === SettingScope.User) {
          await syncUserLanguage({
            workspaceRegistry: deps.workspaceRegistry,
            language: daemonLanguage,
            resolveRuntimeLanguage: (runtime) =>
              runtime.workspaceCwd === boundWorkspace
                ? workspaceLanguage
                : readEffectiveUiLanguage(
                    runtime.workspaceCwd,
                    runtime.trusted,
                  ),
            syncOutputLanguage: false,
            clientId,
            logLabel: routeLabel,
          });
        } else {
          let primaryRuntime:
            | ReturnType<() => WorkspaceRegistry['primary']>
            | undefined;
          try {
            primaryRuntime = deps.workspaceRegistry.primary;
          } catch (error) {
            writeStderrLine(
              `qwen serve: ${routeLabel} skipped primary runtime language sync: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
          if (primaryRuntime) {
            const refresh = await syncWorkspaceRuntimeLanguage({
              runtime: primaryRuntime,
              outputOnly: key === 'general.outputLanguage',
              language: workspaceLanguage,
              clientId,
              logLabel: routeLabel,
            });
            liveSyncFailed = refresh.failed > 0;
          }
        }
        try {
          assertGenerationOpen();
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
    }

    if (LIVE_RELOAD_AUX_MODEL_KEYS.has(key)) {
      try {
        liveSyncFailed =
          !deps.syncAuxModel ||
          (await deps.syncAuxModel(settingScope, key, routeLabel)).status ===
            'failed';
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        liveSyncFailed = true;
      }
      try {
        assertGenerationOpen();
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        throw error;
      }
    }
    res.status(200).json(
      settingUpdateResponse({
        key,
        scope,
        mode: effectiveMode,
        publicValue,
        def,
        generatedUiReload,
        liveSyncFailed,
      }),
    );
  };

  app.post(
    '/workspace/settings',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      await handlePrimaryMutation(req, res, 'set');
    },
  );

  app.delete(
    '/workspace/settings',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      await handlePrimaryMutation(req, res, 'unset');
    },
  );
}

function isVisionModelSelector(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const modelId = resolveModelId(value)?.modelId;
    return modelId !== undefined && !/(?:^|\s)--/.test(modelId);
  } catch {
    return false;
  }
}

export function registerWorkspaceQualifiedSettingsRoutes(
  app: Application,
  deps: Pick<
    WorkspaceSettingsRouteDeps,
    'mutate' | 'safeBody' | 'persistSetting' | 'persistSettings'
  > & {
    workspaceRegistry: WorkspaceRegistry;
    invalidateServeFeaturesCache: () => void;
  },
): void {
  const allowedKeys = getAllowedKeys(false, !!deps.persistSettings);

  app.get('/workspaces/:workspace/settings', (req: Request, res: Response) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    // Legacy /workspace/settings remains primary-only and pre-trust for
    // compatibility; plural workspace-qualified settings intentionally follow
    // the Phase 3 core-route trust gate.
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
    try {
      const modelPolicyEnv = runtime.env?.effectiveEnv;
      const response = buildSettingsResponse(
        runtime.workspaceCwd,
        allowedKeys,
        modelPolicyEnv ?? {},
        runtime.trusted,
        !!modelPolicyEnv &&
          !runtime.routeFileSystemFactory?.sshWorkspace &&
          runtime.provenance !== 'live-conversation',
        !runtime.primary,
      );
      res.status(200).json(response);
    } catch (err) {
      writeStderrLine(
        `qwen serve: GET /workspaces/:workspace/settings error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to load settings',
        code: 'internal_error',
      });
    }
  });

  const handleQualifiedMutation = async (
    req: Request,
    res: Response,
    mode: 'set' | 'unset',
  ) => {
    const routeLabel =
      mode === 'unset'
        ? 'DELETE /workspaces/:workspace/settings'
        : 'POST /workspaces/:workspace/settings';
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
    const body = deps.safeBody(req);
    const { scope, key, value } = parseSettingMutationTarget(req, body, mode);
    let mcpServerMutation: McpServerSettingMutation | undefined;
    if (mode === 'set') {
      try {
        mcpServerMutation = parseMcpServerMutation(
          typeof key === 'string' ? key : '',
          body['mcpServerMutation'],
        );
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'invalid_mcp_server_mutation',
        });
        return;
      }
    }

    if (!isWriteScope(QUALIFIED_WRITE_SCOPES, scope)) {
      res.status(400).json({
        error: `scope must be one of: ${[...QUALIFIED_WRITE_SCOPES].join(', ')}`,
        code: 'invalid_scope',
      });
      return;
    }
    if (typeof key !== 'string' || !key) {
      res.status(400).json({
        error: 'key is required and must be a string',
        code: 'invalid_key',
      });
      return;
    }
    if (
      isAutofixPrRestrictedKey(key) &&
      rejectWorkspaceRestrictedWrite(res, scope, key)
    )
      return;
    if (!allowedKeys.has(key)) {
      res.status(400).json({
        error: `Setting "${key}" is not modifiable via this API`,
        code: 'disallowed_key',
      });
      return;
    }

    if (rejectWorkspaceRestrictedWrite(res, scope, key)) return;
    if (LIVE_MANAGED_SETTINGS.has(key)) {
      res.status(400).json({
        error: `Setting "${key}" must be changed through the Live setup API`,
        code: 'live_managed_setting',
      });
      return;
    }
    if (mode === 'set' && (value === undefined || value === null)) {
      res.status(400).json({
        error: 'value is required',
        code: 'missing_value',
      });
      return;
    }
    const def = getSettingDefinition(key);
    if (!def) {
      res.status(400).json({
        error: `Unknown setting: ${key}`,
        code: 'unknown_key',
      });
      return;
    }
    if (mode === 'set') {
      const validationError = validateWebShellSettingValue(key, def, value);
      if (validationError) {
        res.status(400).json({
          error: validationError,
          code: 'invalid_value',
        });
        return;
      }
    }
    const modelPolicyEnv = runtime.env?.effectiveEnv;
    if (
      ((isSessionPolicyKey(key) || DICTATION_SETTINGS.has(key)) &&
        (runtime.routeFileSystemFactory?.sshWorkspace ||
          runtime.provenance === 'live-conversation' ||
          !modelPolicyEnv)) ||
      !validPolicyWrite(
        runtime.workspaceCwd,
        modelPolicyEnv ?? {},
        key,
        scope,
        mode === 'set' ? value : undefined,
        runtime.trusted !== false,
      )
    ) {
      res.status(400).json({
        error: isSessionEffortPolicy(key)
          ? 'Session effort policy is unavailable for this workspace.'
          : 'Choose an available model in settings.',
        code: 'invalid_value',
      });
      return;
    }
    const tightenOnlyWrite =
      mode === 'set'
        ? decideWorkspaceTightenOnlyWrite(
            res,
            scope,
            key,
            value,
            runtime.workspaceCwd,
            runtime.env?.effectiveEnv ?? {},
            runtime.trusted !== false,
            routeLabel,
          )
        : 'allow';
    if (tightenOnlyWrite === 'reject') return;
    const effectiveMode = tightenOnlyWrite === 'clear' ? 'unset' : mode;
    const clientId = parseAndValidateWorkspaceClientId(
      req,
      res,
      runtime.bridge,
    );
    if (clientId === null) return;
    const assertGenerationOpen = () => runtime.generationGuard?.assertOpen();

    // The guard above already rejected any scope outside QUALIFIED_WRITE_SCOPES.
    const settingScope = SCOPE_MAP[scope];
    if (!settingScope) {
      res.status(400).json({
        error: `scope must be one of: ${[...QUALIFIED_WRITE_SCOPES].join(', ')}`,
        code: 'invalid_scope',
      });
      return;
    }
    let publicValue: unknown = value;
    const persistAndPushSessionWorkflow =
      async (): Promise<SettingsWriteOutcome> => {
        try {
          const persist = async () => {
            let persistedValue: unknown;
            let companionWriteFactory:
              | ((fresh: LoadedSettings) => WorkspaceSettingsWrite[])
              | undefined;
            if (effectiveMode === 'set') {
              const prepared = prepareSettingWrites(
                runtime.workspaceCwd,
                settingScope,
                key,
                value,
                mcpServerMutation,
                true,
              );
              publicValue = prepared.publicValue;
              persistedValue = prepared.persistedValue;
              companionWriteFactory = prepared.companionWriteFactory;
            } else {
              publicValue = undefined;
              persistedValue = undefined;
            }
            await persistSettingWithCompanions({
              workspace: runtime.workspaceCwd,
              environment: modelPolicyEnv ?? {},
              scope: settingScope,
              key,
              value: persistedValue,
              companionWriteFactory,
              persistSetting: deps.persistSetting,
              persistSettings: deps.persistSettings,
              assertGenerationOpen,
            });
          };
          if (needsMcpServerMutationLock(mcpServerMutation, mode, key)) {
            await withMcpServerMutationLock(
              runtime.workspaceCwd,
              settingScope,
              persist,
            );
          } else {
            await persist();
          }
        } catch (err) {
          const cause =
            err instanceof WorkspaceSettingsPartialPersistError
              ? err.cause
              : err;
          if (sendGenerationClosedError(res, cause)) return 'unchanged_failure';
          if (sendSettingWritePolicyError(res, cause)) {
            return 'unchanged_failure';
          }
          if (DICTATION_SETTINGS.has(key) && sendVoiceError(res, cause)) {
            return 'unchanged_failure';
          }
          writeStderrLine(
            `qwen serve: ${routeLabel} persist error (key=${key}, scope=${scope}, workspace=${runtime.workspaceCwd}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          if (err instanceof WorkspaceLanguageConflict) {
            res
              .status(409)
              .json({ error: err.message, code: 'output_language_conflict' });
          } else {
            res.status(500).json({
              error: 'Failed to persist setting',
              code: 'persist_error',
            });
          }
          return 'unchanged_failure';
        }

        try {
          assertGenerationOpen();
        } catch (err) {
          if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
          throw err;
        }
        if (
          key === 'experimental.sessionWorkflow' &&
          !runtime.routeFileSystemFactory?.sshWorkspace
        ) {
          const livePushOutcome = await updateLiveSessionWorkflow(
            (enabled) =>
              runtime.bridge.invokeWorkspaceCommand(
                SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
                { enabled },
              ),
            // Push the post-write effective value, not the raw write: a
            // system-scope (fleet) settings file shadows a workspace write in
            // mergeSettings, so even on this workspace-only route the written
            // value is not necessarily the effective one.
            readEffectiveSessionWorkflow(runtime.workspaceCwd, true),
            runtime.workspaceCwd,
            res,
          );
          if (livePushOutcome === 'failed') {
            // The persist above already changed the file; only the live
            // push failed. The caller must still emit the change
            // notification so observers converge on the new disk value.
            return 'disk_changed_push_failed';
          }
          try {
            assertGenerationOpen();
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            throw err;
          }
          if (livePushOutcome === 'requires_restart') {
            return 'ok_requires_restart';
          }
        }
        return 'ok';
      };
    // Session Workflow writes serialize the whole persist → readback →
    // push sequence; other keys keep the plain (persist-only) path.
    const writeOutcome: SettingsWriteOutcome =
      key === 'experimental.sessionWorkflow'
        ? await withSessionWorkflowWriteLock(
            runtime.workspaceCwd,
            persistAndPushSessionWorkflow,
          )
        : await persistAndPushSessionWorkflow();
    if (writeOutcome === 'unchanged_failure') return;
    // SSH workspaces never run Generated UI.
    const generatedUiReload =
      key === 'experimental.generatedUi'
        ? await reloadLiveGeneratedUi(
            runtime.routeFileSystemFactory?.sshWorkspace ? [] : [runtime],
            () =>
              deps.workspaceRegistry
                .listAll()
                .filter((entry) => !entry.routeFileSystemFactory?.sshWorkspace),
          )
        : undefined;
    // Notify whenever the on-disk value changed — including the push-failed
    // case, where the requester already received a 500 but every other
    // observer would otherwise stay stale until the next write or restart.
    deps.invalidateServeFeaturesCache();
    runtime.bridge.publishWorkspaceEvent({
      type: 'settings_changed',
      data: { key, value: publicValue, scope },
      ...(clientId ? { originatorClientId: clientId } : {}),
    });
    if (writeOutcome === 'disk_changed_push_failed') return;
    let liveSyncFailed =
      key === 'general.outputLanguage' ||
      writeOutcome === 'ok_requires_restart';
    if (
      key === 'general.outputLanguage' ||
      (key === 'general.language' && effectiveMode === 'unset')
    ) {
      const effectiveLanguage = readEffectiveUiLanguage(
        runtime.workspaceCwd,
        runtime.trusted,
      );
      if (effectiveLanguage !== undefined) {
        const refresh = await syncWorkspaceRuntimeLanguage({
          runtime,
          outputOnly: key === 'general.outputLanguage',
          language: effectiveLanguage,
          clientId,
          logLabel: routeLabel,
        });
        liveSyncFailed = refresh.failed > 0;
        try {
          assertGenerationOpen();
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
    }
    if (LIVE_RELOAD_AUX_MODEL_KEYS.has(key)) {
      try {
        liveSyncFailed =
          (
            await runtime.workspaceService.reloadModelProviders({
              route: `${routeLabel} ${key}`,
              workspaceCwd: runtime.workspaceCwd,
            })
          ).status === 'failed';
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        liveSyncFailed = true;
      }
      try {
        assertGenerationOpen();
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        throw error;
      }
    }
    res.status(200).json(
      settingUpdateResponse({
        key,
        scope,
        mode: effectiveMode,
        publicValue,
        def,
        generatedUiReload,
        liveSyncFailed,
      }),
    );
  };

  app.post(
    '/workspaces/:workspace/settings',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      await handleQualifiedMutation(req, res, 'set');
    },
  );

  app.delete(
    '/workspaces/:workspace/settings',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      await handleQualifiedMutation(req, res, 'unset');
    },
  );

  const { persistSettings } = deps;
  if (!persistSettings) return;

  app.post(
    '/workspaces/:workspace/settings/vision-bridge',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const { model, timeoutMs } = deps.safeBody(req);
      const schema = getSettingsSchema();
      const modelError = isVisionModelSelector(model)
        ? validateSettingValue(schema.visionModel, model)
        : 'Expected a vision model selector';
      const validationError =
        modelError ??
        validateSettingValue(schema.visionBridgeTimeoutMs, timeoutMs);
      if (validationError) {
        res.status(400).json({ error: validationError, code: 'invalid_value' });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;

      const scope = SettingScope.Workspace;
      const assertGenerationOpen = () => runtime.generationGuard?.assertOpen();
      const writes = [
        { scope, key: 'visionModel', value: model },
        { scope, key: 'visionBridgeTimeoutMs', value: timeoutMs },
      ];
      try {
        await persistSettings(
          runtime.workspaceCwd,
          writes,
          assertGenerationOpen,
        );
        assertGenerationOpen();
      } catch (err) {
        const cause =
          err instanceof WorkspaceSettingsPartialPersistError ? err.cause : err;
        if (sendGenerationClosedError(res, cause)) return;
        writeStderrLine(
          `qwen serve: POST /workspaces/:workspace/settings/vision-bridge persist error (workspace=${runtime.workspaceCwd}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to persist vision bridge settings',
          code: 'persist_error',
        });
        return;
      }

      let visionSyncFailed = false;
      try {
        visionSyncFailed =
          (
            await runtime.workspaceService.reloadModelProviders({
              route:
                'POST /workspaces/:workspace/settings/vision-bridge visionModel',
              workspaceCwd: runtime.workspaceCwd,
            })
          ).status === 'failed';
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        visionSyncFailed = true;
      }
      try {
        assertGenerationOpen();
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        throw error;
      }

      deps.invalidateServeFeaturesCache();
      for (const { key, value } of writes) {
        runtime.bridge.publishWorkspaceEvent({
          type: 'settings_changed',
          data: {
            key,
            value:
              key === 'visionModel' && typeof value === 'string'
                ? publicAuxModelSelectorValue(value)
                : value,
            scope: 'workspace',
          },
          ...(clientId ? { originatorClientId: clientId } : {}),
        });
      }
      res.status(200).json({
        key: 'visionBridgeTimeoutMs',
        scope: 'workspace',
        value: timeoutMs,
        requiresRestart:
          schema.visionBridgeTimeoutMs.requiresRestart || visionSyncFailed,
      });
    },
  );
}
