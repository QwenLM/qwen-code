/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type {
  ServeWorkspaceNewSessionEffortMode,
  ServeWorkspaceNewSessionModelMode,
  ServeWorkspaceNewSessionPolicyPreview,
  ServeWorkspaceNewSessionPolicyScope,
  ServeWorkspaceProviderStatus,
} from '@qwen-code/acp-bridge/status';
import {
  REASONING_EFFORT_RANKS,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { AUTH_ENV_MAPPINGS } from '@qwen-code/qwen-code-core/models/constants.js';
import type { AvailableModel } from '@qwen-code/qwen-code-core/models/types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  buildAcpModelOptions,
  channelEndpointDigest,
} from './support/utils/acpModelUtils.js';
import { filterModelEntriesForDisplay } from './support/utils/model-display-order.js';
import { getAuthTypeFromEnv } from './support/utils/modelConfigUtils.js';
import type {
  LoadedSettings,
  Settings,
} from '@qwen-code/settings/config/settings.js';
import {
  capabilitiesForModelServiceId,
  resolveEffortForModel,
  type ModelEffortCapabilities,
} from './session-model-policy.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';

type PreviewReasoningSelection = NonNullable<
  ServeWorkspaceNewSessionPolicyPreview['reasoningEffort']
>;

const REASONING_EFFORT_NONE: PreviewReasoningSelection = 'none';
const REASONING_EFFORT_DEFAULT: PreviewReasoningSelection = 'default';

const VALID_EFFORT_MODES = new Set<ServeWorkspaceNewSessionEffortMode>([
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

const VALID_REASONING_SELECTIONS = new Set<PreviewReasoningSelection>([
  REASONING_EFFORT_NONE,
  REASONING_EFFORT_DEFAULT,
  ...REASONING_EFFORT_TIERS,
]);

export interface BuildNewSessionPolicyPreviewInput {
  loaded: Pick<LoadedSettings, 'user' | 'workspace' | 'merged' | 'isTrusted'>;
  environment: Readonly<NodeJS.ProcessEnv>;
  models: readonly AvailableModel[];
  providers: readonly ServeWorkspaceProviderStatus[];
  currentAcpModelId?: string;
  discoveredSubscriptionModelIds?: readonly string[];
  subscriptionSignedIn?: boolean;
}

function channelHash(
  auth: string,
  id: string,
  url: string | undefined,
  envKey: string | undefined,
): string {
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

function effectiveChannelBaseUrl(
  model: AvailableModel,
  loaded: Pick<LoadedSettings, 'merged'>,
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

function readServeStringSetting(
  settings: Settings | undefined,
  key: 'newSessionModel' | 'newSessionEffort',
): string | undefined {
  const raw = settings?.serve?.[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readScopedModelSetting(
  loaded: Pick<LoadedSettings, 'user' | 'workspace' | 'isTrusted'>,
): { value: string; scope: ServeWorkspaceNewSessionPolicyScope } | undefined {
  if (loaded.isTrusted) {
    const workspaceValue = readServeStringSetting(
      loaded.workspace.settings,
      'newSessionModel',
    );
    if (workspaceValue !== undefined) {
      return { value: workspaceValue, scope: 'workspace' };
    }
  }
  const userValue = readServeStringSetting(
    loaded.user.settings,
    'newSessionModel',
  );
  if (userValue !== undefined) {
    return { value: userValue, scope: 'user' };
  }
  return undefined;
}

function parseEffortMode(
  value: string | undefined,
): ServeWorkspaceNewSessionEffortMode | undefined {
  if (value === undefined) return undefined;
  return VALID_EFFORT_MODES.has(value as ServeWorkspaceNewSessionEffortMode)
    ? (value as ServeWorkspaceNewSessionEffortMode)
    : undefined;
}

function readScopedEffortSetting(
  loaded: Pick<LoadedSettings, 'user' | 'workspace' | 'isTrusted'>,
):
  | {
      value: ServeWorkspaceNewSessionEffortMode;
      scope: ServeWorkspaceNewSessionPolicyScope;
    }
  | undefined {
  if (loaded.isTrusted) {
    const workspaceValue = parseEffortMode(
      readServeStringSetting(loaded.workspace.settings, 'newSessionEffort'),
    );
    if (workspaceValue !== undefined) {
      return { value: workspaceValue, scope: 'workspace' };
    }
  }
  const userValue = parseEffortMode(
    readServeStringSetting(loaded.user.settings, 'newSessionEffort'),
  );
  if (userValue !== undefined) {
    return { value: userValue, scope: 'user' };
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractOptionValues(rawOptions: unknown): PreviewReasoningSelection[] {
  if (!Array.isArray(rawOptions)) return [];
  const seen = new Set<PreviewReasoningSelection>();
  const values: PreviewReasoningSelection[] = [];
  const pushIfValid = (candidate: unknown) => {
    if (
      typeof candidate === 'string' &&
      VALID_REASONING_SELECTIONS.has(candidate as PreviewReasoningSelection)
    ) {
      const selection = candidate as PreviewReasoningSelection;
      if (!seen.has(selection)) {
        seen.add(selection);
        values.push(selection);
      }
    }
  };
  for (const entry of rawOptions) {
    if (!isRecord(entry)) continue;
    if (typeof entry['value'] === 'string') {
      pushIfValid(entry['value']);
    } else if (Array.isArray(entry['options'])) {
      for (const grouped of entry['options']) {
        if (isRecord(grouped)) pushIfValid(grouped['value']);
      }
    }
  }
  return values;
}

function findReasoningConfigOption(
  providers: readonly ServeWorkspaceProviderStatus[],
  targetModelId: string,
): Record<string, unknown> | undefined {
  for (const provider of providers) {
    for (const model of provider.models) {
      if (model.modelId !== targetModelId) continue;
      if (!Array.isArray(model.configOptions)) return undefined;
      for (const option of model.configOptions) {
        if (isRecord(option) && option['id'] === 'reasoning_effort') {
          return option;
        }
      }
      return undefined;
    }
  }
  return undefined;
}

function resolvePreviewReasoningEffort(
  effortMode: ServeWorkspaceNewSessionEffortMode,
  providers: readonly ServeWorkspaceProviderStatus[],
  targetModelId: string | undefined,
  loaded: BuildNewSessionPolicyPreviewInput['loaded'],
  environment: Readonly<NodeJS.ProcessEnv>,
): PreviewReasoningSelection | undefined {
  if (
    !targetModelId ||
    effortMode === 'default' ||
    effortMode === 'last-used' ||
    effortMode === 'inherit'
  ) {
    return undefined;
  }

  const option = findReasoningConfigOption(providers, targetModelId);
  if (!option) {
    return resolveEffortForModel(
      effortMode,
      capabilitiesForModelServiceId(loaded, environment, targetModelId),
    );
  }

  const values = extractOptionValues(option['options']);
  if (values.length === 0) return undefined;

  const meta = isRecord(option['_meta']) ? option['_meta'] : undefined;
  const reasoning = meta?.[META_KEYS.reasoning];
  const reasoningMeta = isRecord(reasoning) ? reasoning : undefined;
  const toggleOnly = reasoningMeta?.['toggleOnly'] === true;
  const canEnable = reasoningMeta?.['canEnable'] !== false;
  const enableValue =
    reasoningMeta?.['enableValue'] === REASONING_EFFORT_DEFAULT
      ? REASONING_EFFORT_DEFAULT
      : undefined;
  const blocksTierChange =
    enableValue === REASONING_EFFORT_DEFAULT || !canEnable;
  const canDisable = values.includes(REASONING_EFFORT_NONE);
  const efforts: ReasoningEffort[] =
    toggleOnly || blocksTierChange
      ? []
      : values
          .filter((value): value is ReasoningEffort =>
            (REASONING_EFFORT_TIERS as readonly string[]).includes(value),
          )
          .sort(
            (a, b) => REASONING_EFFORT_RANKS[a] - REASONING_EFFORT_RANKS[b],
          );
  const capabilities: ModelEffortCapabilities = {
    supported: true,
    toggleOnly,
    canDisable,
    ...(blocksTierChange ? { blocksTierChange: true } : {}),
    ...(!canEnable ? { canEnable: false } : {}),
    efforts,
  };
  return resolveEffortForModel(effortMode, capabilities);
}

export function buildNewSessionPolicyPreview(
  input: BuildNewSessionPolicyPreviewInput,
): ServeWorkspaceNewSessionPolicyPreview | undefined {
  const {
    loaded,
    environment,
    models,
    providers,
    currentAcpModelId,
    discoveredSubscriptionModelIds = [],
    subscriptionSignedIn,
  } = input;

  const scopedModel = readScopedModelSetting(loaded);
  const scopedEffort = readScopedEffortSetting(loaded);

  let modelMode: ServeWorkspaceNewSessionModelMode = 'default';
  let modelId: string | undefined;
  let modelScope: ServeWorkspaceNewSessionPolicyScope | undefined;

  if (scopedModel && scopedModel.value !== 'default') {
    modelScope = scopedModel.scope;
    if (scopedModel.value === 'last-used' || scopedModel.value === 'inherit') {
      modelMode = scopedModel.value;
    } else {
      const enforcedType = loaded.merged.security?.auth?.enforcedType;
      const currentAuth =
        loaded.merged.security?.auth?.selectedType ??
        getAuthTypeFromEnv({ ...environment });
      const matched = filterModelEntriesForDisplay(
        buildAcpModelOptions(models),
        subscriptionSignedIn,
      )
        .filter(
          ({ model }) =>
            !model.isRuntimeModel &&
            !model.visionOnly &&
            (!enforcedType || model.authType === enforcedType) &&
            (model.authType !== AuthType.QWEN_OAUTH ||
              currentAuth === AuthType.QWEN_OAUTH) &&
            (model.authType !== AuthType.QWEN_SUBSCRIPTION ||
              discoveredSubscriptionModelIds.includes(model.id)),
        )
        .find(
          ({ model }) =>
            channelHash(
              model.authType,
              model.id,
              effectiveChannelBaseUrl(model, loaded, environment),
              model.envKey,
            ) === scopedModel.value,
        );
      if (matched) {
        modelMode = 'pinned';
        modelId = matched.modelId;
      } else {
        modelMode = 'unavailable';
      }
    }
  }

  let effortMode: ServeWorkspaceNewSessionEffortMode = 'default';
  let effortScope: ServeWorkspaceNewSessionPolicyScope | undefined;
  if (scopedEffort && scopedEffort.value !== 'default') {
    effortMode = scopedEffort.value;
    effortScope = scopedEffort.scope;
  }

  if (modelMode === 'default' && effortMode === 'default') {
    return undefined;
  }

  const targetPreviewModelId =
    modelMode === 'pinned'
      ? modelId
      : modelMode === 'default'
        ? currentAcpModelId
        : undefined;

  const reasoningEffort = resolvePreviewReasoningEffort(
    effortMode,
    providers,
    targetPreviewModelId,
    loaded,
    environment,
  );

  return {
    modelMode,
    ...(modelId !== undefined ? { modelId } : {}),
    ...(modelScope !== undefined ? { modelScope } : {}),
    effortMode,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(effortScope !== undefined ? { effortScope } : {}),
  };
}
