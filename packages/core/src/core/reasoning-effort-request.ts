/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import { AuthType } from '../utils/auth-type.js';
import { isQwen4NativeEffortModel } from './modalityDefaults.js';
import { isOpenRouterHostname } from './openaiContentGenerator/provider/openrouter.js';
import {
  getGptReasoningCapabilities,
  isPositiveReasoningBudget,
  isReasoningEffortPlaceholder,
  QWEN4_NATIVE_EFFORTS,
  type ReasoningEffort,
} from './reasoning-effort.js';
import {
  resolveReasoningDeclaration,
  resolveReasoningForModel,
  type ResolvedReasoning,
} from './reasoning-overrides.js';
import { getRequestModel } from './request-model.js';

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function checkControls(
  body: Record<string, unknown>,
  effort: ReasoningEffort,
  generation: ContentGeneratorConfig,
): void {
  const nested = asObject(body['reasoning']);
  if (
    isPositiveReasoningBudget(nested?.['max_tokens']) &&
    isOpenRouterHostname(generation)
  ) {
    throw new Error(
      'OpenRouter cannot combine reasoning.max_tokens with --reasoning-effort.',
    );
  }
  const thinking = asObject(body['thinking']);
  if (
    body['reasoning'] === false ||
    nested?.['enabled'] === false ||
    body['enable_thinking'] === false ||
    asObject(body['chat_template_kwargs'])?.['enable_thinking'] === false ||
    body['thinking'] === false ||
    thinking?.['enabled'] === false ||
    thinking?.['type'] === 'disabled'
  ) {
    throw new Error(
      `Turning thinking off conflicts with --reasoning-effort ${effort}.`,
    );
  }
  for (const value of [body['reasoning_effort'], nested?.['effort']]) {
    if (!isReasoningEffortPlaceholder(value) && value !== effort) {
      throw new Error(
        `Reasoning effort "${String(value)}" conflicts with --reasoning-effort ${effort}.`,
      );
    }
  }
}

export function validateReasoningEffortRequest(
  config: Config,
  generation: ContentGeneratorConfig | undefined,
  effort: ReasoningEffort,
  attemptModel?: string,
): void {
  if (!generation?.authType) {
    throw new Error(
      `--reasoning-effort ${effort} cannot be confirmed: this run has no resolved model route.`,
    );
  }
  if (config.isReasoningSelectionPinned(generation, attemptModel)) {
    throw new Error(
      `The administrator pins the reasoning selection for "${generation.model}", so --reasoning-effort ${effort} cannot be applied.`,
    );
  }
  const { authType } = generation;
  if (authType !== AuthType.USE_OPENAI && authType !== AuthType.QWEN_OAUTH) {
    throw new Error(
      `--reasoning-effort ${effort} cannot be confirmed for the "${authType}" transport; it is only supported where the request body carries the tier itself.`,
    );
  }
  const model = getRequestModel(generation, attemptModel);
  const lookup = (id: string) =>
    config.getResolvedModelConfig(authType, id, generation.baseUrl);
  const destination = lookup(model);
  if (
    destination?.generationConfig?.reasoning === false ||
    [generation.model, attemptModel].some(
      (source) =>
        source &&
        source !== model &&
        lookup(source)?.generationConfig?.reasoning === false,
    )
  ) {
    throw new Error(
      `Model "${model}" has thinking disabled in its provider configuration, which conflicts with --reasoning-effort ${effort}.`,
    );
  }
  const unusable = () =>
    new Error(
      `Model "${model}" declares an unusable reasoning capability, so --reasoning-effort ${effort} cannot be confirmed.`,
    );
  // An invalid row can disappear from the snapshot. A retained last valid
  // declaration still governs the route, even after a rejected update.
  const declaration = resolveReasoningDeclaration(config, generation, model);
  if (
    declaration === undefined &&
    destination?.capabilities?.reasoning !== undefined
  ) {
    throw unusable();
  }
  let resolved: ResolvedReasoning | undefined;
  try {
    resolved = resolveReasoningForModel(config, generation, model, true);
  } catch {
    throw unusable();
  }
  if (resolved?.toggleOnly) {
    throw new Error(
      `Model "${model}" only has a thinking on/off switch, so --reasoning-effort ${effort} is not supported.`,
    );
  }
  if (!resolved && declaration !== undefined) {
    throw unusable();
  }
  const tiers =
    resolved?.efforts ??
    getGptReasoningCapabilities(model)?.efforts ??
    (isQwen4NativeEffortModel(model) ? QWEN4_NATIVE_EFFORTS : undefined);
  if (tiers?.length && !tiers.includes(effort)) {
    throw new Error(
      `Model "${model}" does not support reasoning effort "${effort}". Supported: ${tiers.join(', ')}.`,
    );
  }
  checkControls(
    { ...generation.samplingParams, ...generation.extra_body },
    effort,
    generation,
  );
}

export function requestLocalReasoning(
  config: Config,
  generation: ContentGeneratorConfig,
  effort: ReasoningEffort,
  model: string,
) {
  const declared = config.getResolvedModelConfig(
    generation.authType!,
    model,
    generation.baseUrl,
  )?.generationConfig?.reasoning;
  const live = generation.reasoning;
  const defaults =
    live === false ? config.getReasoningPreferenceBaseline(generation) : live;
  if (declared === false || (live === false && !defaults)) {
    throw new Error(
      `Thinking is disabled on "${model}" outside a saved preference. --reasoning-effort ${effort} cannot lift it.`,
    );
  }
  // A redirect must not inherit another model's defaults.
  return { ...declared, ...(model === generation.model && defaults), effort };
}

// Provider adapters may clamp, suppress or replace a valid selection.
export function confirmReasoningEffortOnWire(
  body: Record<string, unknown>,
  model: string,
  generation: ContentGeneratorConfig,
  local: ReturnType<typeof requestLocalReasoning>,
  profile?: Record<string, unknown>,
): void {
  const { effort } = local;
  if (body['model'] !== model) {
    throw new Error(
      `Request model was not validated for --reasoning-effort ${effort}.`,
    );
  }
  checkControls(body, effort, generation);
  const nested = asObject(body['reasoning']);
  const flatOK = body['reasoning_effort'] === effort;
  const nestedOK = nested?.['effort'] === effort;
  const matches = profile
    ? profile['reasoning']
      ? nestedOK
      : flatOK
    : flatOK || nestedOK;
  if (!matches) {
    throw new Error(
      `Model "${model}" cannot send --reasoning-effort ${effort} in the expected field.`,
    );
  }
  const raw = { ...generation.samplingParams, ...generation.extra_body };
  const checkBudget = (field: string, expected: unknown, actual: unknown) => {
    if (isPositiveReasoningBudget(expected) && actual !== expected) {
      throw new Error(
        `Model "${model}" would not keep the configured ${field} of ${expected} tokens for reasoning effort "${effort}".`,
      );
    }
  };
  for (const field of [
    'thinking_budget',
    'thinking_budget_tokens',
    'budget_tokens',
  ]) {
    checkBudget(field, raw[field], body[field]);
  }
  const expected: Record<string, unknown> = {
    ...local,
    ...asObject(raw['reasoning']),
  };
  for (const field of ['budget_tokens', 'max_tokens']) {
    checkBudget(`reasoning.${field}`, expected[field], nested?.[field]);
  }
}
