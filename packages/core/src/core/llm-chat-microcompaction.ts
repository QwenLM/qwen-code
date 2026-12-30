/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { resolveSlimmingConfig } from '../services/compactionInputSlimming.js';
import { estimateContentTokens } from '../services/tokenEstimation.js';

export function microcompactionDelta(
  config: Config,
  before: Content[],
  after: Content[],
): number {
  // Microcompaction preserves indices and reuses untouched entries.
  // Include placeholders in the delta, but never the pending tool result.
  const { authType, baseUrl } = config.getContentGeneratorConfig?.() ?? {};
  const { imageTokenEstimate } = resolveSlimmingConfig(
    config.getChatCompression(),
  );
  const estimate = (entries: Content[]) =>
    estimateContentTokens(
      entries,
      imageTokenEstimate,
      undefined,
      authType,
      baseUrl,
    );
  return (
    estimate(before.filter((entry, i) => entry !== after[i])) -
    estimate(after.filter((entry, i) => entry !== before[i]))
  );
}
