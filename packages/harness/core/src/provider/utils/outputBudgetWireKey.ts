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
 * does not depend on, and strips the same gateway prefixes and tags it does
 * (`openai/gpt-5.5`, `openai:gpt-5.5`, `gateway|gpt-5.4`, `openai.gpt-5.5`,
 * `gpt-5.5:batch`) so the two copies agree on every id; `gpt-oss` and GPT-4.x
 * accept either key and stay on `max_tokens`.
 */
const MAX_COMPLETION_TOKENS_FAMILIES = /^(?:gpt-[5-9]|o\d)(?![a-z])/;

/**
 * Wire key the output budget travels under for `modelId` when nothing more
 * specific is declared. A custom provider's `models[].maxTokensField` (or a
 * built-in model table entry) always wins over this family rule.
 */
export function outputBudgetWireKey(modelId: string): OutputBudgetWireKey {
  return MAX_COMPLETION_TOKENS_FAMILIES.test(bareModelId(modelId))
    ? 'max_completion_tokens'
    : 'max_tokens';
}

/**
 * Variant tags a gateway appends after a colon (`gpt-5.5:batch` on
 * OpenRouter, `qwen3-coder:free`, Ollama-style `:32b`). The right half is a
 * tag there, not a model, so it is removed before the `authType:model` split
 * below keeps the right half. Same closed set as core's `normalize()`;
 * `:batch` is not in it, so it is stripped separately, as core's
 * `outputBudgetWireKey` does.
 */
const TRAILING_TAG =
  /:(?:free|beta|extended|thinking|online|nitro|floor|exacto|latest|\d+(?:\.\d+)?(?:x\d+)?b(?:-[\w.]+)*)$/;

/**
 * The model name with every prefix shape gateways put in front of it removed,
 * in the order core's `normalize()` applies: path prefix (`openai/gpt-5.5`),
 * pipe prefix (`gateway|gpt-5.4`), a Bedrock build tag (`gpt-oss-120b-1:0`),
 * a trailing variant tag, a left-side `authType:` or `family:` prefix
 * (`openai:gpt-5.5`), and finally the dotted publisher prefix
 * (`openai.gpt-5.5`).
 */
function bareModelId(modelId: string): string {
  let s = modelId
    .trim()
    .toLowerCase()
    .replace(/:batch(?=:|$)/g, '');
  s = s.replace(/^.*\//, '');
  s = s.split('|').pop() ?? s;
  s = s.replace(/:\d+$/, '');
  s = s.replace(TRAILING_TAG, '');
  s = s.split(':').pop() ?? s;
  return s.replace(/^(?:[a-z][a-z-]*\.)+/, '');
}
