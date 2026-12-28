/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isPositiveReasoningBudget,
  mandatoryReasoningLadder,
  normalizeMandatoryReasoning,
  normalizeReasoningEffort,
  parseModelReasoningCapabilities,
  REASONING_EFFORT_TIERS,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
  clampReasoningEffort,
  reasoningEffortsForCapability,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  resolveModelPreferenceReasoning,
  type ModelPreference,
} from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { isOpenRouterHostname } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/provider/openrouter.js';
import type {
  Config,
  ContentGeneratorConfig,
  ReasoningEffort,
} from '@qwen-code/qwen-code-core';
import {
  resolveReasoningForModel,
  getEffectiveReasoning,
  getGenericEffortOverride,
  hasGenericEffortMapping,
  hasNestedReasoningOverride,
  resolveProfilelessEffort,
  hasOpenRouterReasoningEffortOverride,
  type ReasoningProfile,
  type ResolvedReasoning,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { getBuiltinKimiK3Reasoning } from '@qwen-code/qwen-code-core/core/kimi-reasoning.js';
import { getDeepSeekReasoningState } from '@qwen-code/qwen-code-core/core/deepseek-reasoning.js';
import { getRequestModel } from '@qwen-code/qwen-code-core/core/request-model.js';
import {
  isQwen4NativeEffortModel,
  isQwenReasoningModel,
  isTieredEffortQwenPrefix,
  qwenReasoningModelId,
} from '@qwen-code/qwen-code-core/core/modalityDefaults.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { SubscriptionThinkingStrength } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { formatReasoningEffortBudget } from '../utils/reasoning-display.js';
import {
  RequestError,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import {
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_NONE,
  getDefaultReasoningConfig,
  type ReasoningSelection,
} from '@qwen-code/settings/config/reasoning-preferences.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { ACP_ROUTE_ID_PREFIX } from '../utils/acpModelUtils.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';

export {
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_NONE,
  getDefaultReasoningConfig,
};
export type { ReasoningSelection };
export type { ReasoningSelectionPersistedKey } from '@qwen-code/acp-bridge/sessionStartupConfig';

export type ModelReasoningConfiguration = (
  | {
      readonly thinking: true;
      readonly toggleOnly: true;
      readonly canDisable?: false;
    }
  | {
      readonly thinking: true;
      readonly toggleOnly?: false;
      readonly efforts: readonly ReasoningEffort[];
      readonly defaultEffort?: ReasoningEffort;
      readonly defaultEnabled?: boolean;
      readonly canDisable?: false;
    }
) & { readonly profile?: ReasoningProfile };

const MODEL_CONFIGURATIONS: Readonly<
  Record<string, { readonly reasoning?: ModelReasoningConfiguration }>
> = {
  'qwen3.5-plus': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.6-plus': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.6-flash': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.7-plus': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.7-max': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.8-max': {
    reasoning: {
      thinking: true,
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    },
  },
  'qwen3.8-flash': {
    reasoning: {
      thinking: true,
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    },
  },
  'qwen4-max': {
    reasoning: {
      thinking: true,
      efforts: ['low', 'high', 'xhigh'],
      defaultEffort: 'high',
    },
  },
};

export {
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  SEED_REASONING_DEFAULT_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';

export const REASONING_EFFORT_NAMES: Record<ReasoningEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

export type ModelReasoningConfigState = {
  enabled?: boolean;
  effort?: ReasoningEffort;
  thinkingMandatory?: boolean;
  fallback?: 'provider' | 'custom';
  fixed?: boolean;
  enableValue?: typeof REASONING_EFFORT_DEFAULT;
  canEnable?: false;
};

export function getGptReasoningOverrideState(
  generation: ContentGeneratorConfig,
  configuredReasoning?: ModelReasoningConfiguration,
  config?: Pick<Config, 'getResolvedModelConfig'>,
):
  | {
      enabled: boolean;
      effort?: ReasoningEffort;
      useDefaultEffort: boolean;
      blocksTierChange: true;
    }
  | undefined {
  const model = getRequestModel(generation);
  const capabilities = getGptReasoningCapabilities(model);
  const profile = configuredReasoning?.profile;
  if ((!capabilities && !profile) || generation.reasoning === false) {
    return undefined;
  }
  if (
    profile &&
    profile !== 'openai-effort' &&
    profile !== 'openai-reasoning'
  ) {
    return undefined;
  }
  const reasoning = getModelConfiguration(
    model,
    configuredReasoning,
  )?.reasoning;
  const defaultEnabled =
    !reasoning || reasoning.toggleOnly || reasoning.defaultEnabled !== false;
  const efforts =
    reasoning && !reasoning.toggleOnly
      ? reasoning.efforts
      : (capabilities?.efforts ?? REASONING_EFFORT_TIERS);
  const responsesWire = generation.authType === AuthType.USE_OPENAI_RESPONSES;
  const responsesConfiguredEffort =
    responsesWire &&
    generation.reasoning &&
    typeof generation.reasoning === 'object' &&
    typeof generation.reasoning.effort === 'string'
      ? generation.reasoning.effort
      : undefined;
  const raw = responsesWire
    ? { ...generation.extra_body }
    : { ...generation.samplingParams, ...generation.extra_body };
  // Responses fills extra_body.reasoning only when the configured effort did
  // not already produce `reasoning`; the flat reasoning_effort still forwards.
  if (responsesConfiguredEffort !== undefined) {
    delete raw['reasoning'];
  }
  const flat = raw['reasoning_effort'];
  const nested = raw['reasoning'] as
    | { enabled?: boolean; effort?: unknown; max_tokens?: number }
    | false
    | null
    | undefined;
  const isOpenRouterHost = isOpenRouterHostname(generation);
  const openRouter = profile === 'openai-reasoning' || isOpenRouterHost;
  const thinkingMandatory =
    (model === generation.model && generation.thinkingMandatory === true) ||
    reasoning?.canDisable === false ||
    capabilities?.thinkingMandatory === true;
  const parsedConfigured = parseModelReasoningCapabilities(configuredReasoning);
  const restoresMandatoryDefault = Boolean(
    profile || (parsedConfigured && !parsedConfigured.toggleOnly),
  );
  const removedFlatNone = thinkingMandatory && flat === REASONING_EFFORT_NONE;
  if (!openRouter && !isReasoningEffortPlaceholder(flat) && !removedFlatNone) {
    const effort = efforts.find((tier) => tier === flat);
    return {
      enabled: flat !== REASONING_EFFORT_NONE,
      ...(effort ? { effort } : {}),
      useDefaultEffort: effort === undefined,
      blocksTierChange: true,
    };
  }
  if (nested === undefined) {
    const suppressedConfiguredTier = openRouter
      ? getBuiltinKimiK3Reasoning({ ...generation, model })
        ? !removedFlatNone &&
          hasOpenRouterReasoningEffortOverride(config, generation, model)
        : !parsedConfigured &&
          !isReasoningEffortPlaceholder(
            generation.samplingParams?.['reasoning_effort'],
          ) &&
          !isReasoningEffortPlaceholder(flat)
      : removedFlatNone && !restoresMandatoryDefault;
    const effort = removedFlatNone
      ? undefined
      : efforts.find((tier) => tier === flat);
    return suppressedConfiguredTier
      ? {
          enabled: removedFlatNone
            ? defaultEnabled
            : flat !== REASONING_EFFORT_NONE,
          ...(effort ? { effort } : {}),
          useDefaultEffort: effort === undefined,
          blocksTierChange: true,
        }
      : undefined;
  }
  const nestedObject =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? nested
      : undefined;
  const nestedEffort = nestedObject?.effort;
  const hasExplicitNestedEffort =
    typeof nestedEffort === 'string' &&
    nestedEffort.length > 0 &&
    nestedEffort !== REASONING_EFFORT_NONE;
  const hasPositiveMaxTokens = isPositiveReasoningBudget(
    nestedObject?.max_tokens,
  );
  const effort = nestedObject
    ? efforts.find((tier) => tier === nestedObject.effort)
    : undefined;
  const isNestedDisable =
    nested === false ||
    nestedObject?.enabled === false ||
    nestedObject?.effort === REASONING_EFFORT_NONE;
  if (thinkingMandatory && isNestedDisable) {
    // Same reconciliation the pipeline applies to the wire, on every host:
    // a real flat tier wins, then the cleaned nested payload (budget beats
    // tier), both clamped against the one ladder the pipeline clamps against.
    const ladder = mandatoryReasoningLadder(model, reasoning);
    if (!removedFlatNone && !isReasoningEffortPlaceholder(flat)) {
      const flatEffort = ladder.find((tier) => tier === flat);
      return {
        enabled: flat !== REASONING_EFFORT_NONE,
        ...(flatEffort ? { effort: flatEffort } : {}),
        useDefaultEffort: flatEffort === undefined,
        blocksTierChange: true,
      };
    }
    const cleaned = normalizeMandatoryReasoning(nestedObject ?? {}, ladder);
    const cleanedEffort = ladder.find((tier) => tier === cleaned['effort']);
    if (cleanedEffort) {
      return {
        enabled: true,
        effort: cleanedEffort,
        useDefaultEffort: false,
        blocksTierChange: true,
      };
    }
    if (isPositiveReasoningBudget(cleaned['max_tokens'])) {
      return {
        enabled: true,
        useDefaultEffort: true,
        blocksTierChange: true,
      };
    }
    if (restoresMandatoryDefault) {
      return undefined;
    }
    return {
      enabled: true,
      useDefaultEffort: true,
      blocksTierChange: true,
    };
  }
  if (!openRouter || nested === null) {
    return {
      enabled: defaultEnabled,
      useDefaultEffort: true,
      blocksTierChange: true,
    };
  }
  const enabled = isNestedDisable
    ? false
    : nestedObject?.enabled === true ||
        hasExplicitNestedEffort ||
        hasPositiveMaxTokens
      ? true
      : defaultEnabled;
  return {
    enabled,
    ...(effort ? { effort } : {}),
    useDefaultEffort: effort === undefined,
    blocksTierChange: true,
  };
}

export function resolvePersistedReasoningConfigState(
  modelId: string | undefined,
  value: unknown,
  thinkingMandatory = false,
  reasoning?: ModelReasoningConfiguration,
): ModelReasoningConfigState {
  const gptReasoning = getGptReasoningCapabilities(modelId);
  thinkingMandatory ||=
    getModelConfiguration(modelId, reasoning)?.reasoning?.canDisable === false;
  let selection = parseReasoningSelection(value);
  if (
    ((reasoning?.profile && !reasoning.toggleOnly) ||
      (gptReasoning && !parseModelReasoningCapabilities(reasoning))) &&
    selection &&
    selection !== REASONING_EFFORT_NONE &&
    selection !== REASONING_EFFORT_DEFAULT
  ) {
    selection = clampReasoningEffort(
      selection,
      reasoning && !reasoning.toggleOnly
        ? reasoning.efforts
        : gptReasoning!.efforts,
    );
  }
  if (
    !selection ||
    selection === REASONING_EFFORT_DEFAULT ||
    !isReasoningSelectionSupported(
      modelId,
      selection,
      thinkingMandatory,
      reasoning,
    )
  ) {
    return { thinkingMandatory };
  }
  return selection === REASONING_EFFORT_NONE
    ? { enabled: false, thinkingMandatory }
    : { enabled: true, effort: selection, thinkingMandatory };
}

export function getModelConfiguration(
  modelId: string | undefined,
  reasoning?: ModelReasoningConfiguration,
):
  | {
      readonly reasoning?: ModelReasoningConfiguration;
    }
  | undefined {
  const configured = parseModelReasoningCapabilities(reasoning);
  const gpt = getGptReasoningCapabilities(modelId);
  return configured
    ? {
        reasoning:
          !reasoning?.profile && gpt?.thinkingMandatory
            ? { ...configured, canDisable: false }
            : configured,
      }
    : gpt
      ? {
          reasoning: {
            thinking: true,
            efforts: gpt.efforts,
            defaultEffort: gpt.defaultEffort,
            defaultEnabled: gpt.defaultEnabled,
            ...(gpt.thinkingMandatory ? { canDisable: false } : {}),
          },
        }
      : modelId
        ? qwenManifest(modelId)
        : undefined;
}

function qwenManifest(modelId: string) {
  const id = qwenReasoningModelId(modelId);
  return (
    MODEL_CONFIGURATIONS[id] ??
    (isTieredEffortQwenPrefix(id) ? tieredQwenManifest(id) : undefined)
  );
}

/**
 * Prefix fallback for tiered Qwen ids without an exact manifest row (dated
 * snapshots, `-latest` aliases, quantized local weights). Models on the Qwen4
 * native ladder (`qwen4-max*`, `qwen4-35b*`) take `low/high/xhigh` (default
 * `high`); other `qwen4*` routes and the invitation-only latest-series previews
 * keep the stable `qwen3.8-max` ladder, so existing models retain their shipped
 * effort controls.
 */
function tieredQwenManifest(
  modelId: string,
): { readonly reasoning?: ModelReasoningConfiguration } | undefined {
  return isQwen4NativeEffortModel(modelId)
    ? MODEL_CONFIGURATIONS['qwen4-max']
    : MODEL_CONFIGURATIONS['qwen3.8-max'];
}

/**
 * Routed (opaque) selectors keep their effort controls when the manifest
 * carries a tiered contract for the model: the new Qwen prefixes and the
 * stable tiered family they inherit their ladder from. Toggle-only manifest
 * entries stay on the generic route guard.
 */
export function hasTieredManifestReasoning(
  modelId: string | undefined,
): boolean {
  if (!modelId) return false;
  const entry = qwenManifest(modelId)?.reasoning;
  return !!entry && !entry.toggleOnly;
}

export function getConfiguredModelReasoning(
  config: Config,
  modelId = config.getModel?.(),
  fallbackToManifest = true,
): ModelReasoningConfiguration | undefined {
  if (
    !modelId ||
    config.getActiveRuntimeModelSnapshot?.() ||
    config.getModel?.().startsWith(ACP_ROUTE_ID_PREFIX)
  ) {
    return undefined;
  }
  const active = config.getContentGeneratorConfig?.();
  const generation = {
    ...active,
    model: active?.model ?? modelId,
    authType: active?.authType ?? config.getAuthType?.(),
    baseUrl:
      active?.baseUrl ?? config.getCurrentModelRegistryBaseUrl?.() ?? undefined,
  };
  const reasoning = resolveReasoningForModel(config, generation, modelId);
  const requestModel = getRequestModel(generation, modelId);
  return (
    reasoning ??
    (fallbackToManifest
      ? getModelConfiguration(requestModel)?.reasoning
      : undefined)
  );
}

export function getReasoningEffortsForConfig(
  config: Config,
): readonly ReasoningEffort[] {
  const modelId = config.getModel?.();
  // One tier rule for `/effort` and a workflow agent's per-call effort, but the
  // lookup must include the built-in tables like the model dialog's controls
  // do: skipping them offered the whole ladder for models whose tiers are
  // already known, and persisted a tier the wire then re-tiered (#17411).
  return reasoningEffortsForCapability(
    getConfiguredModelReasoning(config, modelId),
  );
}

export function getThinkingStrengthForConfig(
  config: Config,
): SubscriptionThinkingStrength | undefined {
  if (config.getActiveRuntimeModelSnapshot?.()) return undefined;
  const generation = config.getContentGeneratorConfig?.();
  const authType = generation?.authType ?? config.getAuthType?.();
  const model = getRequestModel(generation ?? {}, config.getModel?.());
  if (authType !== AuthType.QWEN_SUBSCRIPTION || !model) return undefined;
  return config.getResolvedModelConfig?.(
    authType,
    model,
    config.getCurrentModelRegistryBaseUrl?.() ?? generation?.baseUrl,
  )?.thinkingStrength;
}

export function getDeclaredEffortState(
  generation: ContentGeneratorConfig,
  resolved: ResolvedReasoning | undefined,
  defaultDisabled = generation.reasoning === false,
): ModelReasoningConfigState | undefined {
  if (
    !resolved ||
    resolved.toggleOnly ||
    !hasGenericEffortMapping(generation, resolved)
  )
    return undefined;
  const raw = getGenericEffortOverride(generation, resolved);
  const disabled =
    generation.reasoning === false &&
    resolved.canDisable !== false &&
    !generation.thinkingMandatory;
  if (raw !== undefined && (raw === 'none' || (disabled && defaultDisabled)))
    return { enabled: false, canEnable: false, fixed: true };
  if (raw !== undefined) {
    const effort =
      raw !== 'custom' && resolved.efforts.includes(raw) ? raw : undefined;
    if (!disabled && effort && !hasNestedReasoningOverride(generation))
      return { enabled: true, effort };
    return {
      fixed: true,
      enabled: !disabled,
      effort,
      enableValue: REASONING_EFFORT_DEFAULT,
      ...(effort ? {} : { fallback: 'custom' as const }),
    };
  }
  if (disabled) return { enabled: false };
  const selected = generation.reasoning && generation.reasoning.effort;
  if (!selected || resolved.efforts.includes(selected)) return undefined;
  const effort = resolveProfilelessEffort(
    resolved,
    selected,
    getRequestModel(generation),
  );
  return effort ? { effort } : { fallback: 'provider' };
}

export function getReasoningEffortForDisplay(
  config: Config,
): ReasoningEffort | undefined {
  const generation = config.getContentGeneratorConfig?.();
  if (generation?.authType === AuthType.QWEN_SUBSCRIPTION) {
    const reasoning = getReasoningForDisplay(config, generation);
    return reasoning ? reasoning.effort : undefined;
  }
  const effort = config.getReasoningEffort?.();
  if (effort && generation) {
    const resolved = resolveReasoningForModel(config, generation);
    if (resolved?.profile === 'deepseek-anthropic') {
      const reasoning = getEffectiveReasoning(
        {
          ...generation,
          reasoning: { ...(generation.reasoning || {}), effort },
        },
        resolved,
      );
      return reasoning ? reasoning.effort : undefined;
    }
  }
  return effort;
}

export function parseReasoningSelection(
  value: unknown,
): ReasoningSelection | undefined {
  if (value === REASONING_EFFORT_NONE || value === REASONING_EFFORT_DEFAULT) {
    return value;
  }
  return REASONING_EFFORT_TIERS.find((tier) => tier === value);
}

export function validateReasoningSelection(
  value: unknown,
  option: SelectConfigOption | undefined,
  modelReasoning: ModelReasoningConfiguration | undefined,
  generation: ContentGeneratorConfig,
  resolved: ResolvedReasoning | undefined,
) {
  const selected = parseReasoningSelection(value);
  const raw = getGenericEffortOverride(generation, resolved);
  const fixed = raw !== undefined && hasNestedReasoningOverride(generation);
  if (
    fixed &&
    selected &&
    selected !== REASONING_EFFORT_NONE &&
    selected !== REASONING_EFFORT_DEFAULT &&
    selected !== raw
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Remove the reasoning override in extra_body or samplingParams before selecting an effort.',
    );
  }
  const choices =
    option?.options.flatMap((choice) =>
      'value' in choice
        ? [choice.value]
        : choice.options.map((nested) => nested.value),
    ) ?? [];
  if (
    !option ||
    !selected ||
    (!choices.includes(selected) &&
      (selected !== REASONING_EFFORT_DEFAULT ||
        (raw !== undefined && option.currentValue === REASONING_EFFORT_NONE)))
  ) {
    const allowedChoices = modelReasoning
      ? choices
      : [
          REASONING_EFFORT_DEFAULT,
          ...choices.filter((choice) => choice !== REASONING_EFFORT_DEFAULT),
        ];
    throw RequestError.invalidParams(
      undefined,
      option
        ? `Unknown reasoning effort: ${String(value)}. Choose one of: ${allowedChoices.join(', ')}`
        : 'Reasoning is not supported by the current model',
    );
  }
  return { selected, raw, fixed };
}

export function isReasoningSelectionSupported(
  modelId: string | undefined,
  selection: ReasoningSelection,
  thinkingMandatory = false,
  configuredReasoning?: ModelReasoningConfiguration,
): boolean {
  if (!modelId) return false;
  const reasoning = getModelConfiguration(
    modelId,
    configuredReasoning,
  )?.reasoning;
  if (!reasoning?.thinking && isQwenReasoningModel(modelId)) return false;
  if (selection === REASONING_EFFORT_DEFAULT) return true;
  if (selection === REASONING_EFFORT_NONE) {
    return reasoning?.canDisable !== false && !thinkingMandatory;
  }
  return reasoning?.thinking
    ? !reasoning.toggleOnly && reasoning.efforts?.includes(selection) === true
    : REASONING_EFFORT_TIERS.includes(selection);
}

export function clearReasoningRequestOverrides(
  generation: ContentGeneratorConfig,
  config?: Pick<Config, 'getResolvedModelConfig'>,
): void {
  const deepSeek = getDeepSeekReasoningState(
    generation,
    resolveReasoningForModel(config, generation),
  );
  if (
    getGptReasoningCapabilities(getRequestModel(generation)) ||
    getGptReasoningOverrideState(
      generation,
      resolveReasoningForModel(config, generation),
      config,
    )?.blocksTierChange
  )
    return;
  for (const source of ['extra_body', 'samplingParams'] as const) {
    const layer = generation[source];
    if (!layer) continue;
    const next = { ...layer };
    delete next['enable_thinking'];
    delete next['reasoning_effort'];
    delete next['thinking_budget'];
    if (deepSeek) {
      delete next['thinking'];
      const reasoning = next['reasoning'];
      if (
        reasoning &&
        typeof reasoning === 'object' &&
        !Array.isArray(reasoning)
      ) {
        const { effort: _effort, ...rest } = reasoning as Record<
          string,
          unknown
        >;
        if (Object.keys(rest).length) next['reasoning'] = rest;
        else delete next['reasoning'];
      }
    }
    generation[source] = next;
  }
}

// A session choice belongs to the session. Never copy it into a route that
// already supplies its own request fields, or discard it for the next route.
export function restoreFixedReasoningSelection(
  config: Config,
  settings: LoadedSettings,
  sessionSelection: ReasoningSelection | undefined,
): boolean {
  const generation = config.getContentGeneratorConfig?.();
  if (!generation || !hasNestedReasoningOverride(generation)) return false;
  const resolved = resolveReasoningForModel(config, generation);
  if (getGenericEffortOverride(generation, resolved) === undefined)
    return false;
  // Auth already loaded explicit preferences. Leave them intact.
  const selection = sessionSelection ?? settings.merged.model?.reasoningEffort;
  const systemDisabled = isSystemReasoningPolicyDisabled(config, settings);
  if (
    !sessionSelection &&
    selection !== REASONING_EFFORT_NONE &&
    !systemDisabled
  )
    return true;
  const defaultReasoning = getDefaultReasoningConfig(config, settings);
  const systemEnabled = isSystemReasoningPolicyEnabled(config, settings);
  const canDisable =
    !generation.thinkingMandatory && resolved?.canDisable !== false;
  if (systemDisabled && !canDisable) return true;
  const effectiveDefaultReasoning =
    defaultReasoning === false && systemEnabled ? {} : defaultReasoning;
  const off =
    canDisable &&
    !systemEnabled &&
    (selection === REASONING_EFFORT_NONE || systemDisabled);
  applyReasoningSelection(
    config,
    off ? REASONING_EFFORT_NONE : REASONING_EFFORT_DEFAULT,
    effectiveDefaultReasoning,
  );
  return true;
}

export function isSystemReasoningPolicyDisabled(
  config: Config,
  settings: LoadedSettings | undefined,
): boolean {
  const modelKey = config.getModelPreferenceKey?.({ includeInactive: true });
  return (
    modelKey !== undefined &&
    settings?.system?.settings?.model?.preferences?.[modelKey]?.reasoning
      ?.enabled === false
  );
}

export function isSystemReasoningPolicyEnabled(
  config: Config,
  settings: LoadedSettings | undefined,
): boolean {
  const modelKey = config.getModelPreferenceKey?.({ includeInactive: true });
  return (
    modelKey !== undefined &&
    settings?.system?.settings?.model?.preferences?.[modelKey]?.reasoning
      ?.enabled === true
  );
}

export function isReasoningOffBySavedPreference(
  config: Config,
  settings: LoadedSettings | undefined,
  defaultReasoning: ContentGeneratorConfig['reasoning'],
): boolean {
  if (defaultReasoning === false) return false;
  if (isSystemReasoningPolicyDisabled(config, settings)) return false;
  const source = config.getContentGeneratorConfigSources?.()?.['reasoning'];
  if (
    source?.kind === 'programmatic' &&
    source.detail === 'reasoning selection'
  ) {
    return true;
  }
  return (
    source?.kind === 'settings' &&
    (source.settingsPath === 'model.preferences' ||
      source.settingsPath === 'model.reasoningEffort')
  );
}

export function applyReasoningSelection(
  config: Config,
  selection: ReasoningSelection,
  defaultReasoning?: ContentGeneratorConfig['reasoning'],
  options?: { toggleOnly?: boolean },
): void {
  const apply = (
    generation: Partial<ContentGeneratorConfig> | undefined,
  ): void => {
    if (!generation) return;
    if (selection === REASONING_EFFORT_NONE) {
      generation.reasoning = false;
      return;
    }
    if (selection === REASONING_EFFORT_DEFAULT) {
      if (options?.toggleOnly && defaultReasoning === false) {
        generation.reasoning = {};
        return;
      }
      if (defaultReasoning !== undefined) {
        generation.reasoning = defaultReasoning
          ? { ...defaultReasoning }
          : false;
        return;
      }
      if (!generation.reasoning) {
        generation.reasoning = undefined;
        return;
      }
      const next = { ...generation.reasoning };
      delete next.effort;
      generation.reasoning = Object.keys(next).length > 0 ? next : undefined;
      return;
    }
    generation.reasoning = {
      ...(generation.reasoning || defaultReasoning || {}),
      effort: selection,
    };
  };

  const live = config.getContentGeneratorConfig?.();
  apply(live);
  const modelsConfig = config.getModelsConfig?.();
  const rebuildable = modelsConfig?.getGenerationConfig?.();
  if (rebuildable !== live) apply(rebuildable);
  for (const sources of [
    config.getContentGeneratorConfigSources?.(),
    modelsConfig?.getGenerationConfigSources?.(),
  ]) {
    if (!sources) continue;
    if (selection === REASONING_EFFORT_NONE) {
      sources['reasoning'] = {
        kind: 'programmatic',
        detail: 'reasoning selection',
      };
    } else {
      delete sources['reasoning'];
    }
  }
}

type SelectConfigOption = Extract<SessionConfigOption, { type: 'select' }>;

export function buildModelReasoningConfigOption(
  modelId: string | undefined,
  state: ModelReasoningConfigState = {},
  configuredReasoning?: ModelReasoningConfiguration,
  thinkingStrength?: SubscriptionThinkingStrength,
): SelectConfigOption | undefined {
  const reasoning = getModelConfiguration(
    modelId,
    configuredReasoning,
  )?.reasoning;
  if (!reasoning?.thinking) return undefined;
  const canDisable =
    reasoning.canDisable !== false && state.thinkingMandatory !== true;
  const enabled =
    state.enabled ??
    (state.effort !== undefined ||
      reasoning.toggleOnly ||
      reasoning.defaultEnabled !== false);
  const effort =
    state.effort &&
    !reasoning.toggleOnly &&
    (configuredReasoning?.profile ||
      (getGptReasoningCapabilities(modelId) &&
        !parseModelReasoningCapabilities(configuredReasoning)))
      ? clampReasoningEffort(state.effort, reasoning.efforts)
      : state.effort;
  const currentValue =
    !enabled && canDisable
      ? REASONING_EFFORT_NONE
      : reasoning.toggleOnly || state.fallback
        ? REASONING_EFFORT_DEFAULT
        : (reasoning.efforts.find((candidate) => candidate === effort) ??
          reasoning.defaultEffort ??
          REASONING_EFFORT_DEFAULT);

  // Fixed input may be switched off and restored, but cannot be re-tiered.
  const toggleOnly =
    reasoning.toggleOnly || (state.fixed && (!enabled || !effort));
  return {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    description: `Thinking and reasoning effort for ${modelId}`,
    category: 'thought_level',
    type: 'select',
    currentValue,
    options: [
      ...(canDisable
        ? [
            {
              value: REASONING_EFFORT_NONE,
              name: 'Thinking off',
              description: 'Disable thinking for this session',
            },
          ]
        : []),
      ...(state.fixed && state.canEnable === false
        ? []
        : toggleOnly
          ? [
              {
                value: REASONING_EFFORT_DEFAULT,
                name:
                  state.fallback === 'custom'
                    ? 'Custom override'
                    : 'Thinking on',
                description: state.fixed
                  ? 'Use the configured reasoning override'
                  : 'Use the model or provider thinking default',
              },
            ]
          : [
              ...(state.fixed || (reasoning.defaultEffort && !state.fallback)
                ? []
                : [
                    {
                      value: REASONING_EFFORT_DEFAULT,
                      name: 'Default',
                      description: 'Use the model or provider default',
                    },
                  ]),
              ...(state.fixed && effort ? [effort] : reasoning.efforts).map(
                (effort) => ({
                  value: effort,
                  name: REASONING_EFFORT_NAMES[effort],
                  description:
                    formatReasoningEffortBudget(effort, thinkingStrength) ??
                    'Apply this effort to the next request',
                }),
              ),
            ]),
    ],
    _meta: {
      [META_KEYS.reasoning]: toggleOnly
        ? {
            toggleOnly: true,
            ...(state.canEnable === false ? { canEnable: false } : {}),
            ...(canDisable ? {} : { thinkingMandatory: true }),
          }
        : {
            ...(state.enableValue ? { enableValue: state.enableValue } : {}),
            ...(state.canEnable === false ? { canEnable: false } : {}),
            ...(reasoning.defaultEffort && !state.fallback && !state.fixed
              ? { defaultEffort: reasoning.defaultEffort }
              : {}),
            ...(canDisable ? {} : { thinkingMandatory: true }),
          },
    },
  };
}

export function buildModelReasoningConfigPreview(
  modelId: string | undefined,
  state: ModelReasoningConfigState = {},
  configuredReasoning?: ModelReasoningConfiguration,
  generation?: ContentGeneratorConfig,
  thinkingStrength?: SubscriptionThinkingStrength,
): SelectConfigOption[] | undefined {
  const reasoning = getModelConfiguration(
    modelId,
    configuredReasoning,
  )?.reasoning;
  if (!reasoning?.thinking) return undefined;
  const effectiveReasoning =
    state.enabled === false
      ? false
      : state.enabled === true
        ? { effort: state.effort }
        : generation?.reasoning;
  const override =
    generation &&
    getGptReasoningOverrideState(
      {
        ...generation,
        reasoning: effectiveReasoning,
      },
      configuredReasoning,
    );
  if (
    configuredReasoning?.profile &&
    override?.enabled &&
    override.useDefaultEffort
  ) {
    return undefined;
  }
  const enableOverride =
    generation &&
    getGptReasoningOverrideState(
      { ...generation, reasoning: undefined },
      configuredReasoning,
    );
  const requestedEffort =
    state.effort ??
    (effectiveReasoning ? effectiveReasoning.effort : undefined);
  const subscriptionEffort =
    generation?.authType === AuthType.QWEN_SUBSCRIPTION &&
    !reasoning.toggleOnly &&
    effectiveReasoning !== false &&
    requestedEffort
      ? clampReasoningEffort(requestedEffort, reasoning.efforts)
      : undefined;
  const option = buildModelReasoningConfigOption(
    modelId,
    {
      ...state,
      ...(subscriptionEffort ? { effort: subscriptionEffort } : {}),
      ...(override
        ? {
            enabled: override.enabled,
            effort: override.useDefaultEffort ? undefined : override.effort,
          }
        : {}),
      ...(enableOverride?.blocksTierChange
        ? {
            ...(effectiveReasoning === false ? { enabled: false } : {}),
            ...(enableOverride.enabled && generation?.reasoning !== false
              ? { enableValue: REASONING_EFFORT_DEFAULT }
              : { canEnable: false as const }),
          }
        : {}),
    },
    configuredReasoning,
    thinkingStrength,
  );
  return option ? [option] : undefined;
}

export function buildModelReasoningRoutePreview(
  generation: ContentGeneratorConfig,
  reasoning: ResolvedReasoning | undefined,
  selection: unknown,
  opaqueRoute = false,
  preference?: ModelPreference['reasoning'],
  thinkingStrength?: SubscriptionThinkingStrength,
): SelectConfigOption[] | undefined {
  const model = getRequestModel(generation);
  const thinkingMandatory =
    model === generation.model && generation.thinkingMandatory === true;
  const qwenManifest =
    reasoning === undefined && hasTieredManifestReasoning(model)
      ? (getModelConfiguration(model)?.reasoning as
          | ResolvedReasoning
          | undefined)
      : undefined;
  const routeReasoning = reasoning ?? qwenManifest;
  if (
    opaqueRoute &&
    generation.authType !== AuthType.QWEN_SUBSCRIPTION &&
    !routeReasoning?.profile &&
    !hasGenericEffortMapping(generation, reasoning) &&
    !qwenManifest &&
    !getDeepSeekReasoningState(generation, routeReasoning)
  )
    return undefined;
  if (preference) {
    const capability = getModelConfiguration(model, routeReasoning)?.reasoning;
    generation = {
      ...generation,
      reasoning: resolveModelPreferenceReasoning(
        generation.reasoning,
        preference,
        selection === REASONING_EFFORT_NONE
          ? selection
          : normalizeReasoningEffort(
              typeof selection === 'string' ? selection : undefined,
            ),
        !thinkingMandatory && capability?.canDisable !== false,
        routeReasoning ?? getGptReasoningCapabilities(model),
      ),
    };
    selection = undefined;
  }
  const parsedSelection = parseReasoningSelection(selection);
  const usesConfiguredState =
    !parsedSelection ||
    parsedSelection === REASONING_EFFORT_DEFAULT ||
    !isReasoningSelectionSupported(
      model,
      parsedSelection,
      thinkingMandatory,
      routeReasoning,
    );
  const effectiveGeneration =
    parsedSelection &&
    parsedSelection !== REASONING_EFFORT_DEFAULT &&
    parsedSelection !== REASONING_EFFORT_NONE &&
    generation.reasoning !== false
      ? {
          ...generation,
          reasoning: { ...generation.reasoning, effort: parsedSelection },
        }
      : generation;
  // On activation ACP clears replaceable flat fields for a supported selection.
  if (
    !usesConfiguredState &&
    effectiveGeneration !== generation &&
    !hasNestedReasoningOverride(generation) &&
    getGenericEffortOverride(generation, reasoning) !== undefined
  ) {
    clearReasoningRequestOverrides(effectiveGeneration);
  }
  let deepSeekState = usesConfiguredState
    ? getDeepSeekReasoningState(effectiveGeneration, routeReasoning)
    : undefined;
  if (
    !deepSeekState &&
    usesConfiguredState &&
    routeReasoning?.profile === 'deepseek-anthropic'
  ) {
    const effective = getEffectiveReasoning(
      effectiveGeneration,
      routeReasoning,
    );
    deepSeekState =
      effective === false
        ? { enabled: false }
        : effective?.effort
          ? { enabled: true, effort: effective.effort }
          : undefined;
  }
  return buildModelReasoningConfigPreview(
    model,
    {
      enabled: generation.reasoning === false ? false : undefined,
      effort: generation.reasoning ? generation.reasoning.effort : undefined,
      ...resolvePersistedReasoningConfigState(
        model,
        selection,
        thinkingMandatory,
        routeReasoning,
      ),
      ...deepSeekState,
      ...getDeclaredEffortState(
        parsedSelection === REASONING_EFFORT_NONE
          ? { ...generation, reasoning: false }
          : effectiveGeneration,
        reasoning,
        generation.reasoning === false,
      ),
    },
    routeReasoning,
    generation,
    thinkingStrength,
  );
}

export function getReasoningForDisplay(
  config: Config,
  generation: ContentGeneratorConfig,
) {
  const resolved = resolveReasoningForModel(config, generation);
  if (!resolved) return generation.reasoning;
  const deepSeek = getDeepSeekReasoningState(generation, resolved);
  if (deepSeek) return deepSeek.enabled ? { effort: deepSeek.effort } : false;
  const override = getGptReasoningOverrideState(generation, resolved, config);
  if (override) return override.enabled ? { effort: override.effort } : false;
  const declared = getDeclaredEffortState(generation, resolved);
  if (declared)
    return declared.enabled === false ? false : { effort: declared.effort };
  if (config.getReasoningEffortOverride?.()) return generation.reasoning;
  return getEffectiveReasoning(generation, resolved);
}

export interface HotReloadModelSwitch {
  authType: AuthType;
  modelId: string;
  baseUrl?: string;
}

export function resolveHotReloadModelSwitch(
  changed: ReadonlySet<string>,
  newMerged: {
    model?: { name?: string; baseUrl?: string };
    security?: { auth?: { selectedType?: AuthType } };
  },
  config: Pick<Config, 'getAuthType' | 'getModel'> & {
    getCurrentModelRegistryBaseUrl?: () => string | null | undefined;
    getContentGeneratorConfig?: () =>
      | Pick<ContentGeneratorConfig, 'baseUrl'>
      | undefined;
  },
): HotReloadModelSwitch | undefined {
  if (!changed.has('model')) {
    return undefined;
  }
  const newModelName = newMerged.model?.name;
  const currentAuthType = config.getAuthType();
  const targetAuthType =
    newMerged.security?.auth?.selectedType ?? currentAuthType;
  if (!newModelName || !targetAuthType) {
    return undefined;
  }
  const newModelBaseUrl = newMerged.model?.baseUrl || undefined;
  const registryBaseUrl = config.getCurrentModelRegistryBaseUrl?.();
  const currentBaseUrl =
    registryBaseUrl === null
      ? undefined
      : (registryBaseUrl ??
        config.getContentGeneratorConfig?.()?.baseUrl ??
        undefined);
  const routeChanged =
    newModelName !== config.getModel() ||
    targetAuthType !== currentAuthType ||
    (newModelBaseUrl !== undefined && newModelBaseUrl !== currentBaseUrl);
  if (!routeChanged) {
    return undefined;
  }
  return {
    authType: targetAuthType,
    modelId: newModelName,
    ...(newModelBaseUrl !== undefined ? { baseUrl: newModelBaseUrl } : {}),
  };
}

export async function applyHotReloadModelSwitch(
  config: Pick<Config, 'switchModel'>,
  target: HotReloadModelSwitch,
): Promise<void> {
  if (target.baseUrl !== undefined) {
    await config.switchModel(target.authType, target.modelId, {
      baseUrl: target.baseUrl,
    });
  } else {
    await config.switchModel(target.authType, target.modelId);
  }
}
