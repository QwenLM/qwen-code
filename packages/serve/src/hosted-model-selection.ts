/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  AuthType,
  type ContentGeneratorConfig,
} from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import {
  applyReasoningEffort,
  getGptReasoningCapabilities,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  getGenericEffortOverride,
  hasNestedReasoningOverride,
  resolveReasoningForModel,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { anthropicSupportedEffortTiers } from '@qwen-code/qwen-code-core/core/anthropic-reasoning.js';
import { supportsGeminiXhigh } from '@qwen-code/qwen-code-core/core/gemini-reasoning.js';
import { isDeepSeekOfficialBaseUrl } from '@qwen-code/qwen-code-core/core/deepseek-reasoning.js';
import { isQwen4NativeEffortModel } from '@qwen-code/qwen-code-core/core/modalityDefaults.js';
import {
  clearReasoningRequestOverrides,
  isReasoningSelectionSupported,
} from './support/acp-integration/model-configuration.js';

export const HOSTED_DEEPSEEK_OFFICIAL_REASONING_EFFORTS: readonly ReasoningEffort[] =
  ['low', 'high', 'max'];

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
  effort: ReasoningEffort | undefined,
): void {
  if (effort === undefined) return;
  const active = config.getContentGeneratorConfig?.();
  if (!active || !isHostedReasoningEffortSupported(config, active, effort)) {
    throw new HostedReasoningEffortUnsupportedError();
  }
  clearReasoningRequestOverrides(active, config);
  if (!applyReasoningEffort(config, effort)) {
    throw new HostedReasoningEffortUnsupportedError();
  }
}

export interface HostedModelSelection {
  modelId: string;
  revision: number;
  reasoningEffort?: ReasoningEffort;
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
  if (
    keys.some(
      (key) =>
        key !== 'modelId' && key !== 'revision' && key !== 'reasoningEffort',
    ) ||
    typeof selection['modelId'] !== 'string' ||
    !selection['modelId'].trim() ||
    Buffer.byteLength(selection['modelId']) > 512 ||
    /[\p{Cc}]/u.test(selection['modelId']) ||
    typeof selection['revision'] !== 'number' ||
    !Number.isSafeInteger(selection['revision']) ||
    selection['revision'] < 1
  )
    throw new Error('Invalid Hosted model selection.');
  let reasoningEffort: ReasoningEffort | undefined;
  if (hasEffort) {
    const rawEffort = selection['reasoningEffort'];
    if (
      typeof rawEffort !== 'string' ||
      !REASONING_EFFORT_TIERS.includes(rawEffort as ReasoningEffort)
    )
      throw new Error('Invalid Hosted model selection.');
    reasoningEffort = rawEffort as ReasoningEffort;
  }
  return {
    modelId: selection['modelId'],
    revision: selection['revision'],
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

export async function readHostedTurnModelSelection(
  session: ManagedSession,
  promptId: string,
): Promise<HostedModelSelection | undefined> {
  const accepted = session.authority.findLastEvent(
    (event) =>
      event.kind === 'input.accepted' && event.payload['inputId'] === promptId,
  );
  if (accepted?.payload['source'] !== 'hosted-harness') return undefined;
  const rawRef = accepted?.payload['admissionRef'];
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
