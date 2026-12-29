/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  SessionStartupConfigError,
  type SessionStartupConfig,
} from '@qwen-code/acp-bridge/sessionStartupConfig';
import {
  AuthType,
  type ContentGeneratorConfig,
} from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import {
  REASONING_EFFORT_TIERS,
  clampReasoningEffort,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  captureReasoningSnapshot,
  resolveReasoningForModel,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { AUTH_ENV_MAPPINGS } from '@qwen-code/qwen-code-core/models/constants.js';
import { DEFAULT_OPENAI_BASE_URL } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/constants.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import type { AvailableModel } from '@qwen-code/qwen-code-core/models/types.js';
import {
  buildModelReasoningRoutePreview,
  getModelConfiguration,
  hasTieredManifestReasoning,
  isReasoningSelectionSupported,
  parseReasoningSelection,
} from './support/acp-integration/model-configuration.js';
import {
  ACP_ROUTE_ID_PREFIX,
  buildAcpModelOptions,
  channelEndpointDigest,
  getCurrentAcpModelId,
  parseAcpBaseModelId,
} from './support/utils/acpModelUtils.js';
import { filterModelEntriesForDisplay } from './support/utils/model-display-order.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from './support/utils/modelConfigUtils.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';

type Snapshot = ReturnType<typeof readSettingsSnapshot>;
export type SessionModelPolicyKey =
  | 'serve.newSessionModel'
  | 'serve.subSessionModel';
export type SessionEffortPolicyKey =
  | 'serve.newSessionEffort'
  | 'serve.subSessionEffort';
export type SessionPolicyKey = SessionModelPolicyKey | SessionEffortPolicyKey;

export interface ModelEffortCapabilities {
  supported: boolean;
  toggleOnly: boolean;
  canDisable: boolean;
  blocksTierChange?: boolean;
  canEnable?: boolean;
  efforts: readonly ReasoningEffort[];
}

export interface ResolveSessionPolicyOptions {
  workspaceTrusted?: boolean;
}

export interface SubSessionPolicyFinalizeInput {
  callerStartupConfig?: SessionStartupConfig;
  modelOnly?: boolean;
  readCallerEffort?: () => Promise<
    SessionStartupConfig['reasoningEffort'] | undefined
  >;
}

export interface SubSessionPolicyResolution {
  finalize: (
    input?: SubSessionPolicyFinalizeInput,
  ) => Promise<SessionStartupConfig | undefined>;
}

export function isSessionModelPolicy(
  key: string,
): key is SessionModelPolicyKey {
  return key === 'serve.newSessionModel' || key === 'serve.subSessionModel';
}

export function isSessionEffortPolicy(
  key: string,
): key is SessionEffortPolicyKey {
  return key === 'serve.newSessionEffort' || key === 'serve.subSessionEffort';
}

export function isSessionPolicyKey(key: string): key is SessionPolicyKey {
  return isSessionModelPolicy(key) || isSessionEffortPolicy(key);
}

const UNSUPPORTED_EFFORT_CAPABILITIES: ModelEffortCapabilities = {
  supported: false,
  toggleOnly: false,
  canDisable: false,
  efforts: [],
};

const GENERIC_EFFORT_CAPABILITIES: ModelEffortCapabilities = {
  supported: true,
  toggleOnly: false,
  canDisable: true,
  efforts: REASONING_EFFORT_TIERS,
};

function isReasoningEffortTier(value: string): value is ReasoningEffort {
  return REASONING_EFFORT_TIERS.includes(value as ReasoningEffort);
}

const VALID_NEW_SESSION_EFFORT_POLICIES = new Set([
  'default',
  'last-used',
  'inherit',
  'lowest',
  'balanced',
  'highest',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
const VALID_SUB_SESSION_EFFORT_POLICIES = new Set([
  'default',
  'model-default',
  'inherit',
  'lowest',
  'balanced',
  'highest',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function normalizeServePolicyValue(
  field:
    | 'newSessionModel'
    | 'subSessionModel'
    | 'newSessionEffort'
    | 'subSessionEffort',
  raw: unknown,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    field === 'newSessionEffort' &&
    !VALID_NEW_SESSION_EFFORT_POLICIES.has(trimmed)
  ) {
    return undefined;
  }
  if (
    field === 'subSessionEffort' &&
    !VALID_SUB_SESSION_EFFORT_POLICIES.has(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function readEffectiveServePolicy(
  loaded: Snapshot,
  field:
    | 'newSessionModel'
    | 'subSessionModel'
    | 'newSessionEffort'
    | 'subSessionEffort',
  workspaceTrusted = true,
): string | undefined {
  const wsValue = workspaceTrusted
    ? normalizeServePolicyValue(field, loaded.workspace.settings.serve?.[field])
    : undefined;
  if (wsValue !== undefined) return wsValue;
  return normalizeServePolicyValue(
    field,
    loaded.user?.settings?.serve?.[field],
  );
}

/**
 * Resolves a configured session effort policy against a target model's
 * reasoning capabilities. Returns `undefined` when the policy defers to the
 * model default or when the target model cannot honor the requested setting.
 */
export function resolveEffortForModel(
  policy: string | undefined,
  capabilities: ModelEffortCapabilities,
): SessionStartupConfig['reasoningEffort'] | undefined {
  if (!capabilities.supported) return undefined;
  if (
    !policy ||
    policy === 'default' ||
    policy === 'model-default' ||
    policy === 'last-used' ||
    policy === 'inherit'
  ) {
    return undefined;
  }
  const { toggleOnly, canDisable, efforts, blocksTierChange, canEnable } =
    capabilities;
  const rankedEfforts = [...efforts].sort(
    (a, b) =>
      REASONING_EFFORT_TIERS.indexOf(a) - REASONING_EFFORT_TIERS.indexOf(b),
  );
  if (policy === 'lowest' || policy === 'none') {
    if (canDisable) return 'none';
    if (!toggleOnly && !blocksTierChange && rankedEfforts.length > 0) {
      return rankedEfforts[0];
    }
    return undefined;
  }
  if (canEnable === false) return undefined;
  if (policy === 'balanced') {
    if (!toggleOnly && !blocksTierChange && rankedEfforts.length > 0) {
      return rankedEfforts.includes('medium')
        ? 'medium'
        : rankedEfforts[Math.floor((rankedEfforts.length - 1) / 2)];
    }
    if (toggleOnly || blocksTierChange) return 'default';
    return undefined;
  }
  if (policy === 'highest') {
    if (!toggleOnly && !blocksTierChange && rankedEfforts.length > 0) {
      return rankedEfforts[rankedEfforts.length - 1];
    }
    if (toggleOnly || blocksTierChange) return 'default';
    return undefined;
  }
  if (isReasoningEffortTier(policy)) {
    if (toggleOnly || blocksTierChange) return 'default';
    if (rankedEfforts.length > 0)
      return clampReasoningEffort(policy, rankedEfforts);
    return undefined;
  }
  return undefined;
}

/**
 * Safely clamps or strips an existing/inherited reasoning effort selection so
 * it is accepted by the target model's ACP `reasoning_effort` config option.
 */
export function clampEffortForModel(
  effort: SessionStartupConfig['reasoningEffort'] | undefined,
  capabilities: ModelEffortCapabilities,
): SessionStartupConfig['reasoningEffort'] | undefined {
  if (effort === undefined || !capabilities.supported) return undefined;
  if (effort === 'default') {
    return capabilities.canEnable === false ? undefined : 'default';
  }
  return resolveEffortForModel(effort, capabilities);
}

// Even unique ACP selectors omit the endpoint. Bind pins and inheritance to
// the same channel attributes as the live ACP catalog, not to a display id.
function channel(auth: string, id: string, url?: string, envKey?: string) {
  return createHash('sha256')
    .update(JSON.stringify([auth, id, url, envKey]))
    .digest('hex');
}

function sameOrCompatibleAuthType(
  selected: string | undefined,
  authType: string,
): boolean {
  if (!selected) return true;
  if (selected === authType) return true;
  return (
    (selected === 'openai' || selected === 'openai-responses') &&
    (authType === 'openai' || authType === 'openai-responses')
  );
}

function currentAuthType(
  loaded: Pick<Snapshot, 'merged'>,
  environment: Readonly<NodeJS.ProcessEnv>,
) {
  return (
    loaded.merged.security?.auth?.selectedType ??
    getAuthTypeFromEnv({ ...environment })
  );
}

function effectiveChannelBaseUrl(
  model: Pick<AvailableModel, 'authType' | 'baseUrl' | 'registryBaseUrl'>,
  loaded: Pick<Snapshot, 'merged'>,
  environment: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  if (
    model.registryBaseUrl !== undefined &&
    model.registryBaseUrl.trim() !== ''
  ) {
    return channelEndpointDigest(model.registryBaseUrl);
  }
  const envKeys =
    AUTH_ENV_MAPPINGS[model.authType as keyof typeof AUTH_ENV_MAPPINGS]
      ?.baseUrl ?? [];
  for (const key of envKeys) {
    const value = environment[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return channelEndpointDigest(value);
    }
  }
  const auth = loaded.merged.security?.auth;
  if (
    auth?.baseUrl &&
    auth.baseUrl.trim() !== '' &&
    model.authType !== AuthType.QWEN_OAUTH &&
    model.authType !== AuthType.QWEN_SUBSCRIPTION &&
    sameOrCompatibleAuthType(auth.selectedType, model.authType)
  ) {
    return channelEndpointDigest(auth.baseUrl);
  }
  return channelEndpointDigest(model.baseUrl);
}

/**
 * Mirror of the private `ModelRegistry.getDefaultBaseUrl`, shared so the
 * session-policy channel hash and the model-edit reference migration agree on
 * the endpoint a picker persists for an entry without a declared baseUrl.
 */
export function modelRegistryDefaultBaseUrl(authType: AuthType): string {
  if (authType === AuthType.QWEN_OAUTH) return 'DYNAMIC_QWEN_OAUTH_BASE_URL';
  if (authType === AuthType.USE_OPENAI) return DEFAULT_OPENAI_BASE_URL;
  return '';
}

export function computeSessionModelPolicyChannel(
  entry: {
    authType: AuthType;
    id: string;
    baseUrl?: string;
    envKey?: string;
  },
  loaded: Pick<Snapshot, 'merged'>,
  environment: Readonly<NodeJS.ProcessEnv> = {},
): string {
  // Subscription catalog rows are rebuilt by registerSubscriptionModels with a
  // fixed endpoint and no envKey; the persisted entry's declared baseUrl/envKey
  // never reach the live channel, so normalize them away here too.
  if (entry.authType === AuthType.QWEN_SUBSCRIPTION) {
    return channel(
      entry.authType,
      entry.id,
      effectiveChannelBaseUrl(
        {
          authType: entry.authType,
          baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
          registryBaseUrl: QWEN_SUBSCRIPTION_BASE_URL,
        },
        loaded,
        environment,
      ),
      undefined,
    );
  }
  const defaultBaseUrl = modelRegistryDefaultBaseUrl(entry.authType);
  return channel(
    entry.authType,
    entry.id,
    effectiveChannelBaseUrl(
      {
        authType: entry.authType,
        baseUrl: entry.baseUrl || defaultBaseUrl,
        ...(entry.baseUrl ? { registryBaseUrl: entry.baseUrl } : {}),
      },
      loaded,
      environment,
    ),
    entry.envKey,
  );
}

const currentModels = z.object({
  currentModelId: z.string(),
  availableModels: z.array(
    z.object({
      modelId: z.string(),
      _meta: z
        .object({
          authType: z.string(),
          baseModelId: z.string(),
          baseUrl: z.string().optional(),
          channelBaseUrlDigest: z.string().optional(),
          envKey: z.string().optional(),
          isRuntime: z.boolean(),
        })
        .optional(),
    }),
  ),
});

function confirmedModelSelection(models: unknown) {
  const state = currentModels.safeParse(models);
  if (!state.success) return undefined;
  const meta = state.data.availableModels.find(
    (row) => row.modelId === state.data.currentModelId,
  )?._meta;
  return meta && !meta.isRuntime
    ? { modelId: state.data.currentModelId, meta }
    : undefined;
}

export function confirmedModelChannel(models: unknown) {
  const selection = confirmedModelSelection(models);
  return selection
    ? channel(
        selection.meta.authType,
        selection.meta.baseModelId,
        selection.meta.channelBaseUrlDigest ??
          channelEndpointDigest(selection.meta.baseUrl),
        selection.meta.envKey,
      )
    : undefined;
}

export function resolveConfirmedModelChannel(models: unknown) {
  return confirmedModelChannel(models);
}

interface CatalogRow {
  value: string;
  modelId: string;
  baseModelId: string;
  label: string;
  model: AvailableModel;
}

interface CatalogSnapshot {
  config: ModelsConfig;
  allModels: AvailableModel[];
  rows: CatalogRow[];
}

function buildCatalogSnapshot(
  loaded: Pick<Snapshot, 'merged'>,
  environment: Readonly<NodeJS.ProcessEnv> = {},
): CatalogSnapshot {
  const { merged } = loaded;
  const config = new ModelsConfig({
    modelProvidersConfig: merged.modelProviders,
    providerProtocolConfig: merged.providerProtocol,
  });
  const currentAuth = currentAuthType(loaded, environment);
  const enforcedType = merged.security?.auth?.enforcedType;
  const discovered = config.getSubscriptionModelIds();
  const allModels = config.getAllConfiguredModels();
  const rows = filterModelEntriesForDisplay(buildAcpModelOptions(allModels))
    .filter(
      ({ model }) =>
        !model.isRuntimeModel &&
        !model.visionOnly &&
        (!enforcedType || model.authType === enforcedType) &&
        (model.authType !== AuthType.QWEN_OAUTH ||
          currentAuth === AuthType.QWEN_OAUTH) &&
        (model.authType !== AuthType.QWEN_SUBSCRIPTION ||
          discovered.includes(model.id)),
    )
    .map(({ model, modelId }) => {
      const value = channel(
        model.authType,
        model.id,
        effectiveChannelBaseUrl(model, loaded, environment),
        model.envKey,
      );
      return {
        value,
        modelId,
        baseModelId: model.id,
        label: `${model.label} · ${model.authType} · ${value.slice(0, 6)}`,
        model,
      };
    });
  return { config, allModels, rows };
}

function catalog(
  loaded: Snapshot,
  environment: Readonly<NodeJS.ProcessEnv> = {},
) {
  return buildCatalogSnapshot(loaded, environment).rows;
}

function capabilitiesForAvailableModel(
  loaded: Pick<Snapshot, 'merged'>,
  config: ModelsConfig,
  allModels: AvailableModel[],
  model: AvailableModel,
  modelId: string,
): ModelEffortCapabilities {
  const reasoningSnapshot = captureReasoningSnapshot(allModels);
  const resolved = config.getResolvedModel(
    model.authType,
    model.id,
    model.registryBaseUrl,
  );
  const generation: ContentGeneratorConfig = {
    ...resolved?.generationConfig,
    model: model.id,
    authType: model.authType,
    baseUrl: resolved?.baseUrl,
    reasoningSnapshot,
    reasoningRouteBaseUrl: model.registryBaseUrl ?? null,
  };
  const opaqueRoute = modelId.startsWith(ACP_ROUTE_ID_PREFIX);
  const routeReasoning = resolveReasoningForModel(undefined, generation);
  const preview = buildModelReasoningRoutePreview(
    generation,
    routeReasoning,
    loaded.merged.model?.reasoningEffort,
    opaqueRoute,
    undefined,
    model.thinkingStrength,
  );
  const reasoningOption = preview?.find(
    (option) => option.id === 'reasoning_effort',
  );
  if (reasoningOption) {
    const choices = reasoningOption.options.flatMap((choice) =>
      'value' in choice
        ? [choice.value]
        : choice.options.map((nested) => nested.value),
    );
    const meta = reasoningOption._meta?.[META_KEYS.reasoning];
    const reasoningMeta =
      meta !== null && typeof meta === 'object'
        ? (meta as {
            toggleOnly?: unknown;
            canEnable?: unknown;
            enableValue?: unknown;
          })
        : undefined;
    const toggleOnly = reasoningMeta?.toggleOnly === true;
    const canEnable = reasoningMeta?.canEnable !== false;
    const blocksTierChange =
      reasoningMeta?.enableValue === 'default' || !canEnable;
    const canDisable = choices.includes('none');
    const efforts =
      toggleOnly || blocksTierChange
        ? []
        : choices.filter((value): value is ReasoningEffort =>
            isReasoningEffortTier(value),
          );
    return {
      supported: true,
      toggleOnly,
      canDisable,
      ...(blocksTierChange ? { blocksTierChange: true } : {}),
      ...(!canEnable ? { canEnable: false } : {}),
      efforts,
    };
  }

  // Match acpAgent.ts: when preview omits `reasoning_effort`, check whether
  // the route is genuinely unsupported or an uncataloged generic model that
  // exposes the fallback ladder.
  const qwenManifest =
    routeReasoning === undefined && hasTieredManifestReasoning(model.id);
  if (
    opaqueRoute &&
    generation.authType !== AuthType.QWEN_SUBSCRIPTION &&
    !routeReasoning?.profile &&
    !qwenManifest
  ) {
    return UNSUPPORTED_EFFORT_CAPABILITIES;
  }
  const configured = getModelConfiguration(model.id, routeReasoning)?.reasoning;
  if (configured) {
    return UNSUPPORTED_EFFORT_CAPABILITIES;
  }
  if (
    !isReasoningSelectionSupported(model.id, 'default', false, routeReasoning)
  ) {
    return UNSUPPORTED_EFFORT_CAPABILITIES;
  }
  const canDisable = generation.thinkingMandatory !== true;
  if (generation.reasoning === false) {
    return {
      supported: true,
      toggleOnly: false,
      canDisable,
      blocksTierChange: true,
      efforts: [],
    };
  }
  return {
    supported: true,
    toggleOnly: false,
    canDisable,
    efforts: REASONING_EFFORT_TIERS,
  };
}

function capabilitiesForKnownModelId(
  modelServiceId: string,
): ModelEffortCapabilities {
  if (modelServiceId.startsWith(ACP_ROUTE_ID_PREFIX)) {
    return GENERIC_EFFORT_CAPABILITIES;
  }
  const baseModelId = parseAcpBaseModelId(modelServiceId);
  if (!baseModelId) return GENERIC_EFFORT_CAPABILITIES;
  const configured = getModelConfiguration(baseModelId)?.reasoning;
  if (configured) {
    if (!configured.thinking) return UNSUPPORTED_EFFORT_CAPABILITIES;
    return {
      supported: true,
      toggleOnly: configured.toggleOnly === true,
      canDisable: configured.canDisable !== false,
      efforts: configured.toggleOnly ? [] : configured.efforts,
    };
  }
  if (!isReasoningSelectionSupported(baseModelId, 'default')) {
    return UNSUPPORTED_EFFORT_CAPABILITIES;
  }
  return GENERIC_EFFORT_CAPABILITIES;
}

export function capabilitiesForModelServiceId(
  loaded: Pick<Snapshot, 'merged'>,
  environment: Readonly<NodeJS.ProcessEnv>,
  modelServiceId: string,
): ModelEffortCapabilities {
  try {
    const snap = buildCatalogSnapshot(loaded, environment);
    const match = snap.rows.find((row) => row.modelId === modelServiceId);
    if (match) {
      return capabilitiesForAvailableModel(
        loaded,
        snap.config,
        snap.allModels,
        match.model,
        match.modelId,
      );
    }
  } catch {
    // Fall back to manifest/generic capabilities when the provider catalog
    // cannot be built.
  }
  return capabilitiesForKnownModelId(modelServiceId);
}

function resolveDefaultChatTarget(
  loaded: Snapshot,
  environment: Readonly<NodeJS.ProcessEnv>,
):
  | { modelServiceId: string; capabilities: ModelEffortCapabilities }
  | undefined {
  try {
    const settings = loaded.merged;
    const env = { ...environment };
    const selectedAuthType = currentAuthType(loaded, environment);
    const resolvedCliConfig = resolveCliGenerationConfig({
      argv: {},
      settings,
      selectedAuthType,
      env,
    });
    const config = new ModelsConfig({
      initialAuthType: resolvedCliConfig.authType,
      modelProvidersConfig: settings.modelProviders,
      providerProtocolConfig: settings.providerProtocol,
      generationConfig: resolvedCliConfig.generationConfig,
      generationConfigSources: resolvedCliConfig.sources,
    });
    const currentAuth = resolvedCliConfig.authType;
    let currentModelId = (
      resolvedCliConfig.model ||
      config.getModel() ||
      ''
    ).trim();
    const requestedModelId = currentModelId;
    if (currentAuth && !config.getResolvedModel(currentAuth, currentModelId)) {
      config.syncAfterAuthRefresh(currentAuth, currentModelId);
      currentModelId = (config.getModel() || '').trim();
    }
    if (!currentModelId) return undefined;
    const usedFallback = currentModelId !== requestedModelId;
    const modelCameFromSettings =
      settings.model?.name?.trim() === currentModelId;
    const currentRegistryBaseUrl = usedFallback
      ? config.getCurrentRegistryBaseUrl()
      : modelCameFromSettings && currentAuth
        ? settings.model?.baseUrl !== undefined
          ? settings.model.baseUrl || null
          : (config.getResolvedModel(currentAuth, currentModelId)
              ?.registryBaseUrl ?? null)
        : undefined;
    const allModels = config.getAllConfiguredModels();
    const modelOptions = buildAcpModelOptions(allModels);
    const currentAcpModelId = getCurrentAcpModelId(
      modelOptions,
      currentModelId,
      currentAuth,
      currentRegistryBaseUrl,
    );
    if (!currentAcpModelId) return undefined;
    const enforcedType = settings.security?.auth?.enforcedType;
    const discovered = config.getSubscriptionModelIds();
    const match = filterModelEntriesForDisplay(modelOptions).find(
      ({ model, modelId }) =>
        modelId === currentAcpModelId &&
        !model.isRuntimeModel &&
        !model.visionOnly &&
        (!enforcedType || model.authType === enforcedType) &&
        (model.authType !== AuthType.QWEN_OAUTH ||
          currentAuth === AuthType.QWEN_OAUTH) &&
        (model.authType !== AuthType.QWEN_SUBSCRIPTION ||
          discovered.includes(model.id)),
    );
    if (!match) return undefined;
    return {
      modelServiceId: match.modelId,
      capabilities: capabilitiesForAvailableModel(
        loaded,
        config,
        allModels,
        match.model,
        match.modelId,
      ),
    };
  } catch {
    return undefined;
  }
}

export function isWebShellSessionSource(sourceType?: string): boolean {
  return !sourceType || sourceType === 'default' || sourceType === 'vscode';
}

export function createsThreadSession(
  sessionScope: 'single' | 'thread' | undefined,
  body: Record<string, unknown>,
  requestedSessionId?: string,
): boolean {
  return (
    sessionScope === 'thread' ||
    body['planMode'] === true ||
    body['automaticMemory'] === 'off' ||
    requestedSessionId !== undefined ||
    (body['branch'] !== undefined && body['branch'] !== null) ||
    (body['worktree'] !== undefined && body['worktree'] !== null)
  );
}

export function policyOptions(
  loaded: Snapshot,
  key: SessionModelPolicyKey,
  environment: Readonly<NodeJS.ProcessEnv> = {},
) {
  const options = [{ value: 'default', label: 'Agent default' }];
  if (key === 'serve.newSessionModel') {
    options.push(
      { value: 'last-used', label: 'Last used' },
      { value: 'inherit', label: 'Current session' },
    );
  } else if (key === 'serve.subSessionModel') {
    options.push({ value: 'inherit', label: 'Parent’s current model' });
  }
  try {
    const rows = catalog(loaded, environment);
    const seenValues = new Set<string>();
    for (const { value, label } of rows) {
      if (seenValues.has(value)) continue;
      seenValues.add(value);
      options.push({ value, label });
    }
  } catch {
    // A broken provider catalog must not block resetting a stale policy.
  }
  return options;
}

export function validPolicyWrite(
  cwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  key: string,
  scope: string,
  value: unknown,
  workspaceTrusted = true,
) {
  if (!isSessionModelPolicy(key)) return true;
  if (scope !== 'workspace' && scope !== 'user') return false;
  if (value === undefined) return true;
  try {
    const loaded = readSettingsSnapshot(cwd, {
      environment,
      workspaceTrusted: scope === 'workspace' ? true : workspaceTrusted,
      tolerateUnsupportedVersion: true,
    });
    return policyOptions(loaded, key, environment).some(
      (option) => option.value === value,
    );
  } catch {
    return false;
  }
}

export function readsInheritedSubSessionPolicy(
  cwd: string,
  workspaceTrusted = true,
): boolean {
  try {
    const loaded = readSettingsSnapshot(cwd, {
      environment: {},
      workspaceTrusted,
      tolerateUnsupportedVersion: true,
    });
    return (
      readEffectiveServePolicy(loaded, 'subSessionModel', workspaceTrusted) ===
      'inherit'
    );
  } catch {
    return false;
  }
}

function resolvePinnedTarget(
  loaded: Snapshot,
  environment: Readonly<NodeJS.ProcessEnv>,
  channelHash: string,
): { modelServiceId: string; capabilities: ModelEffortCapabilities } {
  try {
    const snap = buildCatalogSnapshot(loaded, environment);
    const matches = snap.rows.filter((row) => row.value === channelHash);
    if (matches.length > 0) {
      const match = matches[0]!;
      return {
        modelServiceId: match.modelId,
        capabilities: capabilitiesForAvailableModel(
          loaded,
          snap.config,
          snap.allModels,
          match.model,
          match.modelId,
        ),
      };
    }
  } catch {
    // Do not expose provider configuration through a delegation error.
  }
  throw new SessionStartupConfigError(
    'invalid_startup_config',
    'The selected model channel is unavailable in the target workspace. Choose another model or reset the workspace policy.',
  );
}

async function resolveSubSessionEffort(
  effortPolicy: string,
  capabilities: ModelEffortCapabilities,
  callerEffort: SessionStartupConfig['reasoningEffort'] | undefined,
  readCallerEffort?: () => Promise<
    SessionStartupConfig['reasoningEffort'] | undefined
  >,
): Promise<SessionStartupConfig['reasoningEffort'] | undefined> {
  if (effortPolicy === 'model-default') return undefined;
  if (effortPolicy === 'inherit') {
    const inherited = callerEffort ?? (await readCallerEffort?.());
    return clampEffortForModel(inherited, capabilities);
  }
  if (effortPolicy === 'default') {
    return clampEffortForModel(callerEffort, capabilities);
  }
  return resolveEffortForModel(effortPolicy, capabilities);
}

/**
 * Validates and resolves the model portion of the sub-session policy up front
 * (including `inherit` parent confirmation and TOCTOU re-read), returning a
 * finalizer that merges caller selection and clamps effort safely against the
 * target model's capabilities.
 */
export async function prepareSubSessionPolicy(
  cwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  parent: () => Promise<string | undefined>,
  options: ResolveSessionPolicyOptions = {},
): Promise<SubSessionPolicyResolution | undefined> {
  const workspaceTrusted = options.workspaceTrusted ?? true;
  let loaded: Snapshot;
  try {
    loaded = readSettingsSnapshot(cwd, {
      environment,
      workspaceTrusted,
      tolerateUnsupportedVersion: true,
    });
  } catch {
    return undefined;
  }
  const modelPolicy = readEffectiveServePolicy(
    loaded,
    'subSessionModel',
    workspaceTrusted,
  );
  let effortPolicy = readEffectiveServePolicy(
    loaded,
    'subSessionEffort',
    workspaceTrusted,
  );
  let pinnedTarget:
    | { modelServiceId: string; capabilities: ModelEffortCapabilities }
    | undefined;

  if (modelPolicy === 'inherit') {
    const parentChannel = await parent();
    if (!parentChannel) {
      throw new Error(
        'Cannot confirm the parent model. Specify a model explicitly.',
      );
    }
    try {
      loaded = readSettingsSnapshot(cwd, {
        environment,
        workspaceTrusted,
        tolerateUnsupportedVersion: true,
      });
    } catch {
      return undefined;
    }
    const freshModelPolicy = readEffectiveServePolicy(
      loaded,
      'subSessionModel',
      workspaceTrusted,
    );
    effortPolicy = readEffectiveServePolicy(
      loaded,
      'subSessionEffort',
      workspaceTrusted,
    );
    if (freshModelPolicy !== undefined && freshModelPolicy !== 'default') {
      const channelHash =
        freshModelPolicy === 'inherit' ? parentChannel : freshModelPolicy;
      pinnedTarget = resolvePinnedTarget(loaded, environment, channelHash);
    }
  } else if (modelPolicy !== undefined && modelPolicy !== 'default') {
    pinnedTarget = resolvePinnedTarget(loaded, environment, modelPolicy);
  }

  return {
    finalize: async (input: SubSessionPolicyFinalizeInput = {}) => {
      const { callerStartupConfig, readCallerEffort } = input;
      if (input.modelOnly) {
        const target =
          pinnedTarget ??
          callerStartupConfig ??
          resolveDefaultChatTarget(loaded, environment);
        return target && { modelServiceId: target.modelServiceId };
      }
      const effectiveEffortPolicy = effortPolicy ?? 'default';

      if (pinnedTarget) {
        const reasoningEffort = await resolveSubSessionEffort(
          effectiveEffortPolicy,
          pinnedTarget.capabilities,
          callerStartupConfig?.reasoningEffort,
          readCallerEffort,
        );
        return {
          modelServiceId: pinnedTarget.modelServiceId,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        };
      }

      if (callerStartupConfig) {
        const capabilities = capabilitiesForModelServiceId(
          loaded,
          environment,
          callerStartupConfig.modelServiceId,
        );
        const reasoningEffort = await resolveSubSessionEffort(
          effectiveEffortPolicy,
          capabilities,
          callerStartupConfig.reasoningEffort,
          readCallerEffort,
        );
        return {
          modelServiceId: callerStartupConfig.modelServiceId,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        };
      }

      // Neither pinned model nor caller selection (e.g. Web Shell person send
      // or cross-workspace delegation with serve.subSessionModel=default).
      if (
        effectiveEffortPolicy === 'default' ||
        effectiveEffortPolicy === 'model-default'
      ) {
        return undefined;
      }
      const defaultTarget = resolveDefaultChatTarget(loaded, environment);
      if (!defaultTarget) return undefined;
      const reasoningEffort = await resolveSubSessionEffort(
        effectiveEffortPolicy,
        defaultTarget.capabilities,
        undefined,
        readCallerEffort,
      );
      if (reasoningEffort === undefined) return undefined;
      return {
        modelServiceId: defaultTarget.modelServiceId,
        reasoningEffort,
      };
    },
  };
}

export async function resolveSessionModelPolicy(
  cwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  parent?: () => Promise<string | undefined>,
  options: ResolveSessionPolicyOptions = {},
): Promise<SessionStartupConfig | undefined> {
  if (parent) {
    const prepared = await prepareSubSessionPolicy(
      cwd,
      environment,
      parent,
      options,
    );
    return prepared ? prepared.finalize() : undefined;
  }

  const workspaceTrusted = options.workspaceTrusted ?? true;
  let loaded: Snapshot;
  try {
    loaded = readSettingsSnapshot(cwd, {
      environment,
      workspaceTrusted,
      tolerateUnsupportedVersion: true,
    });
  } catch {
    // Leave session creation to the existing behavior when settings cannot be
    // read.
    return undefined;
  }
  const modelPolicy = readEffectiveServePolicy(
    loaded,
    'newSessionModel',
    workspaceTrusted,
  );
  const effortPolicy = readEffectiveServePolicy(
    loaded,
    'newSessionEffort',
    workspaceTrusted,
  );
  const hasPinnedModel =
    modelPolicy !== undefined &&
    modelPolicy !== 'default' &&
    modelPolicy !== 'last-used' &&
    modelPolicy !== 'inherit';

  if (hasPinnedModel) {
    const pinnedTarget = resolvePinnedTarget(loaded, environment, modelPolicy);
    const reasoningEffort = resolveEffortForModel(
      effortPolicy,
      pinnedTarget.capabilities,
    );
    return {
      modelServiceId: pinnedTarget.modelServiceId,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    };
  }

  if (
    !effortPolicy ||
    effortPolicy === 'default' ||
    effortPolicy === 'last-used' ||
    effortPolicy === 'inherit'
  ) {
    return undefined;
  }

  const defaultTarget = resolveDefaultChatTarget(loaded, environment);
  if (!defaultTarget) return undefined;
  const reasoningEffort = resolveEffortForModel(
    effortPolicy,
    defaultTarget.capabilities,
  );
  if (reasoningEffort === undefined) return undefined;
  return {
    modelServiceId: defaultTarget.modelServiceId,
    reasoningEffort,
  };
}

export async function readCallerReasoningEffort(
  bridge: {
    getConfirmedSessionContextStatus?: (
      sessionId: string,
    ) => Promise<{ state: { configOptions?: unknown[] | null } }>;
    getSessionContextStatus: (
      sessionId: string,
    ) => Promise<{ state: { configOptions?: unknown[] | null } }>;
  },
  sessionId: string,
): Promise<SessionStartupConfig['reasoningEffort'] | undefined> {
  let status;
  try {
    status = bridge.getConfirmedSessionContextStatus
      ? await bridge.getConfirmedSessionContextStatus(sessionId)
      : await bridge.getSessionContextStatus(sessionId);
  } catch {
    return undefined;
  }
  const option = status.state.configOptions?.find(
    (item) =>
      item &&
      typeof item === 'object' &&
      'id' in item &&
      item.id === 'reasoning_effort',
  );
  const currentValue =
    option && typeof option === 'object' && 'currentValue' in option
      ? option.currentValue
      : undefined;
  return typeof currentValue === 'string'
    ? parseReasoningSelection(currentValue)
    : undefined;
}
