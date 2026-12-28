/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Robust normalizer: strips provider prefixes, pipes/colons, date/version suffixes, etc. */
export function normalize(model: string): string {
  let s = (model ?? '').toLowerCase().trim();

  // keep final path segment (strip provider prefixes), handle pipe/colon
  s = s.replace(/^.*\//, '');
  s = s.split('|').pop() ?? s;

  // A colon can sit on either side of the model name. `authType:model` and
  // `family:model` put it on the left, and the split below keeps the right
  // half. But OpenRouter variant suffixes and Ollama / LM Studio tags put it
  // on the RIGHT — `qwen3-coder:free`, `gemini-2.5-pro:online`,
  // `qwen2.5-coder:32b` — and there the right half is a tag, not a model, so
  // keeping it discards the model name entirely and every such id silently
  // falls through to the default limit. Those tags are a closed enough set to
  // recognise, so they are removed first and the split below then sees a bare
  // model name. `modelId.ts` documents the same collision from the other side
  // ("Model IDs can legitimately contain colons").
  s = s.replace(
    /:(?:free|beta|extended|thinking|online|nitro|floor|exacto|latest|\d+(?:\.\d+)?(?:x\d+)?b(?:-[\w.]+)*)$/,
    '',
  );

  s = s.split(':').pop() ?? s;

  // collapse whitespace to single hyphen
  s = s.replace(/\s+/g, '-');

  // Anthropic Claude Model Group aliases from LiteLLM / Vertex / Bedrock-style
  // proxies frequently use a dotted minor version (`claude-opus-4.8`) rather
  // than the canonical hyphenated form (`claude-opus-4-8`). The trailing-
  // suffix strip below treats `-4.8` as a dashed-word version tag and eats
  // it, collapsing the id to `claude-opus` which then falls through to the
  // generic Claude fallback (200K input / 64K output) and defeats the 1M /
  // 128K carve-outs for Opus 4.6+. Rewrite the dotted minor to hyphenated
  // up front so every downstream regex sees the canonical form regardless
  // of which alias the proxy exposed.
  //
  // Runs AFTER the whitespace collapse so space-separated display names
  // (`Claude Opus 4.8`) reach it hyphenated. The family segment is matched
  // as `[a-z]+` rather than an enumerated list so it can't drift from
  // anthropicContentGenerator.ts's CLAUDE_MODEL_FAMILIES; this is safe
  // because the rewrite only has observable effect via the family-specific
  // downstream patterns. An already-hyphenated minor plus any further dotted
  // components (`claude-opus-4-8.0`, `claude-opus-4.8.0`) is folded too so
  // the version parser and the limit tables agree on every alias shape.
  s = s.replace(/^(claude-[a-z]+-\d+(?:-\d+)?)\.(\d+)(?:\.\d+)*/, '$1-$2');

  // Quantized Hugging Face builds name the method after the model
  // (`Qwen2.5-72B-Instruct-AWQ`, `-GPTQ-Int4`, `GLM-4.5-Air-FP8`). Drop it
  // first so the build gets its base model's catalog window rather than a
  // broader family row (262K instead of Qwen2.5's 131K).
  s = s.replace(/-(?:awq|fp8|gptq(?:-int[48])?)$/, '');

  // remove trailing build / date / revision suffixes:
  // - dates (e.g., -20250219), -v1, version numbers, 'latest', 'preview' etc.
  s = s.replace(/-preview/g, '');
  // Special handling for model names that include date/version as part of the model identifier
  // - Qwen models: qwen-plus-latest, qwen-flash-latest, qwen-vl-max-latest
  // - gemini-pro-latest: bare gemini-pro is the legacy 1.0 Pro
  // - Kimi models: kimi-k2-0905, kimi-k2-0711, etc. (keep date for version distinction)
  // - DeepSeek V4: the trailing -v4 IS the generation the limit tables key
  //   on; stripping it drops the bare alias onto the generic ^deepseek row
  if (
    !s.match(/^(?:qwen-(?:plus|flash|vl-max)|gemini-pro)-latest$/) &&
    !s.match(/^kimi-k2-\d{4}$/) &&
    !s.match(/^deepseek-v4/)
  ) {
    // Regex breakdown:
    // -(?:...)$ - Non-capturing group for suffixes at the end of the string
    // The following patterns are matched within the group:
    //   \d{4,} - Match 4 or more digits (dates) like -20250219 -0528 (4+ digit dates)
    //   \d+x\d+b - Match patterns like 4x8b, -7b, -70b
    //   v\d+(?:\.\d+)* - Match version patterns starting with 'v' like -v1, -v1.2, -v2.1.3
    //   (?<=-[^-]+-)\d+(?:\.\d+)+ - Match version numbers with dots that are preceded by another dash,
    //     like -1.1, -2.0.1 but only when they are preceded by another dash, Example: model-test-1.1 → model-test;
    //     Note: this does NOT match 4.1 in gpt-4.1 because there's no dash before -4.1 in that context.
    //   latest|exp - Match the literal string "latest" or "exp"
    s = s.replace(
      /-(?:\d{4,}|\d+x\d+b|v\d+(?:\.\d+)*|(?<=-[^-]+-)\d+(?:\.\d+)+|latest|exp)$/g,
      '',
    );
  }

  // remove quantization / numeric / precision suffixes common in local/community models
  s = s.replace(/-(?:\d?bit|int[48]|bf16|fp16|q[45]|quantized)$/g, '');

  return s;
}
