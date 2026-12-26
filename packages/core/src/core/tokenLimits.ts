import {
  lookupModelCatalog,
  versionSpellingAlias,
} from '../models/model-catalog.js';
import { KIMI_K3_GENERATION } from '../models/constants.js';
import { isDashScopeProvider } from './openaiContentGenerator/provider/dashscope-detection.js';

type Model = string;
type TokenCount = number;

/**
 * Token limit types for different use cases.
 * - 'input': Maximum input context window size
 * - 'output': Maximum output tokens that can be generated in a single response
 */
export type TokenLimitType = 'input' | 'output';

export interface TokenLimitOptions {
  /**
   * Configured endpoint base URL, when known. Commercial Qwen API 1M rules
   * (e.g. `/^qwen3\.\d/`) only apply when `baseUrl` is omitted or resolves to
   * a DashScope / Qwen commercial endpoint; custom or local OpenAI-compatible
   * endpoints fall through to the open-source 256K Qwen family limit.
   */
  baseUrl?: string;
}

/**
 * Whether `baseUrl` points at a DashScope or Qwen commercial API endpoint (or
 * is omitted, preserving legacy behavior for callers without endpoint context).
 */
export function isQwenCommercialBaseUrl(baseUrl: string | undefined): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return true;
  if (isDashScopeProvider({ baseUrl: trimmed })) return true;
  try {
    const hostname = new URL(trimmed).hostname.toLowerCase();
    return hostname === 'api.qwen.ai' || hostname.endsWith('.qwen.ai');
  } catch {
    // A value that is not a URL (e.g. the QWEN_OAUTH sentinel
    // `DYNAMIC_QWEN_OAUTH_BASE_URL`) cannot be a custom endpoint in use, so
    // keep the legacy commercial rules.
    return true;
  }
}

export const DEFAULT_TOKEN_LIMIT: TokenCount = 200_000; // 200K tokens
export const DEFAULT_OUTPUT_TOKEN_LIMIT: TokenCount = 32_000; // 32K tokens

// Below this window, the 85% auto-compaction threshold can leave less than
// the 4K minimum output budget. Keep those catalog values from becoming
// automatic defaults; existing family tables remain the fallback.
export const MIN_AUTO_DETECTED_CONTEXT_WINDOW: TokenCount = 32_000;

export const ESCALATED_MAX_TOKENS: TokenCount = 64_000;

/**
 * Ceiling on the auto (non-user-configured) output request. Models
 * advertising output limits above this are clipped down; users who
 * genuinely need more set max_tokens explicitly (respected up to the
 * model's real limit). Same value as the MAX_TOKENS escalation target —
 * escalation-on-truncation raises the request up to this ceiling, never
 * past it.
 */
export const OUTPUT_TOKEN_CEILING: TokenCount = ESCALATED_MAX_TOKENS;

/**
 * Floor applied to the window ROOM when clamping an output request: when the
 * prompt has (nearly) filled the window, still ask for at least this much
 * rather than max_tokens <= 0 — compaction/hard-rescue owns that regime. An
 * explicit user ceiling below this floor is still respected (the floor
 * bounds the room, not the ceiling), and a window too small to hold the
 * floor wins the same way: `clampOutputTokensToWindow` caps it by
 * `window − prompt`, where a count-based estimate's prompt is taken without
 * its 20K overhead pad (#15486). Must stay below ~5K so that
 * `margin + MIN_CLAMPED_OUTPUT_TOKENS` fits
 * inside the headroom compaction leaves free (15% of a 100K window); see the
 * window-clamp design doc. That derivation is large-window-only — below
 * ≈26.7K the margin's own 10K floor plus this one exceed the whole window,
 * which is why the cap exists (#13252).
 */
export const MIN_CLAMPED_OUTPUT_TOKENS: TokenCount = 4_000;

/**
 * Safety headroom subtracted from the window before sizing the output
 * request: absorbs prompt-estimation error plus system/tool/schema overhead
 * not captured by the API-reported prompt count. Deliberately conservative —
 * a generous margin only trims output in the final approach to compaction,
 * while an under-sized one reintroduces the #5950 400s.
 */
export function outputClampMargin(contextWindowSize: number): TokenCount {
  return Math.max(10_000, Math.round(0.05 * contextWindowSize));
}

/**
 * Size an output request to the room actually left in the context window:
 * `min(ceiling, window − prompt − margin)`, floored at
 * `min(MIN_CLAMPED_OUTPUT_TOKENS, window − prompt)`. Makes
 * `prompt + max_tokens ≤ window` an invariant on every main-turn request
 * whose prompt still fits the window (issue #5950 becomes structurally
 * impossible), which is what lets compaction thresholds run against the
 * full window with no output reservation. Once the prompt alone reaches the
 * window that inequality is unsatisfiable for any provider-valid
 * `max_tokens`, so the result bottoms out at 1 and compaction/hard-rescue
 * owns the recovery — same shape as `computeCompactionOutputBudget`.
 *
 * With `floorPromptTokens` below `promptTokens` the invariant holds against
 * `floorPromptTokens` instead: the floor may exceed the room `promptTokens`
 * leaves, by up to their difference. #15486 relaxes it this way on purpose
 * for count-based estimates, whose 20K overhead pad stands for overhead the
 * count already carries. If such a count still misses overhead, a real
 * prompt above `window − MIN_CLAMPED_OUTPUT_TOKENS` gets a context-overflow
 * 400 instead of a max_tokens 1 reply that ends the turn. On a first send
 * reactive overflow recovery handles it. A recovery send after a truncated
 * reply has no such recovery, so it passes `floorPromptTokens` only when that
 * reply reported usage. A fresh history walk (count 0) passes none and keeps
 * the strict invariant.
 *
 * @param outputCeiling - Upper bound on the request: the user's explicit
 *   max_tokens when set, else `min(tokenLimit(model,'output'),
 *   OUTPUT_TOKEN_CEILING)`.
 * @param contextWindowSize - The configured context window.
 * @param promptTokens - Estimated prompt size; use the API-authoritative
 *   count where available (a fresh chars/4 estimate under-counts CJK and
 *   tool-heavy prompts, which is the one way a residual 400 could return).
 * @param floorPromptTokens - Prompt size the floor is capped by. Defaults to
 *   `promptTokens`. A caller that padded `promptTokens` for overhead its
 *   estimate already carries passes the unpadded estimate, so the pad can
 *   shrink the room but cannot by itself push the request below the floor
 *   (#15486).
 */
export function clampOutputTokensToWindow(
  outputCeiling: number,
  contextWindowSize: number,
  promptTokens: number,
  floorPromptTokens: number = promptTokens,
): TokenCount {
  const room =
    contextWindowSize - promptTokens - outputClampMargin(contextWindowSize);
  // Cap the floor by the room the window actually has left for output, so it
  // can never push `prompt + max_tokens` past `contextWindowSize`. Uncapped,
  // the 4K floor does exactly that on a user-configured small window: at
  // window 8192 / prompt 5000 the 10K margin floor drives room to −6808 and
  // the request goes out at 4000, i.e. 9000 > 8192 (#13252). Still ≥ 1 so
  // `max_tokens` stays provider-valid when the prompt already fills the
  // window. The caller of a count-based estimate passes it unpadded as
  // `floorPromptTokens` (#15486), raised to what the request visibly carries:
  // the 20K pad stands for overhead a count from provider usage already
  // carries, and on a window smaller than the pad a padded cap is negative
  // for any prompt, so the request went out with max_tokens 1 although the
  // prompt fit. A fresh history walk really misses that overhead, so its
  // padded estimate still sets the cap.
  const floor = Math.max(
    1,
    Math.min(MIN_CLAMPED_OUTPUT_TOKENS, contextWindowSize - floorPromptTokens),
  );
  // Floor the ROOM, then cap by the ceiling — never the other way around: an
  // explicit ceiling below the floor (e.g.
  // QWEN_CODE_MAX_OUTPUT_TOKENS=2000 on a capacity-constrained backend) must
  // be respected, not inflated to the floor.
  return Math.min(outputCeiling, Math.max(floor, room));
}

export function parsePositiveIntegerEnvValue(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;

  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;

  return parsed;
}

/**
 * Accurate numeric limits:
 * - power-of-two approximations (128K -> 131072, 256K -> 262144, etc.)
 * - vendor-declared exact values (e.g., 200k -> 200000, 1m -> 1000000) are
 *   used as stated in docs.
 */
const LIMITS = {
  '32k': 32_768,
  '64k': 65_536,
  '128k': 131_072,
  '192k': 196_608, // MiniMax-M2.5 context window
  '200k': 200_000, // vendor-declared decimal, used by OpenAI, Anthropic, etc.
  '256k': 262_144,
  '272k': 272_000, // vendor-declared decimal, GPT-5.x input (400K total - 128K output)
  '384k': 384_000, // vendor-declared decimal, DeepSeek V4 max output
  '400k': 400_000, // vendor-declared decimal, used by OpenAI GPT-5.x
  '512k': 524_288,
  '1m': 1_000_000,
  // Output token limits (typically much smaller than input limits)
  '4k': 4_096,
  '8k': 8_192,
  '16k': 16_384,
} as const;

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

/**
 * Opus tiers that get the extended 1M input / 128K output window (Opus
 * 4.6-4.8 and every 5.x). One pattern feeds the input table, the output
 * table, and defaultOutputCeiling's ceiling exemption so a future tier bump
 * can't update one site and silently leave another clamping the same model.
 * No `g`/`y` flag, so sharing the instance across `.test()` sites is safe.
 */
const CLAUDE_OPUS_EXTENDED = /^claude-opus-(?:4-(?:6|7|8)|5)/;

/**
 * qwen4-max: `max_tokens` caps thinking + answer together (262,144 in thinking
 * mode), so the flat 64K auto ceiling would be consumed by thinking alone.
 * Exempt it from OUTPUT_TOKEN_CEILING like CLAUDE_OPUS_EXTENDED;
 * clampOutputTokensToWindow still bounds every request by window room. Scoped
 * to qwen4-max (not the whole qwen4 prefix): the combined cap is a qwen4-max
 * contract, and other qwen4* routes keep their shipped output limit.
 */
const QWEN4_OUTPUT_EXTENDED = /^qwen4-max/;

/**
 * GPT-5 through GPT-9 and the `gpt-daybreak` models, shared by the input and
 * output tables. Single digits only, so Azure's legacy `gpt-35-turbo` keeps
 * the GPT fallback.
 */
const GPT_5_PLUS = /^gpt-(?:[5-9]|daybreak)/;

/**
 * qwen4-max non-thinking output cap: with thinking disabled the gateway rejects
 * max_tokens above 131,072 (400 range error), while thinking mode allows the
 * full 262,144. The pipeline clamps the final disable shape to this value.
 */
export const QWEN4_NON_THINKING_OUTPUT_CAP: TokenCount = 131_072;

type PatternEntry = readonly [
  pattern: RegExp,
  limit: TokenCount,
  options?: { commercialQwenOnly?: boolean },
];

/** Ordered regex patterns: most specific -> most general (first match wins). */
const PATTERNS: PatternEntry[] = [
  // -------------------
  // Google Gemini
  // -------------------
  [/^gemini-3/, LIMITS['1m']], // Gemini 3.x (Pro, Flash, 3.1, etc.): 1M
  [/^gemini-/, LIMITS['1m']], // Gemini fallback (1.5, 2.x): 1M

  // -------------------
  // OpenAI
  // -------------------
  [GPT_5_PLUS, LIMITS['272k']], // GPT-5.x and later: 272K input (400K total - 128K output)
  [/^gpt-/, LIMITS['128k']], // GPT fallback (4o, 4.1, etc.): 128K
  [/^o\d/, LIMITS['200k']], // o-series (o3, o4-mini, etc.): 200K

  // -------------------
  // Anthropic Claude
  // -------------------
  [CLAUDE_OPUS_EXTENDED, LIMITS['1m']], // Opus 4.6-4.8, Opus 5.x: 1M
  [/^claude-/, LIMITS['200k']], // All Claude models: 200K

  // -------------------
  // Alibaba / Qwen
  // -------------------
  // Commercial API models (1,000,000 context). Gated on DashScope / Qwen
  // commercial endpoints so local Qwen3.x/4.x models served over custom
  // OpenAI-compatible baseUrls fall through to the 256K family limit instead
  // of inheriting a 1M window that disables auto-compaction.
  [/^qwen3-coder-plus/, LIMITS['1m'], { commercialQwenOnly: true }],
  [/^qwen3-coder-flash/, LIMITS['1m'], { commercialQwenOnly: true }],
  [/^qwen3\.\d/, LIMITS['1m'], { commercialQwenOnly: true }],
  // 1M is the forward default for the qwen4 generation, so qwen4.x releases
  // need no further code change. The catalog still wins once models.dev
  // publishes a qwen4 entry with a different window.
  [/^qwen4/, LIMITS['1m'], { commercialQwenOnly: true }],
  [/^qwen-plus-latest$/, LIMITS['1m'], { commercialQwenOnly: true }],
  [/^qwen-flash-latest$/, LIMITS['1m'], { commercialQwenOnly: true }],
  // Invite-only series aliases (`qwen-latest-series-invite-202610-m4`) name no
  // model generation the rows above key on and are absent from models.dev, so
  // they fell through to the 256K family row. The whole series is 1M; the
  // trailing hyphen keeps the prefix off ids that merely share its letters.
  [/^qwen-latest-series-/, LIMITS['1m'], { commercialQwenOnly: true }],
  [/^coder-model$/, LIMITS['1m'], { commercialQwenOnly: true }],
  // Commercial API models (256K context)
  [/^qwen3-max/, LIMITS['256k']],
  // Open-source Qwen3 variants: 256K native
  [/^qwen3-coder-/, LIMITS['256k']],
  // Qwen fallback (VL, turbo, plus, 2.5, etc.): 256K
  [/^qwen/, LIMITS['256k']],

  // -------------------
  // DeepSeek
  // -------------------
  // The official DeepSeek API serves V4 flash as `deepseek-flash` (the
  // `deepseek-v4.1-flash` spelling is DashScope's); both V4 names carry the
  // 1M window, so flash must not fall through to the 128K family rule.
  [/^deepseek-(?:v4|flash)/, LIMITS['1m']], // DeepSeek V4 (flash, pro): 1M
  [/^deepseek/, LIMITS['128k']],

  // -------------------
  // Zhipu GLM
  // -------------------
  // 1M context is the forward default for new GLM releases (GLM-5.2+, GLM-6.x,
  // and beyond) so they need no future code change. Confirmed 200K families
  // (GLM-5 / 5.0 / 5.1, GLM-4.x and older) are pinned explicitly first.
  [/^glm-5(\.[01])?(-|$)/, 202_752 as TokenCount], // GLM-5 / 5.0 / 5.1: 200K
  [/^glm-(?:[5-9]|\d{2,})/, LIMITS['1m']], // GLM-5.2+, 6.x..9.x, 10.x+: 1M
  [/^glm-/, 202_752 as TokenCount], // GLM <=4.x / non-numeric fallback: 200K

  // -------------------
  // MiniMax
  // -------------------
  [/^minimax-m[34]/i, LIMITS['1m']], // MiniMax-M3, M3.1-Flash, M4: 1,000,000
  [/^minimax-m2\.5/i, LIMITS['192k']], // MiniMax-M2.5: 196,608
  [/^minimax-/i, LIMITS['200k']], // MiniMax fallback: 200K

  // -------------------
  // Moonshot / Kimi
  // -------------------
  // Kimi K3's 256K variant shares the generation prefix but not its window,
  // so it is named before the 1M row (Kimi Code reports 262,144 for it).
  [/^(?:kimi-)?k3-256k$/, LIMITS['256k']],
  // Kimi K3 generation: 1M, including Kimi Code's bare `k3.1-pro` aliases.
  [KIMI_K3_GENERATION, LIMITS['1m']],
  [/^kimi-/, LIMITS['256k']], // Kimi fallback: 256K

  // -------------------
  // ByteDance Seed-OSS (512K)
  // -------------------
  [/^seed-oss/, LIMITS['512k']],
];

/**
 * Output token limit patterns for specific model families.
 * These patterns define the maximum number of tokens that can be generated
 * in a single response for specific models.
 */
const OUTPUT_PATTERNS: Array<[RegExp, TokenCount]> = [
  // Google Gemini
  // Gemini 3.x and 4.x image models get no row, here or in the fallback
  // below, so the catalog's own cap applies (4,096 for 3.1 Flash-Lite Image).
  [/^(?!.*-image(?:-|$))gemini-4/, LIMITS['64k']], // Gemini 4.x: 64K
  [/^(?!.*-image(?:-|$))gemini-3/, LIMITS['64k']], // Gemini 3.x: 64K
  [/^gemini-2[.-]5-computer-use/, 64_000 as TokenCount], // Gemini 2.5 Computer Use: 64,000
  // Gemini 2.5 Pro, Flash and Flash-Lite: 64K. The image, TTS, live and
  // native-audio variants keep the 8K fallback below.
  [
    /^(?!.*-(?:image|tts|live|native-audio))gemini-2[.-]5-(?:pro|flash(?:-lite)?)(?:-|$)/,
    LIMITS['64k'],
  ],
  // `gemini-flash-latest` and `gemini-flash-lite-latest` (normalized without
  // `-latest`) point at the 2.5 generation.
  [/^gemini-flash(?:-lite)?$/, LIMITS['64k']],
  [/^gemini-pro-latest$/, LIMITS['64k']],
  [/^(?!gemini-[34].*-image(?:-|$))gemini-/, LIMITS['8k']], // Gemini fallback (1.5, 2.0): 8K

  // OpenAI
  [GPT_5_PLUS, LIMITS['128k']], // GPT-5.x and later: 128K
  [/^gpt-/, LIMITS['16k']], // GPT fallback: 16K
  [/^o\d/, LIMITS['128k']], // o-series: 128K

  // Anthropic Claude
  [CLAUDE_OPUS_EXTENDED, 128_000 as TokenCount], // Opus 4.6-4.8, Opus 5.x: 128K
  [/^claude-sonnet-4-6/, LIMITS['64k']], // Sonnet 4.6: 64K
  [/^claude-/, LIMITS['64k']], // Claude fallback: 64K

  // Alibaba / Qwen
  [QWEN4_OUTPUT_EXTENDED, LIMITS['256k']], // qwen4-max: max_tokens caps CoT + answer (262,144 thinking)
  [/^qwen3\.\d/, LIMITS['64k']],
  [/^coder-model$/, LIMITS['64k']],
  [/^qwen/, LIMITS['32k']], // Qwen fallback (VL, turbo, plus, etc.): 32K

  // DeepSeek
  [/^deepseek-(?:v4|flash)/, LIMITS['384k']], // DeepSeek V4 (flash, pro): 384K
  [/^deepseek-reasoner/, LIMITS['64k']],
  [/^deepseek-r1/, LIMITS['64k']],
  [/^deepseek-chat/, LIMITS['8k']],

  // Zhipu GLM
  [/^glm-5(?:\.\d+)?(?:-|$)/, LIMITS['128k']],
  [/^glm-4\.7/, LIMITS['16k']],

  // MiniMax
  [/^minimax-m4/i, LIMITS['128k']], // MiniMax-M4: 131,072
  [/^minimax-m2\.5/i, LIMITS['64k']],

  // Kimi
  [/^kimi-k3/, LIMITS['128k']], // Kimi K3: 128K default max output (up to 1M configurable)
  [/^kimi-k2\.5/, LIMITS['32k']],
];

/**
 * The curated output limit for a normalized id, from its own spelling or from
 * the other spelling of the same version. OUTPUT_PATTERNS is written against
 * one spelling while the catalog commits both, so a spelling no row names
 * would fall through to models.dev's unadjusted `output` and outrank the pin
 * on its own twin (`glm-4-7` sized requests at 131,072 while `/^glm-4\.7/`
 * caps `glm-4.7` at 16,384). The id's own row wins, so the twin only reaches
 * ids the alias pass added. `hasExplicitOutputLimit` reads the same rule, so a
 * curated limit is never served without also clamping an explicit request.
 */
function curatedOutputLimit(norm: string): TokenCount | undefined {
  const twin = versionSpellingAlias(norm);
  for (const spelling of twin === undefined ? [norm] : [norm, twin]) {
    for (const [regex, limit] of OUTPUT_PATTERNS) {
      if (regex.test(spelling)) {
        return limit;
      }
    }
  }
  return undefined;
}

function matchesCommercialOnlyRow(norm: string): boolean {
  for (const [regex, , entryOptions] of PATTERNS) {
    if (regex.test(norm)) {
      return entryOptions?.commercialQwenOnly === true;
    }
  }
  return false;
}

function findTokenLimit(
  model: Model,
  type: TokenLimitType = 'input',
  options?: TokenLimitOptions,
): TokenCount | undefined {
  const norm = normalize(model);
  let catalog = lookupModelCatalog(norm);
  if (!catalog) {
    // A terminal dotted version may be stripped as a suffix (deepseek-v3.1 ->
    // deepseek). Retry its original spelling's alias before normalizing so the
    // catalog's dashed entry remains reachable without changing normalization.
    const alias = versionSpellingAlias(model);
    const rawNorm = model.toLowerCase().replace(/^.*\//, '');
    if (alias && norm !== rawNorm) {
      catalog = lookupModelCatalog(normalize(alias));
    }
  }
  const allowCommercialQwen = isQwenCommercialBaseUrl(options?.baseUrl);
  const fromCatalog = type === 'output' ? catalog?.output : catalog?.context;
  // A non-commercial endpoint may lower its window from the catalog but never
  // raise it above the Qwen family fallback: discarding a smaller catalogued
  // window would inflate it back to that fallback (#13415).
  const usableCatalogContext =
    type === 'input' &&
    fromCatalog !== undefined &&
    fromCatalog >= MIN_AUTO_DETECTED_CONTEXT_WINDOW &&
    (allowCommercialQwen ||
      !matchesCommercialOnlyRow(norm) ||
      fromCatalog <= LIMITS['256k']);
  if (usableCatalogContext) {
    return fromCatalog;
  }

  if (type === 'output') {
    return curatedOutputLimit(norm) ?? fromCatalog;
  }

  for (const [regex, limit, entryOptions] of PATTERNS) {
    if (entryOptions?.commercialQwenOnly && !allowCommercialQwen) {
      continue;
    }
    if (regex.test(norm)) {
      return limit;
    }
  }

  return undefined;
}

/**
 * Whether a curated output limit caps explicit requests. Catalog-only limits
 * supply defaults, but must not clamp a user's endpoint-specific override.
 */
export function hasExplicitOutputLimit(model: Model): boolean {
  return curatedOutputLimit(normalize(model)) !== undefined;
}

export function knownTokenLimit(
  model: Model,
  type: TokenLimitType = 'input',
  options?: TokenLimitOptions,
): TokenCount | undefined {
  return findTokenLimit(model, type, options);
}

/**
 * Return the token limit for a model string based on the specified type.
 *
 * This function determines the maximum number of tokens for either input context
 * or output generation based on the model and token type. It uses the same
 * normalization logic for consistency across both input and output limits.
 *
 * This function is primarily used during config initialization to auto-detect
 * token limits. After initialization, code should use contentGeneratorConfig.contextWindowSize
 * or contentGeneratorConfig.maxOutputTokens directly.
 *
 * @param model - The model name to get the token limit for
 * @param type - The type of token limit ('input' for context window, 'output' for generation)
 * @param options - Optional endpoint context (e.g. `baseUrl`) for commercial-only rules
 * @returns The maximum number of tokens allowed for this model and type
 */
export function tokenLimit(
  model: Model,
  type: TokenLimitType = 'input',
  options?: TokenLimitOptions,
): TokenCount {
  return (
    knownTokenLimit(model, type, options) ??
    (type === 'output' ? DEFAULT_OUTPUT_TOKEN_LIMIT : DEFAULT_TOKEN_LIMIT)
  );
}

/**
 * The default (non-user-configured) output request for a model: its
 * advertised output limit, clipped to OUTPUT_TOKEN_CEILING. This is the one
 * place that policy lives — the send path and both provider layers call it
 * so a model advertising >64K output is clamped consistently everywhere.
 */
export function defaultOutputCeiling(model: Model): TokenCount {
  const outputLimit = tokenLimit(model, 'output');
  const normalized = normalize(model);
  if (
    CLAUDE_OPUS_EXTENDED.test(normalized) ||
    QWEN4_OUTPUT_EXTENDED.test(normalized)
  ) {
    return outputLimit;
  }
  return Math.min(outputLimit, OUTPUT_TOKEN_CEILING);
}

/**
 * Reconcile a user-configured `max_tokens` (from samplingParams) with the
 * send path's window-clamped request value: the smaller wins, so a user's
 * explicit ceiling is honored while never overriding the window clamp
 * upward. Returns undefined when the two can't be reconciled (either side
 * absent), leaving each provider to apply its own fallback — the shared
 * invariant ("user max_tokens is a ceiling, not an escape hatch") stays in
 * one place so a new provider can't silently reopen it.
 */
export function reconcileMaxTokens(
  configMaxTokens: number | null | undefined,
  requestMaxTokens: number | null | undefined,
): number | undefined {
  if (
    typeof configMaxTokens === 'number' &&
    typeof requestMaxTokens === 'number'
  ) {
    return Math.min(configMaxTokens, requestMaxTokens);
  }
  return undefined;
}
