/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentGeneratorConfig } from './contentGenerator.js';
import type { ResolvedReasoning } from './reasoning-overrides.js';
import { normalize } from './tokenLimits.js';
import { AuthType } from '../utils/auth-type.js';

const GEMINI_4_XHIGH_PATTERN = /^gemini-4-(?:neon|hydrogen)(?:-|$)/;

// Google documents this marker for imported function calls without a usable
// signature. It belongs only on the first call of each active Gemini 3+ step.
// https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures
export const GEMINI_HISTORY_TRANSFER_SIGNATURE =
  'skip_thought_signature_validator';

export function isGemini3OrLater(model: string | undefined): boolean {
  const leaf = model?.trim().split('/').pop()?.toLowerCase() ?? '';
  return /^gemini-([3-9]|\d{2,})(?:[.-]|$)/.test(leaf);
}

export function supportsGeminiXhigh(model: string | undefined): boolean {
  return GEMINI_4_XHIGH_PATTERN.test(normalize(model ?? ''));
}

export function getBuiltinGeminiReasoning(
  config: Partial<ContentGeneratorConfig>,
): ResolvedReasoning | undefined {
  if (
    config.authType !== AuthType.USE_GEMINI &&
    config.authType !== AuthType.USE_VERTEX_AI
  ) {
    return undefined;
  }
  const normalized = normalize(config.model ?? '');
  if (!/^gemini-4/.test(normalized)) return undefined;
  return {
    profile: 'gemini',
    thinking: true,
    efforts: GEMINI_4_XHIGH_PATTERN.test(normalized)
      ? ['low', 'medium', 'high', 'xhigh']
      : ['low', 'medium', 'high'],
    defaultEffort: 'high',
    disableField: 'thinking',
    ...(config.thinkingMandatory ? { canDisable: false } : {}),
  };
}
