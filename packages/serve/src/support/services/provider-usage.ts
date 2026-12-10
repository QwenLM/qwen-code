/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Read a provider `usage` object: the realtime shape (`input_tokens`,
 * `output_tokens`) or the chat-completions shape (`prompt_tokens`,
 * `completion_tokens`).
 */
export function parseProviderUsage(raw: unknown): ProviderUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const realtime = 'input_tokens' in raw || 'output_tokens' in raw;
  const inputTokens = count(
    realtime ? raw['input_tokens'] : raw['prompt_tokens'],
  );
  const outputTokens = count(
    realtime ? raw['output_tokens'] : raw['completion_tokens'],
  );
  if (inputTokens === undefined || outputTokens === undefined) {
    return undefined;
  }
  const details =
    raw[realtime ? 'input_tokens_details' : 'prompt_tokens_details'];
  const cachedTokens = Math.min(
    (isRecord(details) ? count(details['cached_tokens']) : undefined) ?? 0,
    inputTokens,
  );
  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    totalTokens: count(raw['total_tokens']) ?? inputTokens + outputTokens,
  };
}
