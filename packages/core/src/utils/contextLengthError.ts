/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ContextLengthExceededInfo {
  isExceeded: boolean;
  message: string;
  actualTokens?: number;
  limitTokens?: number;
  /**
   * What `limitTokens` bounds. `'input'` when the matched wording names the
   * prompt/input allowance (DashScope's input range, an input token-count
   * maximum), `'total'` when it names the context window itself (`maximum
   * context length`, llama.cpp's available context size). Unset when the
   * wording does not say (a bare `N tokens > M`), so a consumer that needs a
   * window can treat "unknown" as "not an input bound" and keep its previous
   * behavior.
   */
  limitKind?: 'input' | 'total';
}

const MAX_COLLECT_DEPTH = 4;

const TIMEOUT_PATTERNS = [
  /\bcontext deadline exceeded\b/i,
  /\bdeadline exceeded\b/i,
  /\b(?:request|connection|read|context)\s+timed out\b/i,
  /\b(?:request|connection|read|context)\s+timeout\b/i,
  /\b(?:timeout|timed out)\s+(?:after|while|during)\b/i,
];

const CONTEXT_LENGTH_PATTERNS = [
  /\bcontext[_\s-]?length[_\s-]?exceeded\b/i,
  /\bmaximum context length\b/i,
  // SGLang: "The input (40000 tokens) is longer than the model's context
  // length (32768 tokens)."
  /\bis longer than the model's context length\b/i,
  /\bprompt\s+(?:is\s+)?too long\b/i,
  /\binput\s+(?:token\s+)?(?:count\s+|length\s+)?(?:is\s+)?too long\b/i,
  /\brange of input length should be\b/i,
  // Hugging Face TGI: "Input validation error: `inputs` tokens +
  // `max_new_tokens` must be <= 32768. Given: 40000 `inputs` tokens and 1000
  // `max_new_tokens`" and "`inputs` must have less than 32768 tokens. Given:
  // 40000".
  /\binputs`?\s+tokens\s*\+\s*`?max_new_tokens`?\s+must be\s*<=/i,
  /\binputs`?\s+must have less than\s+\d[\d,]*\s+tokens\b/i,
  /\btoo many tokens\b/i,
  /\btokens?\s*>\s*[\d,]+\s*(?:maximum|max|limit)\b/i,
  /\b(?:input|prompt|messages?|context)\b[^\n]{0,120}\btokens?\b[^\n]{0,120}\bexceed(?:s|ed|ing)?\b/i,
  // llama.cpp: "request (279935 tokens) exceeds the available context size
  // (262144 tokens), try increasing it" (#13415).
  /\bexceeds the available context size\b/i,
  // Kimi / OpenAI-compatible servers: "The input (1347344 tokens) is longer
  // than the model's context length (1048576 tokens)."
  /\bis\s+longer\s+than\s+(?:the\s+)?(?:model['’]s\s+)?context\s+length\b/i,
  // LM Studio: "Trying to keep the first 111490 tokens when context the
  // overflows. However, the model is loaded with context length of only 32768
  // tokens, which is not enough." and "The number of tokens to keep from the
  // initial prompt is greater than the context length."
  /\btokens when context (?:the\s+)?overflows\b/i,
  /\btokens to keep from the initial prompt is greater than the context length\b/i,
];

function parseInteger(value: string): number {
  return Number.parseInt(value.replace(/,/g, ''), 10);
}

function parseTokenCounts(text: string): {
  actualTokens?: number;
  limitTokens?: number;
  limitKind?: 'input' | 'total';
} {
  // Digit runs are capped at 32 characters so an unanchored scan does not
  // backtrack through a long run of digits from every position.
  const greaterThanMatch = text.match(
    /(\d[\d,]{0,31})\s*tokens?\s*>\s*(\d[\d,]{0,31})/i,
  );
  if (greaterThanMatch) {
    return {
      actualTokens: parseInteger(greaterThanMatch[1]!),
      limitTokens: parseInteger(greaterThanMatch[2]!),
    };
  }

  // OpenAI says "maximum context length is N tokens ... requested M tokens";
  // SGLang says "maximum context length of N tokens. You requested a total of
  // M tokens: K tokens from the input messages and ...". SGLang's total also
  // counts the completion budget, so its input count is the better anchor.
  const openAiMatch = text.match(
    /maximum context length (?:is|of)\s*(\d[\d,]{0,31})\s*tokens?[\s\S]*?(?:resulted in|requested(?: a total of)?|used)\s*(\d[\d,]{0,31})\s*tokens?(?::\s*(\d[\d,]{0,31})\s*tokens? from the input messages)?/i,
  );
  if (openAiMatch) {
    return {
      actualTokens: parseInteger(openAiMatch[3] ?? openAiMatch[2]!),
      limitTokens: parseInteger(openAiMatch[1]!),
      limitKind: 'total',
    };
  }

  // SGLang states the window as "maximum context length of N tokens".
  const maxContextLimitMatch = text.match(
    /maximum context length (?:is|of)\s*(\d[\d,]{0,31})\s*tokens?/i,
  );
  if (maxContextLimitMatch) {
    return {
      limitTokens: parseInteger(maxContextLimitMatch[1]!),
      limitKind: 'total',
    };
  }

  // SGLang: "The input (40000 tokens) is longer than the model's context
  // length (32768 tokens)."
  const sglangMatch = text.match(
    /input \(\s*(\d[\d,]{0,31})\s*tokens?\s*\) is longer than the model's context length \(\s*(\d[\d,]{0,31})\s*tokens?\s*\)/i,
  );
  if (sglangMatch) {
    return {
      actualTokens: parseInteger(sglangMatch[1]!),
      limitTokens: parseInteger(sglangMatch[2]!),
      limitKind: 'total',
    };
  }

  const inputExceedsMatch = text.match(
    /input\s+token\s+(?:count|length)[^\d]*(\d[\d,]{0,31})[\s\S]*?exceed(?:s|ed)?[\s\S]*?(?:maximum|limit)[^\d]*(\d[\d,]{0,31})/i,
  );
  if (inputExceedsMatch) {
    return {
      actualTokens: parseInteger(inputExceedsMatch[1]!),
      limitTokens: parseInteger(inputExceedsMatch[2]!),
      limitKind: 'input',
    };
  }

  // DashScope: "Range of input length should be [1, 196608]" — the upper
  // bound is the server's REAL input ceiling (observed to differ from the
  // configured context window), so parse it out for the retry paths. It
  // bounds the prompt, not the window: `prompt + max_tokens` may exceed it.
  const rangeMatch = text.match(
    /range of input length should be\s*\[\s*\d[\d,]*\s*,\s*(\d[\d,]*)\s*\]/i,
  );
  if (rangeMatch) {
    return {
      limitTokens: parseInteger(rangeMatch[1]!),
      limitKind: 'input',
    };
  }

  // TGI bounds `inputs + max_new_tokens` by `max_total_tokens`, the server's
  // real window, and the prompt alone by `max_input_tokens`. Either way the
  // `inputs` count is the prompt size compaction should start from.
  const tgiTotalMatch = text.match(
    /must be\s*<=\s*(\d[\d,]{0,31})\.?\s*Given:\s*(\d[\d,]{0,31})\s*`?inputs`?\s+tokens/i,
  );
  if (tgiTotalMatch) {
    return {
      actualTokens: parseInteger(tgiTotalMatch[2]!),
      limitTokens: parseInteger(tgiTotalMatch[1]!),
      limitKind: 'total',
    };
  }
  const tgiInputMatch = text.match(
    /must have less than\s+(\d[\d,]{0,31})\s+tokens\.?\s*Given:\s*(\d[\d,]{0,31})/i,
  );
  if (tgiInputMatch) {
    return {
      actualTokens: parseInteger(tgiInputMatch[2]!),
      limitTokens: parseInteger(tgiInputMatch[1]!),
      limitKind: 'input',
    };
  }

  // llama.cpp: "request (279935 tokens) exceeds the available context size
  // (262144 tokens), try increasing it" — the SECOND number is the server's
  // real ceiling (its `-c` / model `n_ctx`), which routinely differs from the
  // window we inferred from the model id. The reactive-compaction anchor
  // consumes `actualTokens`; a `limitKind` of `'total'` makes `limitTokens`
  // eligible as `observedServerCeiling` for reactive compaction sizing
  // (#13432).
  const llamaCppMatch = text.match(
    /\(\s*(\d[\d,]*)\s*tokens?\s*\)\s*exceeds the available context size\s*\(\s*(\d[\d,]*)\s*tokens?\s*\)/i,
  );
  if (llamaCppMatch) {
    return {
      actualTokens: parseInteger(llamaCppMatch[1]!),
      limitTokens: parseInteger(llamaCppMatch[2]!),
      limitKind: 'total',
    };
  }

  // Kimi / OpenAI-compatible servers: "The input (1347344 tokens) is longer
  // than the model's context length (1048576 tokens)."
  const longerThanContextMatch = text.match(
    /\(\s*(\d[\d,]{0,31})\s*tokens?\s*\)\s*is\s+longer\s+than\s+(?:the\s+)?(?:model['’]s\s+)?context\s+length\s*\(\s*(\d[\d,]{0,31})\s*tokens?\s*\)/i,
  );
  if (longerThanContextMatch) {
    return {
      actualTokens: parseInteger(longerThanContextMatch[1]!),
      limitTokens: parseInteger(longerThanContextMatch[2]!),
      limitKind: 'total',
    };
  }

  const lmStudioMatch = text.match(
    /keep the first\s+(\d[\d,]{0,31})\s+tokens when context (?:the\s+)?overflows[\s\S]{0,200}?context length of only\s+(\d[\d,]{0,31})\s+tokens/i,
  );
  if (lmStudioMatch) {
    return {
      actualTokens: parseInteger(lmStudioMatch[1]!),
      limitTokens: parseInteger(lmStudioMatch[2]!),
      limitKind: 'total',
    };
  }

  return {};
}

function tryParseEmbeddedJson(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      // Fall through to embedded-object parsing.
    }
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) {
    return undefined;
  }

  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

function safeReadProperty(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function enumerableValues(value: object): unknown[] {
  try {
    return Object.values(value);
  } catch {
    try {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      return Object.values(descriptors)
        .filter(
          (descriptor): descriptor is PropertyDescriptor & { value: unknown } =>
            'value' in descriptor && descriptor.enumerable === true,
        )
        .map((descriptor) => descriptor.value);
    } catch {
      return [];
    }
  }
}

function collectStrings(
  value: unknown,
  seen: Set<object>,
  depth = 0,
): string[] {
  if (depth > MAX_COLLECT_DEPTH || value === null || value === undefined) {
    return [];
  }

  if (typeof value === 'string') {
    const parsed = tryParseEmbeddedJson(value);
    if (parsed === undefined) {
      return [value];
    }
    return [value, ...collectStrings(parsed, seen, depth + 1)];
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return [String(value)];
  }

  if (typeof value !== 'object') {
    return [];
  }

  if (seen.has(value)) {
    return [];
  }
  seen.add(value);

  const strings: string[] = [];
  if (value instanceof Error) {
    const name = safeReadProperty(value, 'name');
    const message = safeReadProperty(value, 'message');

    if (typeof name === 'string') {
      strings.push(name);
    }
    if (typeof message === 'string') {
      strings.push(message);
    }
    strings.push(
      ...collectStrings(safeReadProperty(value, 'cause'), seen, depth + 1),
    );
  }

  for (const nested of enumerableValues(value)) {
    strings.push(...collectStrings(nested, seen, depth + 1));
  }

  return strings;
}

function uniqueNonEmpty(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function getContextLengthExceededInfo(
  error: unknown,
): ContextLengthExceededInfo {
  const fragments = uniqueNonEmpty(collectStrings(error, new Set<object>()));
  const message = fragments.join('\n');
  // The timeout veto is applied per fragment, alongside the context-length
  // test it is vetoing. Testing it against the joined message instead let a
  // timeout phrase anywhere in the error object suppress detection for the
  // whole error -- and provider SDKs routinely attach retry/attempt metadata,
  // so an overflow arriving with `previous attempt: request timed out` in a
  // sibling field was reported as not-an-overflow and never reached the
  // compaction path. A fragment counts as evidence only if it names a
  // context-length failure and is not itself a timeout message.
  const isExceeded = fragments.some(isOverflowText);
  // Counts are read from the rejection fragment itself, like
  // statedContextWindows: a count in a sibling field belongs to another
  // request.
  const counts = isExceeded ? overflowCounts(fragments) : {};

  return {
    isExceeded,
    message,
    ...counts,
  };
}

function overflowCounts(
  fragments: string[],
): ReturnType<typeof parseTokenCounts> {
  for (const fragment of fragments.filter(isOverflowText)) {
    const counts = parseTokenCounts(fragment);
    if (counts.limitTokens !== undefined || counts.actualTokens !== undefined) {
      return counts;
    }
  }
  return {};
}

/** A fragment that names a context-length failure and is not a timeout. */
function isOverflowText(fragment: string): boolean {
  return (
    CONTEXT_LENGTH_PATTERNS.some((pattern) => pattern.test(fragment)) &&
    !TIMEOUT_PATTERNS.some((pattern) => pattern.test(fragment))
  );
}

/**
 * The context windows the error's rejections state: one per fragment that is
 * itself a context-length rejection, when its wording names the window. A
 * request may only be made smaller by these. An earlier attempt's rejection
 * carried in another field still names a window the same server stated, so
 * the caller takes the smallest. Two kinds of figure are left out: an untyped
 * "N tokens > M" (rate-limit and quota text share the shape), and an input
 * bound, which lets `prompt + max_tokens` exceed it, so sizing a window by it
 * floors the summary budget (#13876).
 */
export function statedContextWindows(error: unknown): number[] {
  return uniqueNonEmpty(collectStrings(error, new Set<object>()))
    .filter(isOverflowText)
    .map(parseTokenCounts)
    .flatMap((counts) =>
      counts.limitKind === 'total' && counts.limitTokens !== undefined
        ? [counts.limitTokens]
        : [],
    );
}

export function isContextLengthExceededError(error: unknown): boolean {
  return getContextLengthExceededInfo(error).isExceeded;
}
