/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { isBaseUrlAllowed } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import {
  loadSettings,
  readModelPolicyOptions,
  SettingScope,
} from '../../config/settings.js';
import {
  redactMcpServersSetting,
  restoreRedactedMcpServersSetting,
} from '@qwen-code/serve/support/config/mcp-server-secrets.js';
import {
  getSettingsSchema,
  type SettingEnumOption,
  type SettingsType,
  type SettingsValue,
} from '../../config/settingsSchema.js';
import {
  getDialogSettingKeys,
  getNestedProperty,
  getSettingDefinition,
  validateSettingValue,
  WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  WORKSPACE_RESTRICTED_SETTING_KEYS,
} from '../../config/settingsUtils.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { SUPPORTED_LANGUAGES } from '../../i18n/languages.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  findUnregisteredAllowlistDrop,
  isAuxModelSelectorSettingKey,
  publicAuxModelSelectorValue,
} from '@qwen-code/serve/support/utils/aux-model-selector.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrite,
} from '../workspace-service/types.js';
import {
  ACP_ROUTE_ID_PREFIX,
  parseAcpModelOption,
  resolveAcpFastModelSelector,
} from '@qwen-code/serve/support/utils/acpModelUtils.js';

const TUI_ONLY_SETTINGS = new Set([
  'general.vimMode',
  'general.terminalBell',
  'general.notificationMode',
  'general.preferredEditor',
  'general.outputLanguage',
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

// Served to hosts so they can display the effective value, but never written
// here: persisting this key alone would leave `output-language.md` and running
// sessions stale. The language command (`/language output`) is the only
// supported write path.
const READ_ONLY_SETTINGS = new Set(['general.outputLanguage']);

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

// `voiceModel`, `imageModel`, `advisorModel`, and `visionBridgeTimeoutMs` are
// `showInDialog: false` (so not in the dialog allowlist), but the Web Shell
// settings panel still renders their rows and needs to read + persist them
// (`visionBridgeTimeoutMs` is also written by Web Shell's
// `/model --vision --timeout`); for `voiceModel` the daemon `/voice/stream`
// then reads it back via `loadSettings`.
const WEB_SHELL_SETTINGS = new Set([
  'ui.allowedApprovalModes',
  'ui.compactMode',
  // Not `showInDialog`, but the Web Shell settings panel renders and persists
  // its row; without this the follow-up chip opt-in is unreachable from the UI.
  'ui.followupSuggestionCount',
  'serve.maxSessions',
  'voiceModel',
  'imageModel',
  'advisorModel',
  'visionBridgeTimeoutMs',
  'mcpServers',
  'worktree.defaultForNewSessions',
  'worktree.root',
  'worktree.maxRetained',
]);

const LIVE_WEB_SHELL_SETTINGS = [
  'experimental.liveVoice.enabled',
  'experimental.liveVoice.shortcut',
] as const;

const LIVE_MANAGED_SETTINGS = new Set<string>(LIVE_WEB_SHELL_SETTINGS);

// The primary /workspace/settings route may write the global user scope
// (~/.qwen/settings.json). The trust-gated workspace-qualified route stays
// workspace-only by design.
const VALID_WRITE_SCOPES = new Set(['workspace', 'user']);
const QUALIFIED_WRITE_SCOPES = new Set(['workspace']);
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
  default: SettingsValue;
  unsetToggleValue?: boolean;
  options?: readonly SettingEnumOption[];
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
  };
}

interface SettingsResponse {
  v: 1;
  warnings?: Array<{
    type: 'corrupted';
    recovered: boolean;
  }>;
  settings: SettingDescriptor[];
}

const SECURITY_SENSITIVE_SETTINGS = new Set(['tools.approvalMode']);

/** Both restriction lists, for the membership test the write guard needs. */
const WORKSPACE_RESTRICTED_KEYS = new Set<string>([
  ...WORKSPACE_RESTRICTED_SETTING_KEYS,
  ...WORKSPACE_RESTRICTED_ROOT_SETTINGS,
]);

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
  if (WORKSPACE_RESTRICTED_KEYS.has(key)) {
    res.status(400).json({
      error: `Setting "${key}" is not honored from workspace scope; set it at user scope instead`,
      code: 'workspace_restricted_setting',
    });
    return true;
  }
  return false;
}

/** Keys the daemon may serve to Web Shell clients; exported for tests. */
export function getAllowedKeys(includeLiveVoice = false): Set<string> {
  const keys = new Set(
    getDialogSettingKeys().filter(
      (k) => !TUI_ONLY_SETTINGS.has(k) && !SECURITY_SENSITIVE_SETTINGS.has(k),
    ),
  );
  for (const key of WEB_SHELL_SETTINGS) {
    keys.add(key);
  }
  if (includeLiveVoice) {
    for (const key of LIVE_WEB_SHELL_SETTINGS) keys.add(key);
  }
  return keys;
}

/**
 * Keys served by GET: the writable set plus read-only keys, in the settings
 * dialog's order so a read-only row sits next to its siblings instead of at
 * the end of the category.
 */
function getReadableKeys(allowedKeys: ReadonlySet<string>): Set<string> {
  const keys = new Set<string>();
  for (const key of getDialogSettingKeys()) {
    if (allowedKeys.has(key) || READ_ONLY_SETTINGS.has(key)) keys.add(key);
  }
  for (const key of allowedKeys) keys.add(key);
  return keys;
}

function buildSettingsResponse(
  boundWorkspace: string,
  keys: ReadonlySet<string>,
  workspaceTrusted = true,
): SettingsResponse {
  const loaded = loadSettings(boundWorkspace, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !workspaceTrusted,
    workspaceTrusted,
  });
  const settings: SettingDescriptor[] = [];
  for (const key of keys) {
    const def = getSettingDefinition(key);
    if (!def) continue;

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
    const effective = LIVE_MANAGED_SETTINGS.has(key)
      ? (userVal ?? def.default)
      : (mergedEffective ?? def.default);
    const values: SettingDescriptor['values'] = {
      effective: publicValue(effective),
    };
    if (userVal !== undefined) values.user = publicValue(userVal);
    if (wsVal !== undefined && !LIVE_MANAGED_SETTINGS.has(key)) {
      values.workspace = publicValue(wsVal);
    }

    // `general.outputLanguage` declares no schema options, but hosts render a
    // combobox, so it ships the supported language names as suggestions.
    const options = def.options?.length
      ? def.options
      : key === 'general.outputLanguage'
        ? OUTPUT_LANGUAGE_OPTIONS
        : undefined;

    settings.push({
      key,
      type: def.type,
      label: def.label,
      category: def.category,
      ...(def.description ? { description: def.description } : {}),
      requiresRestart: def.requiresRestart,
      default: def.default,
      ...(def.unsetToggleValue !== undefined
        ? { unsetToggleValue: def.unsetToggleValue }
        : {}),
      ...(options?.length ? { options } : {}),
      values,
    });
  }

  const warnings: SettingsResponse['warnings'] = [];
  if (loaded.corruptedPath) {
    warnings.push({
      type: 'corrupted',
      recovered: loaded.wasRecovered,
    });
  }

  return {
    v: 1,
    ...(warnings.length ? { warnings } : {}),
    settings,
  };
}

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

const SCOPE_MAP: Record<string, SettingScope> = {
  user: SettingScope.User,
  workspace: SettingScope.Workspace,
};

export function prepareSettingWrite(
  workspace: string,
  scope: SettingScope,
  key: string,
  value: unknown,
  mcpServerMutation?: McpServerSettingMutation,
  workspaceTrusted = true,
): { persistedValue: unknown; publicValue: unknown } {
  if (key !== 'mcpServers') {
    let persistedValue = value;
    // The registry these selectors resolve against, built under the managed
    // model policy (issue #12805) exactly as a session would build it.
    const loadPolicyModels = () => {
      const loaded = loadSettings(workspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: !workspaceTrusted,
        workspaceTrusted,
      });
      return {
        policy: loaded.merged.model?.allowedBaseUrls,
        models: new ModelsConfig({
          modelProvidersConfig: loaded.merged.modelProviders,
          providerProtocolConfig: loaded.merged.providerProtocol,
          ...readModelPolicyOptions(loaded),
          // The registry's allowlist judge needs the env baseUrl layer,
          // exactly as a session's Config hands it over (issue #12805).
          env: process.env,
        }),
      };
    };
    if (
      key === 'fastModel' &&
      typeof value === 'string' &&
      (value.startsWith(ACP_ROUTE_ID_PREFIX) ||
        parseAcpModelOption(value).authType)
    ) {
      const { models } = loadPolicyModels();
      persistedValue = resolveAcpFastModelSelector(
        value,
        models.getAllConfiguredModels(),
      );
      if (persistedValue === null) {
        throw new Error('Fast model ACP route is unavailable');
      }
    }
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
    return {
      persistedValue,
      // Aux-model selectors persist with their endpoint suffix (runtime
      // routing resolves against it), but the value answered to and
      // broadcast to clients must not carry userinfo credentials.
      publicValue:
        typeof persistedValue === 'string' && isAuxModelSelectorSettingKey(key)
          ? publicAuxModelSelectorValue(persistedValue)
          : persistedValue,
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
        const result = await bridge.invokeWorkspaceCommand<{
          restartRequired?: unknown;
        }>(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
          cwd: workspaceCwd,
          generatedUiOnly: true,
        });
        return result?.restartRequired === true;
      } catch (err) {
        if (err instanceof SessionNotFoundError) return false;
        writeStderrLine(
          `qwen serve: Generated UI setting push to ${workspaceCwd} failed: ${err instanceof Error ? err.message : String(err)}`,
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
  isWorkspaceTrusted?: () => boolean;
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
  syncImageModel?: (
    scope: SettingScope,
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
  updateSiblingSessionWorkflows?: () => Promise<void>;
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
): Promise<boolean> {
  try {
    await update(enabled);
    return true;
  } catch (err) {
    if (err instanceof SessionNotFoundError) return true;
    writeStderrLine(
      `qwen serve: failed to update the live Session Workflow setting for ${workspace}: ${err instanceof Error ? err.message : String(err)}`,
    );
    res.status(500).json({
      error: 'Failed to update the live Session Workflow setting',
      code: 'runtime_update_error',
    });
    return false;
  }
}

/**
 * Outcome of a settings write that may include a live Session Workflow push,
 * split so the caller can decide whether change notifications must still go
 * out:
 * - 'ok': persist (and the live push, when applicable) succeeded; the caller
 *   sends the 200 and the change notification.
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

  const allowedKeys = getAllowedKeys(deps.includeLiveVoice === true);
  const readableKeys = getReadableKeys(allowedKeys);

  app.get('/workspace/settings', (_req: Request, res: Response) => {
    try {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      assertGenerationOpen();
      const response = buildSettingsResponse(
        boundWorkspace,
        readableKeys,
        deps.isWorkspaceTrusted?.() ?? true,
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

  app.post(
    '/workspace/settings',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      const body = safeBody(req);
      const scope = body['scope'];
      const key = body['key'];
      const value = body['value'];
      let mcpServerMutation: McpServerSettingMutation | undefined;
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

      if (typeof scope !== 'string' || !VALID_WRITE_SCOPES.has(scope)) {
        res.status(400).json({
          error: `scope must be one of: ${[...VALID_WRITE_SCOPES].join(', ')}`,
          code: 'invalid_scope',
        });
        return;
      }

      if (scope === 'workspace' && deps.isWorkspaceTrusted?.() === false) {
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

      if (value === undefined || value === null) {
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

      const validationError = validateSettingValue(def, value);
      if (validationError) {
        res.status(400).json({
          error: validationError,
          code: 'invalid_value',
        });
        return;
      }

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
              const prepared = prepareSettingWrite(
                boundWorkspace,
                settingScope,
                key,
                value,
                mcpServerMutation,
                deps.isWorkspaceTrusted?.() ?? true,
              );
              publicValue = prepared.publicValue;
              if (deps.captureGenerationAssertion) {
                await persistSetting(
                  boundWorkspace,
                  settingScope,
                  key,
                  prepared.persistedValue,
                  assertGenerationOpen,
                );
              } else {
                await persistSetting(
                  boundWorkspace,
                  settingScope,
                  key,
                  prepared.persistedValue,
                );
              }
            };
            if (mcpServerMutation) {
              await withMcpServerMutationLock(
                boundWorkspace,
                settingScope,
                persist,
              );
            } else {
              await persist();
            }
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            if (sendSettingWritePolicyError(res, err)) {
              return 'unchanged_failure';
            }
            writeStderrLine(
              `qwen serve: POST /workspace/settings persist error (key=${key}, scope=${scope}, workspace=${boundWorkspace}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            res.status(500).json({
              error: 'Failed to persist setting',
              code: 'persist_error',
            });
            return 'unchanged_failure';
          }

          try {
            assertGenerationOpen();
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            throw err;
          }
          if (key === 'experimental.sessionWorkflow') {
            const livePushSucceeded = await updateLiveSessionWorkflow(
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
            if (settingScope === SettingScope.User) {
              await deps.updateSiblingSessionWorkflows?.();
            }
            if (!livePushSucceeded) {
              // The persist above already changed the file; only the live
              // push failed. The caller must still emit the change
              // notification so observers converge on the new disk value.
              return 'disk_changed_push_failed';
            }
            try {
              assertGenerationOpen();
            } catch (err) {
              if (sendGenerationClosedError(res, err))
                return 'unchanged_failure';
              throw err;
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
          `qwen serve: POST /workspace/settings broadcast error (key=${key}, scope=${scope}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (writeOutcome !== 'ok') return;

      let imageSyncFailed = false;
      if (key === 'imageModel') {
        try {
          imageSyncFailed =
            !deps.syncImageModel ||
            (await deps.syncImageModel(settingScope)).status === 'failed';
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          imageSyncFailed = true;
        }
        try {
          assertGenerationOpen();
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      res.status(200).json({
        key,
        scope,
        value: publicValue,
        requiresRestart:
          (generatedUiReload?.requiresRestart ?? def.requiresRestart) ||
          imageSyncFailed,
        restartCheckCoversAllWorkspaces:
          generatedUiReload?.restartCheckCoversAllWorkspaces,
      });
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
    'mutate' | 'safeBody' | 'persistSetting'
  > & {
    workspaceRegistry: WorkspaceRegistry;
    invalidateServeFeaturesCache: () => void;
    persistSettings?: (
      workspace: string,
      writes: WorkspaceSettingsWrite[],
      assertGenerationOpen: () => void,
    ) => Promise<void>;
  },
): void {
  const allowedKeys = getAllowedKeys(false);
  const readableKeys = getReadableKeys(allowedKeys);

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
      const response = buildSettingsResponse(
        runtime.workspaceCwd,
        readableKeys,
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

  app.post(
    '/workspaces/:workspace/settings',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const body = deps.safeBody(req);
      const scope = body['scope'];
      const key = body['key'];
      const value = body['value'];
      let mcpServerMutation: McpServerSettingMutation | undefined;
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

      if (typeof scope !== 'string' || !QUALIFIED_WRITE_SCOPES.has(scope)) {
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
      if (value === undefined || value === null) {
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
      const validationError = validateSettingValue(def, value);
      if (validationError) {
        res.status(400).json({
          error: validationError,
          code: 'invalid_value',
        });
        return;
      }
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
              const prepared = prepareSettingWrite(
                runtime.workspaceCwd,
                settingScope,
                key,
                value,
                mcpServerMutation,
                true,
              );
              publicValue = prepared.publicValue;
              await deps.persistSetting(
                runtime.workspaceCwd,
                settingScope,
                key,
                prepared.persistedValue,
                assertGenerationOpen,
              );
            };
            if (mcpServerMutation) {
              await withMcpServerMutationLock(
                runtime.workspaceCwd,
                settingScope,
                persist,
              );
            } else {
              await persist();
            }
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            if (sendSettingWritePolicyError(res, err)) {
              return 'unchanged_failure';
            }
            writeStderrLine(
              `qwen serve: POST /workspaces/:workspace/settings persist error (key=${key}, scope=${scope}, workspace=${runtime.workspaceCwd}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            res.status(500).json({
              error: 'Failed to persist setting',
              code: 'persist_error',
            });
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
            if (
              !(await updateLiveSessionWorkflow(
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
              ))
            ) {
              // The persist above already changed the file; only the live
              // push failed. The caller must still emit the change
              // notification so observers converge on the new disk value.
              return 'disk_changed_push_failed';
            }
            try {
              assertGenerationOpen();
            } catch (err) {
              if (sendGenerationClosedError(res, err))
                return 'unchanged_failure';
              throw err;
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
                  .filter(
                    (entry) => !entry.routeFileSystemFactory?.sshWorkspace,
                  ),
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
      if (writeOutcome !== 'ok') return;
      let imageSyncFailed = false;
      if (key === 'imageModel') {
        try {
          imageSyncFailed =
            (
              await runtime.workspaceService.reloadModelProviders({
                route: 'POST /workspaces/:workspace/settings imageModel',
                workspaceCwd: runtime.workspaceCwd,
              })
            ).status === 'failed';
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          imageSyncFailed = true;
        }
        try {
          assertGenerationOpen();
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      res.status(200).json({
        key,
        scope,
        value: publicValue,
        requiresRestart:
          (generatedUiReload?.requiresRestart ?? def.requiresRestart) ||
          imageSyncFailed,
        restartCheckCoversAllWorkspaces:
          generatedUiReload?.restartCheckCoversAllWorkspaces,
      });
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
        requiresRestart: schema.visionBridgeTimeoutMs.requiresRestart,
      });
    },
  );
}
