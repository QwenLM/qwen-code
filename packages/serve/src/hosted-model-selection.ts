/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedWakeTurnSettings } from '@qwen-code/qwen-code-core/managed-runtime/managed-turn-settings.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  AuthType,
  type ContentGeneratorConfig,
} from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import {
  applyReasoningEffort,
  clampReasoningEffort,
  getGptReasoningCapabilities,
  REASONING_EFFORT_TIERS,
  setGeneratorReasoningEffort,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  getGenericEffortOverride,
  hasNestedReasoningOverride,
  resolveReasoningForModel,
  validateReasoningDeclaration,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { getRequestModel } from '@qwen-code/qwen-code-core/core/request-model.js';
import { anthropicSupportedEffortTiers } from '@qwen-code/qwen-code-core/core/anthropic-reasoning.js';
import { supportsGeminiXhigh } from '@qwen-code/qwen-code-core/core/gemini-reasoning.js';
import { isDeepSeekOfficialBaseUrl } from '@qwen-code/qwen-code-core/core/deepseek-reasoning.js';
import { isQwen4NativeEffortModel } from '@qwen-code/qwen-code-core/core/modalityDefaults.js';
import {
  clearReasoningRequestOverrides,
  isReasoningSelectionSupported,
} from './support/acp-integration/model-configuration.js';
import { HostedModelUnavailableError } from './hosted-agent-definition.js';

export const HOSTED_DEEPSEEK_OFFICIAL_REASONING_EFFORTS: readonly ReasoningEffort[] =
  ['low', 'high', 'max'];

/** Whether a profile has effort tiers. Each one can say both "on" and "off". */
const HOSTED_REASONING_PROFILES = {
  'openai-effort': true,
  'dashscope-effort': true,
  'openai-reasoning': true,
  'deepseek-openai': true,
  'dashscope-thinking': false,
  'qwen-chat-template': false,
} as const;

/** The part of core's `capabilities.reasoning` that a host catalog can set. */
export interface HostedReasoningDeclaration {
  profile: keyof typeof HOSTED_REASONING_PROFILES;
  efforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  canDisable?: false;
}

export type HostedReasoningSelection = ReasoningEffort | 'none';

export class HostedReasoningEffortUnsupportedError extends Error {
  constructor() {
    super(
      'The selected model does not support the requested reasoning effort. Choose a supported reasoning effort or omit it.',
    );
    this.name = 'HostedReasoningEffortUnsupportedError';
  }
}

export function isHostedReasoningEffortSupported(
  config: Pick<Config, 'getResolvedModelConfig'>,
  generation: ContentGeneratorConfig,
  effort: ReasoningEffort,
  catalogSelection?: Pick<
    HostedModelSelection,
    'reasoningEfforts' | 'hostCatalog'
  >,
): boolean {
  if (generation.reasoning === false) return false;
  const resolved = resolveReasoningForModel(
    config,
    generation,
    generation.model,
  );
  if (
    hasNestedReasoningOverride(generation) &&
    getGenericEffortOverride(generation, resolved) !== undefined
  )
    return false;
  if (catalogSelection?.reasoningEfforts !== undefined) {
    return catalogSelection.reasoningEfforts.includes(effort);
  }
  if (catalogSelection?.hostCatalog === true) {
    return false;
  }
  if (
    !isReasoningSelectionSupported(
      generation.model,
      effort,
      generation.thinkingMandatory === true,
      resolved,
    )
  ) {
    return false;
  }
  if (!resolved) {
    if (generation.authType === AuthType.USE_ANTHROPIC) {
      if (isDeepSeekOfficialBaseUrl(generation.baseUrl)) {
        return HOSTED_DEEPSEEK_OFFICIAL_REASONING_EFFORTS.includes(effort);
      }
      return anthropicSupportedEffortTiers(generation.model ?? '').includes(
        effort,
      );
    }
    if (generation.authType === AuthType.USE_GEMINI) {
      if (effort === 'max') return false;
      if (effort === 'xhigh') return supportsGeminiXhigh(generation.model);
    }
    if (
      (generation.authType === AuthType.USE_OPENAI ||
        generation.authType === AuthType.USE_OPENAI_RESPONSES) &&
      !getGptReasoningCapabilities(generation.model) &&
      !isQwen4NativeEffortModel(generation.model) &&
      effort === 'max'
    ) {
      return false;
    }
  }
  return true;
}

export function applyHostedReasoningEffort(
  config: Config,
  effort: HostedReasoningSelection | undefined,
  catalogSelection?: Pick<
    HostedModelSelection,
    'reasoningEfforts' | 'hostCatalog' | 'reasoning'
  >,
): void {
  const active = config.getContentGeneratorConfig?.();
  if (catalogSelection?.reasoning)
    return applyDeclaredReasoning(
      config,
      active,
      catalogSelection.reasoning,
      effort,
    );
  if (effort === undefined) return;
  if (
    effort === 'none' ||
    !active ||
    !isHostedReasoningEffortSupported(config, active, effort, catalogSelection)
  ) {
    throw new HostedReasoningEffortUnsupportedError();
  }
  clearReasoningRequestOverrides(active, config);
  if (!applyReasoningEffort(config, effort)) {
    throw new HostedReasoningEffortUnsupportedError();
  }
}

/**
 * Makes the catalog's declaration govern the active route in place of the
 * Harness settings, then selects "off", a tier, or the declared default.
 */
function applyDeclaredReasoning(
  config: Config,
  generation: ContentGeneratorConfig,
  declaration: HostedReasoningDeclaration,
  effort: HostedReasoningSelection | undefined,
): void {
  // Core has an explicit "off" field for every profile only on this protocol.
  if (generation.authType !== AuthType.USE_OPENAI)
    throw new HostedReasoningEffortUnsupportedError();
  for (const source of ['extra_body', 'samplingParams'] as const) {
    const layer = generation[source];
    if (!layer) continue;
    const next: Record<string, unknown> = { ...layer };
    for (const key of [
      'enable_thinking',
      'reasoning_effort',
      'reasoning',
      'thinking',
      'thinking_budget',
    ])
      delete next[key];
    const template = next['chat_template_kwargs'];
    if (template && typeof template === 'object' && !Array.isArray(template)) {
      const { enable_thinking: _thinking, ...rest } = template as Record<
        string,
        unknown
      >;
      if (Object.keys(rest).length) next['chat_template_kwargs'] = rest;
      else delete next['chat_template_kwargs'];
    }
    generation[source] = next;
  }
  const id = getRequestModel(generation);
  // Core looks the row up by the registry URL, unless the endpoint was
  // overridden.
  const marker =
    id === generation.model ? generation.reasoningRouteBaseUrl : undefined;
  const registryBaseUrl =
    marker === null ? undefined : generation.baseUrl || marker;
  generation.reasoningSnapshot = [
    // Another endpoint can have a row for the same model ID.
    ...(generation.reasoningSnapshot ?? []).filter(
      (row) =>
        row.id !== id ||
        row.authType !== generation.authType ||
        row.registryBaseUrl !== registryBaseUrl,
    ),
    {
      id,
      authType: generation.authType,
      baseUrl: generation.baseUrl,
      registryBaseUrl,
      reasoning: declaration,
    },
  ];
  generation.reasoning =
    effort === 'none' ? false : effort ? { effort } : undefined;
  const resolved = resolveReasoningForModel(config, generation);
  // Omission means "on", but core leaves some GPT models off by default.
  if (effort === undefined && resolved?.defaultEnabled === false)
    generation.reasoning = {};
  if (effort !== 'none') return;
  // The server cannot see a model that only this Harness or core knows to
  // always think.
  if (resolved?.canDisable === false)
    throw new HostedReasoningEffortUnsupportedError();
  generation.thinkingOffRequired = true;
}

/**
 * Puts the launching Turn's effort on the config of a child's own model, as the
 * nearest tier that model supports. A model that supports none keeps its own
 * setting and drops a tier inherited from the parent's model. "Off" applies to
 * every model that can stop thinking, in the way its own settings describe.
 */
export function applyNearestHostedReasoningEffort(
  config: Config,
  generation: ContentGeneratorConfig,
  effort: HostedReasoningSelection,
): void {
  if (effort === 'none') {
    const resolved = resolveReasoningForModel(config, generation);
    const alwaysThinks = resolved
      ? resolved.canDisable === false
      : generation.thinkingMandatory ||
        getGptReasoningCapabilities(generation.model)?.thinkingMandatory;
    if (!alwaysThinks) generation.reasoning = false;
    return;
  }
  const supported = REASONING_EFFORT_TIERS.filter((tier) =>
    isHostedReasoningEffortSupported(config, generation, tier),
  );
  if (supported.length === 0) {
    if (generation.reasoning === config.getContentGeneratorConfig().reasoning)
      setGeneratorReasoningEffort(generation, undefined);
    return;
  }
  clearReasoningRequestOverrides(generation, config);
  setGeneratorReasoningEffort(
    generation,
    clampReasoningEffort(effort, supported),
  );
}

export interface HostedModelSelection {
  modelId: string;
  revision: number;
  /**
   * Belongs to the launching Turn's model when a public child Session runs on
   * another one. So does `reasoning`.
   */
  reasoningEffort?: HostedReasoningSelection;
  contextWindowSize?: number;
  reasoningEfforts?: ReasoningEffort[];
  hostCatalog?: boolean;
  reasoning?: HostedReasoningDeclaration;
}

const ALLOWED_SELECTION_KEYS = new Set([
  'modelId',
  'revision',
  'reasoningEffort',
  'contextWindowSize',
  'reasoningEfforts',
  'hostCatalog',
  'reasoning',
]);

function parseHostedReasoningDeclaration(
  model: string,
  value: unknown,
): HostedReasoningDeclaration {
  const declaration = validateReasoningDeclaration({ model }, value) as
    | HostedReasoningDeclaration
    | undefined;
  const tiered = declaration && HOSTED_REASONING_PROFILES[declaration.profile];
  if (
    !declaration ||
    tiered === undefined ||
    Object.keys(declaration).some(
      (key) =>
        !['profile', 'efforts', 'defaultEffort', 'canDisable'].includes(key),
    ) ||
    tiered !== (declaration.efforts !== undefined) ||
    tiered !== (declaration.defaultEffort !== undefined)
  )
    throw new Error('Invalid Hosted model selection.');
  return {
    profile: declaration.profile,
    ...(tiered
      ? {
          efforts: declaration.efforts,
          defaultEffort: declaration.defaultEffort,
        }
      : {}),
    ...(declaration.canDisable === false ? { canDisable: false } : {}),
  };
}

export function parseHostedModelSelection(
  value: unknown,
): HostedModelSelection | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hosted model selection.');
  const selection = value as Record<string, unknown>;
  const keys = Object.keys(selection);
  const hasEffort = Object.hasOwn(selection, 'reasoningEffort');
  const hasWindow = Object.hasOwn(selection, 'contextWindowSize');
  const hasEfforts = Object.hasOwn(selection, 'reasoningEfforts');
  const hasHostCatalog = Object.hasOwn(selection, 'hostCatalog');
  if (
    keys.some((key) => !ALLOWED_SELECTION_KEYS.has(key)) ||
    typeof selection['modelId'] !== 'string' ||
    !selection['modelId'].trim() ||
    Buffer.byteLength(selection['modelId']) > 512 ||
    /[\p{Cc}]/u.test(selection['modelId']) ||
    typeof selection['revision'] !== 'number' ||
    !Number.isSafeInteger(selection['revision']) ||
    selection['revision'] < 1
  )
    throw new Error('Invalid Hosted model selection.');
  let reasoningEffort: HostedReasoningSelection | undefined;
  if (hasEffort) {
    const rawEffort = selection['reasoningEffort'];
    if (
      typeof rawEffort !== 'string' ||
      (rawEffort !== 'none' &&
        !REASONING_EFFORT_TIERS.includes(rawEffort as ReasoningEffort))
    )
      throw new Error('Invalid Hosted model selection.');
    reasoningEffort = rawEffort as HostedReasoningSelection;
  }
  let contextWindowSize: number | undefined;
  if (hasWindow) {
    const rawWindow = selection['contextWindowSize'];
    if (
      typeof rawWindow !== 'number' ||
      !Number.isSafeInteger(rawWindow) ||
      rawWindow < 1
    )
      throw new Error('Invalid Hosted model selection.');
    contextWindowSize = rawWindow;
  }
  let reasoningEfforts: ReasoningEffort[] | undefined;
  if (hasEfforts) {
    const rawEfforts = selection['reasoningEfforts'];
    if (
      !Array.isArray(rawEfforts) ||
      rawEfforts.length === 0 ||
      rawEfforts.some(
        (tier) =>
          typeof tier !== 'string' ||
          !REASONING_EFFORT_TIERS.includes(tier as ReasoningEffort),
      ) ||
      new Set(rawEfforts).size !== rawEfforts.length
    )
      throw new Error('Invalid Hosted model selection.');
    reasoningEfforts = [...(rawEfforts as ReasoningEffort[])];
  }
  let hostCatalog: boolean | undefined;
  if (hasHostCatalog) {
    if (typeof selection['hostCatalog'] !== 'boolean')
      throw new Error('Invalid Hosted model selection.');
    if (selection['hostCatalog']) hostCatalog = true;
  }
  const reasoning = Object.hasOwn(selection, 'reasoning')
    ? parseHostedReasoningDeclaration(
        selection['modelId'],
        selection['reasoning'],
      )
    : undefined;
  if (
    reasoningEffort === 'none'
      ? !reasoning || reasoning.canDisable === false
      : reasoningEffort !== undefined &&
        (reasoning
          ? !reasoning.efforts?.includes(reasoningEffort)
          : reasoningEfforts
            ? !reasoningEfforts.includes(reasoningEffort)
            : hostCatalog === true)
  ) {
    throw new Error('Invalid Hosted model selection.');
  }
  return {
    modelId: selection['modelId'],
    revision: selection['revision'],
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(contextWindowSize !== undefined ? { contextWindowSize } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(hostCatalog ? { hostCatalog: true } : {}),
    ...(reasoning ? { reasoning } : {}),
  };
}

/**
 * The model a Turn was admitted with. A Turn this Harness started itself asks
 * the Store, as {@link readHostedTurnSettings} does.
 */
export async function readHostedTurnModelSelection(
  session: ManagedSession,
  promptId: string,
  readWakeSettings?: () => Promise<ManagedWakeTurnSettings>,
): Promise<HostedModelSelection | undefined> {
  const accepted = session.authority.findLastEvent(
    (event) =>
      event.kind === 'input.accepted' && event.payload['inputId'] === promptId,
  );
  if (!accepted) return undefined;
  if (accepted.payload['source'] !== 'hosted-harness') {
    const settings = await readWakeSettings?.();
    if (settings?.modelUnavailable) throw new HostedModelUnavailableError();
    return settings?.modelSelection === undefined
      ? undefined
      : parseHostedModelSelection(settings.modelSelection);
  }
  const rawRef = accepted.payload['admissionRef'];
  if (rawRef === undefined) return undefined;
  const ref = assertManagedSessionDurableRef(
    rawRef,
    'model selection admission',
  );
  if (
    ref.kind !== 'managed-admission' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > 64 * 1024
  )
    throw new Error('Invalid Hosted model selection admission.');
  const admission: unknown = JSON.parse(
    (await session.resources.read(ref)).toString('utf8'),
  );
  if (!admission || typeof admission !== 'object' || Array.isArray(admission))
    throw new Error('Invalid Hosted model selection admission.');
  const fields = admission as Record<string, unknown>;
  if (fields['modelSelection'] === undefined) return undefined;
  if (fields['promptId'] !== promptId)
    throw new Error('Hosted model selection belongs to another input.');
  return parseHostedModelSelection(fields['modelSelection']);
}
