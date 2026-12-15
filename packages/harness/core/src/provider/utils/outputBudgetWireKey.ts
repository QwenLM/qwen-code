/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type OutputBudgetWireKey = 'max_tokens' | 'max_completion_tokens';

/**
 * Model families whose Chat Completions endpoint rejects `max_tokens` with
 * `unsupported_parameter` and only accepts `max_completion_tokens`: OpenAI's
 * GPT-5 and later generations and the o-series. Mirrors
 * `output-budget-key.ts` in `@qwen-code/qwen-code-core`, which this package
 * does not depend on. Gateways that namespace models by publisher
 * (`openai/gpt-5.5` on OpenRouter, `openai.gpt-5.5` on OCI Generative AI)
 * are handled by dropping the vendor prefix; `gpt-oss` and GPT-4.x accept
 * either key and stay on `max_tokens`.
 */
const MAX_COMPLETION_TOKENS_FAMILIES = /^(?:gpt-[5-9]|o\d)(?![a-z])/;

/**
 * Wire key the output budget travels under for `modelId` when nothing more
 * specific is declared. A custom provider's `models[].maxTokensField` (or a
 * built-in model table entry) always wins over this family rule.
 */
export function outputBudgetWireKey(modelId: string): OutputBudgetWireKey {
  const bare = modelId
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/^.*\//, '')
    .replace(/^(?:[a-z][a-z-]*\.)+/, '');
  return MAX_COMPLETION_TOKENS_FAMILIES.test(bare)
    ? 'max_completion_tokens'
    : 'max_tokens';
}
