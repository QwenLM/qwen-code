/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { appendFileSync } from 'node:fs';
import { Transform } from 'node:stream';

interface GitHubPrUsage {
  requests: number;
  unknownRequests: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
}

interface ParsedUsage {
  input: number | null;
  output: number | null;
  cached: number | null;
  total: number | null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function add(a: number | null, b: number | null) {
  return a === null || b === null ? null : count(a + b);
}

function parseUsage(text: string): ParsedUsage | undefined {
  try {
    const usage = JSON.parse(text)?.usage;
    if (!usage || typeof usage !== 'object') return;
    const input = count(usage.prompt_tokens);
    const output = count(usage.completion_tokens);
    const total = count(usage.total_tokens) ?? add(input, output);
    if (input === null && output === null && total === null) return;
    const cachedRaw =
      count(usage.prompt_tokens_details?.cached_tokens) ??
      count(usage.cached_tokens);
    const cached =
      cachedRaw === null || input === null ? null : Math.min(cachedRaw, input);
    return { input, output, cached, total };
  } catch {
    return undefined;
  }
}

const MAX_TAIL_USAGE_CANDIDATES = 64;

function parseUsageObjectAt(
  text: string,
  start: number,
): { parsed: ParsedUsage; span: number } | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let end = start; end < text.length; end++) {
    const ch = text.charAt(end);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const parsed = parseUsage(`{"usage":${text.slice(start, end + 1)}}`);
        return parsed ? { parsed, span: end - start } : undefined;
      }
    }
  }
  return undefined;
}

function findTopLevelUsageObject(text: string): number | undefined {
  let depth = 0;
  let inString = false;
  let stringEnd = -1;
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text.charAt(i);
    if (ch === '"') {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && text.charAt(j) === '\\'; j--) {
        backslashes++;
      }
      if (backslashes % 2 === 1) continue;
      if (!inString) {
        inString = true;
        stringEnd = i;
      } else {
        inString = false;
        if (
          depth === 1 &&
          stringEnd - i === 6 &&
          text.startsWith('usage', i + 1)
        ) {
          let pos = stringEnd + 1;
          while (pos < text.length && /\s/.test(text.charAt(pos))) pos++;
          if (text.charAt(pos) === ':') {
            pos++;
            while (pos < text.length && /\s/.test(text.charAt(pos))) pos++;
            if (text.charAt(pos) === '{') return pos;
          }
        }
      }
    } else if (!inString) {
      if (ch === '}') depth++;
      else if (ch === '{') depth--;
    }
  }
  return undefined;
}

function extractTailUsage(text: string): ParsedUsage | undefined {
  const topLevelStart = findTopLevelUsageObject(text);
  if (topLevelStart !== undefined) {
    const found = parseUsageObjectAt(text, topLevelStart);
    if (found) return found.parsed;
  }
  let best: ParsedUsage | undefined;
  let bestSpan = 0;
  let searchEnd = text.length;
  for (
    let candidate = 0;
    candidate < MAX_TAIL_USAGE_CANDIDATES && searchEnd > 0;
    candidate++
  ) {
    const index = text.lastIndexOf('"usage"', searchEnd - 1);
    if (index < 0) break;
    searchEnd = index;
    let backslashes = 0;
    for (let i = index - 1; i >= 0 && text.charAt(i) === '\\'; i--)
      backslashes++;
    if (backslashes % 2 === 1) continue;
    let pos = index + '"usage"'.length;
    while (pos < text.length && /\s/.test(text.charAt(pos))) pos++;
    if (text.charAt(pos) !== ':') continue;
    pos++;
    while (pos < text.length && /\s/.test(text.charAt(pos))) pos++;
    if (text.charAt(pos) !== '{') continue;
    const found = parseUsageObjectAt(text, pos);
    if (found && found.span > bestSpan) {
      best = found.parsed;
      bestSpan = found.span;
    }
  }
  return best;
}

function mergeUsage(
  previous: ParsedUsage | undefined,
  next: ParsedUsage | undefined,
): ParsedUsage | undefined {
  if (!next) return previous;
  if (!previous) return next;
  return {
    input: next.input ?? previous.input,
    output: next.output ?? previous.output,
    cached: next.cached ?? previous.cached,
    total: next.total ?? previous.total,
  };
}

// Bound inspection per JSON response or OpenAI SSE data line, not per stream.
const MAX_CHARS = 1024 * 1024;

export function createPrBudget(options: {
  maxRequests: number;
  maxTokens: number;
  usageFile: string;
  onBudgetDenied?: (
    code: 'token_budget_exceeded' | 'request_budget_exceeded' | 'usage_unknown',
  ) => void;
}) {
  const usage: GitHubPrUsage = {
    requests: 0,
    unknownRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
  };
  const seen = { input: false, output: false, cached: false };
  const accumulate = (
    field: 'input' | 'output' | 'cached',
    current: number | null,
    value: number | null,
  ) => {
    if (value === null) return seen[field] ? current : null;
    seen[field] = true;
    return add(current ?? 0, value);
  };
  let state: 'idle' | 'busy' | 'failed' = 'idle';
  return (streamInitial: boolean) => {
    if (state !== 'idle') return;
    if (
      !(usage.requests < options.maxRequests) ||
      usage.totalTokens === null ||
      !(usage.totalTokens < options.maxTokens)
    ) {
      options.onBudgetDenied?.(
        usage.totalTokens === null
          ? 'usage_unknown'
          : usage.requests >= options.maxRequests
            ? 'request_budget_exceeded'
            : 'token_budget_exceeded',
      );
      return;
    }
    state = 'busy';
    usage.requests++;
    const started = performance.now();
    let last: ParsedUsage | undefined;
    let stream = streamInitial;
    let decoder = new TextDecoder();
    let pending = '';
    let overflow = false;
    let truncated = false;
    let flushed = false;
    function consume(part: string, end: boolean) {
      if (!stream) {
        if (pending.length + part.length > MAX_CHARS) truncated = true;
        pending = (pending + part).slice(-MAX_CHARS);
        if (!end) return;
        last = parseUsage(pending);
        if (!last && truncated) last = extractTailUsage(pending);
        pending = '';
        return;
      }
      if (pending.length + part.length > MAX_CHARS) overflow = true;
      if (!overflow) pending += part;
      if (!end) return;
      if (!overflow && pending.startsWith('data:')) {
        last = mergeUsage(last, parseUsage(pending.slice(5)));
      }
      pending = '';
      overflow = false;
    }
    function createMeter() {
      return new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          const text = decoder.decode(chunk, { stream: true });
          let start = 0;
          if (stream) {
            for (const match of text.matchAll(/[\r\n]/g)) {
              consume(text.slice(start, match.index), true);
              start = match.index + 1;
            }
          }
          consume(text.slice(start), false);
          callback(null, chunk);
        },
        flush(callback) {
          consume(decoder.decode(), true);
          flushed = true;
          callback();
        },
      });
    }
    let meter = createMeter();
    let settled = false;
    const record = (refused: boolean) => {
      if (settled) return;
      settled = true;
      const truncatedWithoutUsage = !refused && !last && truncated && flushed;
      if (!refused && !truncatedWithoutUsage) {
        if (!last) {
          usage.unknownRequests++;
          usage.inputTokens = null;
          usage.outputTokens = null;
          usage.cachedTokens = null;
          usage.totalTokens = null;
        } else {
          if (last.total === null) usage.unknownRequests++;
          usage.inputTokens = accumulate(
            'input',
            usage.inputTokens,
            last.input,
          );
          usage.outputTokens = accumulate(
            'output',
            usage.outputTokens,
            last.output,
          );
          usage.cachedTokens = accumulate(
            'cached',
            usage.cachedTokens,
            last.cached,
          );
          usage.totalTokens = add(usage.totalTokens, last.total);
        }
      }
      const request =
        refused || truncatedWithoutUsage
          ? {
              inputTokens: null,
              outputTokens: null,
              cachedTokens: null,
              totalTokens: null,
            }
          : {
              inputTokens: last?.input ?? null,
              outputTokens: last?.output ?? null,
              cachedTokens: last?.cached ?? null,
              totalTokens: last?.total ?? null,
            };
      try {
        appendFileSync(
          options.usageFile,
          JSON.stringify({
            request,
            usage,
            maxRequests: options.maxRequests,
            maxTokens: options.maxTokens,
            elapsedMs: Math.round(performance.now() - started),
          }) + '\n',
          {
            mode: 0o600,
            flag: usage.requests === 1 ? 'wx' : 'a',
          },
        );
      } catch (error) {
        state = 'failed';
        process.emitWarning(
          `pr-flash usage write failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        options.onBudgetDenied?.('usage_unknown');
        throw new Error('usage_unknown', { cause: error });
      }
      state = 'idle';
    };
    return {
      get meter() {
        return meter;
      },
      setStream(next: boolean) {
        if (next === stream) return;
        stream = next;
        decoder = new TextDecoder();
        pending = '';
        overflow = false;
        truncated = false;
        flushed = false;
        last = undefined;
        meter = createMeter();
      },
      finish() {
        record(false);
      },
      refuse() {
        record(true);
      },
    };
  };
}
