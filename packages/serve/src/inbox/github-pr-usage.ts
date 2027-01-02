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

interface JsonScanState {
  depth: number;
  inString: boolean;
  escaped: boolean;
}

function advanceJsonState(state: JsonScanState, ch: string) {
  if (state.inString) {
    if (state.escaped) state.escaped = false;
    else if (ch === '\\') state.escaped = true;
    else if (ch === '"') state.inString = false;
  } else if (ch === '"') {
    state.inString = true;
  } else if (ch === '{') {
    state.depth++;
  } else if (ch === '}') {
    state.depth--;
  }
}

function parseUsageObjectAt(
  text: string,
  start: number,
): ParsedUsage | undefined {
  const state: JsonScanState = { depth: 0, inString: false, escaped: false };
  for (let end = start; end < text.length; end++) {
    const ch = text.charAt(end);
    advanceJsonState(state, ch);
    if (!state.inString && ch === '}' && state.depth === 0) {
      return parseUsage(`{"usage":${text.slice(start, end + 1)}}`);
    }
  }
  return undefined;
}

function findTopLevelUsageObjects(
  text: string,
  initialDepth: number,
  initialInString: boolean,
): number[] {
  // Backward quote parity must match the forward scanner: a quote is escaped
  // iff it is preceded by an odd-length run of backslashes.
  const starts: number[] = [];
  let depth = initialDepth;
  let inString = initialInString;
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
            if (text.charAt(pos) === '{') starts.push(pos);
          }
        }
      }
    } else if (!inString) {
      if (ch === '}') depth++;
      else if (ch === '{') depth--;
    }
  }
  return starts;
}

function extractTailUsage(
  text: string,
  finalDepth: number,
  finalInString: boolean,
): ParsedUsage | undefined {
  for (const start of findTopLevelUsageObjects(
    text,
    finalDepth,
    finalInString,
  )) {
    const parsed = parseUsageObjectAt(text, start);
    if (parsed && parsed.total !== null) return parsed;
  }
  return undefined;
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
const TAIL_BLOCK_CHARS = 64 * 1024;
const TAIL_BLOCK_PARTS = 1024;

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
    const jsonState: JsonScanState = {
      depth: 0,
      inString: false,
      escaped: false,
    };
    let tailBlocks: string[] = [];
    let tailBlockChars = 0;
    let tailParts: string[] = [];
    let tailPartsChars = 0;
    let tailChars = 0;
    function trackJson(text: string) {
      for (let i = 0; i < text.length; i++) {
        advanceJsonState(jsonState, text.charAt(i));
      }
    }
    function trimTail() {
      while (tailBlocks.length > 0) {
        const oldest = tailBlocks[0]!;
        if (tailBlockChars - oldest.length < MAX_CHARS) break;
        tailBlockChars -= oldest.length;
        tailBlocks.shift();
      }
      if (tailBlockChars > MAX_CHARS) {
        const excess = tailBlockChars - MAX_CHARS;
        const oldest = tailBlocks[0];
        if (oldest !== undefined) {
          tailBlocks[0] = oldest.slice(excess);
          tailBlockChars -= excess;
        }
      }
    }
    function flushTailParts() {
      if (!tailParts.length) return;
      tailBlocks.push(tailParts.join(''));
      tailBlockChars += tailPartsChars;
      tailParts = [];
      tailPartsChars = 0;
      trimTail();
    }
    function appendTail(part: string) {
      if (!part) return;
      if (tailChars + part.length > MAX_CHARS) truncated = true;
      tailChars = Math.min(MAX_CHARS, tailChars + part.length);
      if (part.length >= TAIL_BLOCK_CHARS) {
        flushTailParts();
        tailBlocks.push(part);
        tailBlockChars += part.length;
        trimTail();
        return;
      }
      tailParts.push(part);
      tailPartsChars += part.length;
      if (
        tailPartsChars >= TAIL_BLOCK_CHARS ||
        tailParts.length >= TAIL_BLOCK_PARTS
      ) {
        flushTailParts();
      }
    }
    function takeTail() {
      flushTailParts();
      const tail = tailBlocks.join('');
      tailBlocks = [];
      tailBlockChars = 0;
      tailChars = 0;
      return tail;
    }
    function consume(part: string, end: boolean) {
      if (!stream) {
        trackJson(part);
        appendTail(part);
        if (!end) return;
        const tail = takeTail();
        last = parseUsage(tail);
        if (!last && truncated) {
          last = extractTailUsage(tail, jsonState.depth, jsonState.inString);
        }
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
        jsonState.depth = 0;
        jsonState.inString = false;
        jsonState.escaped = false;
        tailBlocks = [];
        tailBlockChars = 0;
        tailParts = [];
        tailPartsChars = 0;
        tailChars = 0;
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
