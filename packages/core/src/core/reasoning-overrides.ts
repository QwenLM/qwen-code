/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import { getRequestModel } from './request-model.js';
import type {
  AvailableModel,
  ModelReasoningCapabilities,
} from '../models/types.js';
import { ALL_PROVIDERS } from '../providers/all-providers.js';
import { normalize } from './tokenLimits.js';
import {
  getBuiltinDeepSeekReasoning,
  isDeepSeekEstablishedHost,
  normalizeDeepSeekReasoningEffort,
} from './deepseek-reasoning.js';
import { getBuiltinGeminiReasoning } from './gemini-reasoning.js';
import { getBuiltinKimiK3Reasoning } from './kimi-reasoning.js';
import { isOpenRouterHostname } from './openaiContentGenerator/provider/openrouter.js';
import { QWENCLOUD_MAAS_HOSTS } from './dashscope-source-config.js';
import {
  parseClaudeModelVersion,
  anthropicSupportedEffortTiers,
} from './anthropic-reasoning.js';
import {
  clampReasoningEffort,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
  parseModelReasoningCapabilities,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from './reasoning-effort.js';

export const REASONING_PROFILES = [
  'openai-effort',
  'openai-reasoning',
  'deepseek-openai',
  'dashscope-effort',
  'dashscope-thinking',
  'qwen-chat-template',
  'anthropic-manual',
  'anthropic-adaptive',
  'deepseek-anthropic',
  'gemini',
] as const;
export type ReasoningProfile = (typeof REASONING_PROFILES)[number];
export type ModelReasoningOverride = {
  profile?: ReasoningProfile;
  efforts?: readonly ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  thinking?: true;
  toggleOnly?: boolean;
  canDisable?: false;
  disableField?: ModelReasoningCapabilities['disableField'];
};
export type ResolvedReasoning = ModelReasoningCapabilities & {
  profile?: ReasoningProfile;
  defaultEnabled?: boolean;
};
export type ReasoningSnapshot = ReadonlyArray<
  Readonly<
    Pick<AvailableModel, 'id' | 'authType' | 'baseUrl' | 'registryBaseUrl'> & {
      reasoning: ModelReasoningOverride | undefined;
    }
  >
>;
type Route = Pick<
  ContentGeneratorConfig,
  'model' | 'authType' | 'baseUrl' | 'thinkingMandatory'
>;

function invalidReasoning(route: Route): never {
  throw new Error(
    `Model "${route.model}" capabilities.reasoning: invalid profile, efforts or defaultEffort`,
  );
}

export function validateReasoningDeclaration(
  route: Route,
  declaration: unknown,
): ModelReasoningOverride | undefined {
  if (declaration === undefined) return undefined;
  if (
    !declaration ||
    typeof declaration !== 'object' ||
    Array.isArray(declaration)
  )
    return invalidReasoning(route);
  const input = declaration as ModelReasoningOverride;
  if (
    input.profile === undefined &&
    ('thinking' in input || 'disableField' in input)
  )
    return parseModelReasoningCapabilities(input);
  if (
    !Object.keys(input).length ||
    Object.keys(input).some(
      (key) =>
        ![
          'profile',
          'efforts',
          'defaultEffort',
          'thinking',
          'toggleOnly',
          'canDisable',
          'disableField',
        ].includes(key),
    )
  )
    return invalidReasoning(route);
  if (
    (input.profile !== undefined &&
      !REASONING_PROFILES.includes(input.profile)) ||
    (input.thinking !== undefined && input.thinking !== true) ||
    (input.toggleOnly !== undefined && typeof input.toggleOnly !== 'boolean') ||
    (input.canDisable !== undefined && input.canDisable !== false)
  )
    return invalidReasoning(route);
  if (
    input.efforts !== undefined &&
    (!Array.isArray(input.efforts) ||
      !input.efforts.length ||
      input.efforts.some((tier) => !REASONING_EFFORT_TIERS.includes(tier)) ||
      new Set(input.efforts).size !== input.efforts.length)
  )
    return invalidReasoning(route);
  if (
    input.defaultEffort !== undefined &&
    (!REASONING_EFFORT_TIERS.includes(input.defaultEffort) ||
      (input.efforts && !input.efforts.includes(input.defaultEffort)))
  )
    return invalidReasoning(route);
  return input;
}

export function resolveReasoningCapabilities(
  route: Route,
  declaration: unknown,
): ResolvedReasoning | undefined {
  try {
    return validateReasoningCapabilities(route, declaration);
  } catch {
    return undefined;
  }
}

export function validateReasoningCapabilities(
  route: Route,
  declaration: unknown,
): ResolvedReasoning | undefined {
  if (declaration === undefined) {
    if (route.authType === 'qwen-subscription') {
      return {
        thinking: true,
        efforts: ['low', 'medium', 'xhigh'],
        defaultEffort: 'medium',
        disableField: 'enable_thinking',
      };
    }
    return (
      getBuiltinDeepSeekReasoning(route) ??
      getBuiltinGeminiReasoning(route) ??
      getBuiltinKimiK3Reasoning(route)
    );
  }
  const input = validateReasoningDeclaration(route, declaration);
  if (!input) return undefined;
  if (input.profile === undefined && 'thinking' in input)
    return parseModelReasoningCapabilities(input);
  const model = normalize(route.model);
  const provider = ALL_PROVIDERS.find((candidate) =>
    typeof candidate.baseUrl === 'string'
      ? candidate.baseUrl === route.baseUrl
      : candidate.baseUrl?.some((option) => option.url === route.baseUrl),
  );
  const known = (
    provider?.models?.find((candidate) => candidate.id === route.model) ??
    provider?.models?.find((candidate) => candidate.id === model)
  )?.capabilities?.reasoning;
  const builtinKimi = getBuiltinKimiK3Reasoning(route);
  const inherited = parseModelReasoningCapabilities(known ?? builtinKimi);
  if (!input.profile && inherited?.toggleOnly) {
    if (input.efforts || input.defaultEffort) return invalidReasoning(route);
    return parseModelReasoningCapabilities({ ...inherited, ...input });
  }
  const gpt = getGptReasoningCapabilities(route.model);
  const claude =
    route.authType === 'anthropic'
      ? parseClaudeModelVersion(route.model)
      : undefined;
  const gemini = getBuiltinGeminiReasoning(route);
  const tieredGemini = gemini?.toggleOnly ? undefined : gemini;
  if (!inherited && !gpt && !claude && !gemini && !input.profile)
    return invalidReasoning(route);
  const auth = route.authType;
  let host = '';
  try {
    host = new URL(route.baseUrl ?? '').hostname.toLowerCase();
  } catch {
    host = '';
  }
  // Host-or-subdomain, anchored, so a forged `maas.qianwenaiapi.com.evil.com`
  // cannot match while the `token-plan.` subscription subdomains still do. The
  // QwenCloud hosts are dotted and matched literally rather than spliced into
  // the alternation above, which keeps them out of regex-escaping duty; the
  // list itself comes from the attribution leaf (#15107).
  const dashscope =
    auth === 'qwen-oauth' ||
    /(^|\.)(dashscope(?:-intl|-us)?\.aliyuncs\.com|alibaba-inc\.com|aliyun-inc\.com|alicloudapi\.com)$/.test(
      host,
    ) ||
    QWENCLOUD_MAAS_HOSTS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    ) ||
    /^token-plan\..+\.maas\.aliyuncs\.com$/.test(host);
  const profile =
    input.profile ??
    (auth === 'gemini' || auth === 'vertex-ai'
      ? 'gemini'
      : auth === 'openai-responses'
        ? 'openai-reasoning'
        : auth === 'openai' && isOpenRouterHostname(route)
          ? 'openai-reasoning'
          : auth === 'anthropic'
            ? model.includes('deepseek')
              ? 'deepseek-anthropic'
              : claude &&
                  (claude.major > 4 ||
                    (claude.major === 4 && claude.minor >= 6))
                ? 'anthropic-adaptive'
                : 'anthropic-manual'
            : model.startsWith('qwen')
              ? dashscope
                ? inherited?.disableField === 'reasoning_effort'
                  ? 'dashscope-effort'
                  : 'dashscope-thinking'
                : 'qwen-chat-template'
              : inherited?.disableField === 'thinking'
                ? 'deepseek-openai'
                : 'openai-effort');
  const protocol =
    profile === 'gemini'
      ? 'gemini'
      : profile.startsWith('anthropic-') || profile === 'deepseek-anthropic'
        ? 'anthropic'
        : 'openai';
  if (
    (auth === 'openai-responses' && profile !== 'openai-reasoning') ||
    (auth &&
      protocol !==
        (auth === 'vertex-ai'
          ? 'gemini'
          : auth === 'qwen-oauth' ||
              auth === 'qwen-subscription' ||
              auth === 'openai-responses'
            ? 'openai'
            : auth))
  )
    return invalidReasoning(route);
  const toggleOnly =
    profile === 'dashscope-thinking' || profile === 'qwen-chat-template';
  const hasCompleteCustomKimiDeclaration =
    known === undefined &&
    builtinKimi !== undefined &&
    (toggleOnly ||
      (input.efforts !== undefined && input.defaultEffort !== undefined));
  const disableField =
    (!input.profile && inherited?.disableField) ||
    (toggleOnly
      ? 'enable_thinking'
      : profile === 'openai-effort' || profile === 'dashscope-effort'
        ? 'reasoning_effort'
        : 'thinking');
  const inheritedEfforts =
    inherited && !inherited.toggleOnly
      ? inherited.efforts
      : (gpt?.efforts ??
        (claude
          ? anthropicSupportedEffortTiers(route.model)
          : tieredGemini?.efforts));
  const efforts = input.efforts ?? inheritedEfforts;
  const inheritedDefault =
    inherited && !inherited.toggleOnly
      ? inherited.defaultEffort
      : (gpt?.defaultEffort ?? tieredGemini?.defaultEffort);
  const requestedDefault = input.defaultEffort ?? inheritedDefault;
  const shouldClampDefault =
    input.defaultEffort === undefined ||
    (known === undefined && builtinKimi !== undefined);
  const defaultEffort =
    requestedDefault && efforts && shouldClampDefault
      ? clampReasoningEffort(requestedDefault, efforts)
      : requestedDefault;
  if (
    (toggleOnly &&
      (input.efforts !== undefined || input.defaultEffort !== undefined)) ||
    (!toggleOnly && (!efforts || !defaultEffort)) ||
    (profile === 'gemini' && efforts?.includes('max'))
  )
    return invalidReasoning(route);
  const result = {
    ...input,
    thinking: true,
    profile,
    toggleOnly,
    disableField,
    ...(toggleOnly ? {} : { efforts, defaultEffort }),
    ...(route.thinkingMandatory ||
    (inherited?.canDisable === false && !hasCompleteCustomKimiDeclaration) ||
    gpt?.thinkingMandatory
      ? { canDisable: false }
      : {}),
  };
  const parsed = parseModelReasoningCapabilities(result);
  if (!parsed) return invalidReasoning(route);
  return {
    ...parsed,
    profile,
    ...(gpt && input.defaultEffort === undefined
      ? { defaultEnabled: gpt.defaultEnabled }
      : {}),
  };
}

export function captureReasoningSnapshot(
  models: readonly AvailableModel[],
): ReasoningSnapshot {
  return Object.freeze(
    models.map((model) =>
      Object.freeze({
        id: model.id,
        authType: model.authType,
        baseUrl: model.baseUrl,
        registryBaseUrl: model.registryBaseUrl,
        reasoning:
          model.capabilities?.reasoning &&
          typeof model.capabilities.reasoning === 'object'
            ? Object.freeze({
                ...structuredClone(model.capabilities.reasoning),
                ...('efforts' in model.capabilities.reasoning &&
                Array.isArray(model.capabilities.reasoning.efforts)
                  ? {
                      efforts: Object.freeze([
                        ...model.capabilities.reasoning.efforts,
                      ]),
                    }
                  : {}),
              })
            : model.capabilities?.reasoning,
      }),
    ),
  );
}

/**
 * The raw `capabilities.reasoning` declaration governing a route, before any
 * built-in fallback: the route-aware snapshot row when present, else the
 * registry entry. Exposed so wire-shaping consumers can stand the built-in
 * normalizer down whenever an explicit declaration governs.
 */
export function resolveReasoningDeclaration(
  config: Pick<Config, 'getResolvedModelConfig'> | undefined,
  generation: ContentGeneratorConfig,
  model = generation.model,
): unknown {
  model = getRequestModel(generation, model);
  if (generation.reasoningSnapshot) {
    const rows = generation.reasoningSnapshot.filter(
      (row) => row.authType === generation.authType && row.id === model,
    );
    const row =
      generation.reasoningRouteBaseUrl === null && model === generation.model
        ? rows.find((row) => row.registryBaseUrl === undefined)
        : typeof generation.reasoningRouteBaseUrl === 'string' &&
            model === generation.model
          ? rows.find(
              (row) => row.registryBaseUrl === generation.reasoningRouteBaseUrl,
            )
          : (rows.find((row) => row.registryBaseUrl === generation.baseUrl) ??
            rows.find(
              (row) =>
                row.registryBaseUrl === undefined &&
                row.baseUrl === generation.baseUrl,
            ));
    return row?.reasoning;
  }
  return generation.authType
    ? config?.getResolvedModelConfig?.(
        generation.authType,
        model,
        generation.baseUrl,
      )?.capabilities?.reasoning
    : undefined;
}

export function hasOpenRouterReasoningEffortOverride(
  config: Pick<Config, 'getResolvedModelConfig'> | undefined,
  generation: ContentGeneratorConfig,
  model = generation.model,
  canDisable = true,
): boolean {
  const flatEffort = {
    ...generation.samplingParams,
    ...generation.extra_body,
  }['reasoning_effort'];
  const declaration = resolveReasoningDeclaration(config, generation, model);
  const hasDeclaredProfile =
    typeof declaration === 'object' &&
    declaration !== null &&
    'profile' in declaration &&
    declaration.profile !== undefined;
  return (
    isOpenRouterHostname(generation) &&
    !hasDeclaredProfile &&
    !isReasoningEffortPlaceholder(flatEffort) &&
    (canDisable || flatEffort !== 'none')
  );
}

export function resolveReasoningForModel(
  config: Pick<Config, 'getResolvedModelConfig'> | undefined,
  generation: ContentGeneratorConfig,
  model = generation.model,
  strict = false,
): ResolvedReasoning | undefined {
  model = getRequestModel(generation, model);
  const declaration = resolveReasoningDeclaration(config, generation, model);
  return (
    strict ? validateReasoningCapabilities : resolveReasoningCapabilities
  )(
    {
      ...generation,
      model,
      thinkingMandatory:
        model === generation.model ? generation.thinkingMandatory : undefined,
    },
    declaration,
  );
}

/**
 * The effective reasoning setting for display and request shaping. A
 * profile-less resolved capability means an explicit declaration governs the
 * route; on newly recognized model/host combinations the built-in DeepSeek
 * normalizer stands down so the declared/static tier is neither re-tiered for
 * the wire nor for the display. Established combinations keep their shipped
 * interaction.
 */
export function getEffectiveReasoning(
  generation: Pick<ContentGeneratorConfig, 'reasoning'> &
    Partial<
      Pick<
        ContentGeneratorConfig,
        'model' | 'baseUrl' | 'authType' | 'samplingParams' | 'extra_body'
      >
    >,
  resolved?: ResolvedReasoning,
): ContentGeneratorConfig['reasoning'] {
  if (!resolved) return generation.reasoning;
  if (generation.reasoning === false && resolved.canDisable !== false)
    return false;
  const selected = generation.reasoning || undefined;
  if (
    !selected &&
    resolved.defaultEnabled === false &&
    resolved.canDisable !== false
  )
    return false;
  if (resolved.toggleOnly)
    return selected ?? (resolved.profile ? {} : undefined);
  const model = getRequestModel(generation);
  const knownDeepSeek =
    (resolved.profile === 'deepseek-openai' ||
      (resolved.profile === undefined &&
        isDeepSeekEstablishedHost(generation.baseUrl, model))) &&
    getBuiltinDeepSeekReasoning({ ...generation, model });
  let effort = selected?.effort ?? resolved.defaultEffort;
  if (effort && knownDeepSeek && !resolved.efforts.includes(effort))
    effort = normalizeDeepSeekReasoningEffort(
      effort,
      model,
      generation.baseUrl,
    ) as ReasoningEffort;
  return effort
    ? {
        ...selected,
        effort:
          (resolved.profile ||
            knownDeepSeek ||
            generation.authType === 'qwen-subscription') &&
          REASONING_EFFORT_TIERS.includes(effort)
            ? clampReasoningEffort(effort, resolved.efforts)
            : effort,
      }
    : selected;
}
