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

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function add(a: number | null, b: number | null) {
  return a === null || b === null ? null : count(a + b);
}

function parseUsage(text: string) {
  try {
    const usage = JSON.parse(text)?.usage;
    if (!usage || typeof usage !== 'object') return;
    const input = count(usage.prompt_tokens);
    const output = count(usage.completion_tokens);
    const total = count(usage.total_tokens) ?? add(input, output);
    if (input === null && output === null && total === null) return;
    return {
      input,
      output,
      cached:
        count(usage.prompt_tokens_details?.cached_tokens) ??
        count(usage.cached_tokens),
      total,
    };
  } catch {
    return undefined;
  }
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
  const started = performance.now();
  let state: 'idle' | 'busy' | 'failed' = 'idle';
  return (stream: boolean) => {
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
    let last: ReturnType<typeof parseUsage>;
    const decoder = new TextDecoder();
    let pending = '';
    let overflow = false;
    function consume(part: string, end: boolean) {
      if (pending.length + part.length > MAX_CHARS) overflow = true;
      if (!overflow) pending += part;
      if (!end) return;
      if (overflow) {
        if (!stream) last = undefined;
      } else if (!stream) last = parseUsage(pending);
      else if (pending.startsWith('data:')) {
        last = parseUsage(pending.slice(5)) ?? last;
      }
      pending = '';
      overflow = false;
    }
    const meter = new Transform({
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
        callback();
      },
    });
    let settled = false;
    const record = (refused: boolean) => {
      if (settled) return;
      settled = true;
      if (!refused) {
        if (!meter.writableFinished) last = undefined;
        if (last?.total == null) usage.unknownRequests++;
        usage.inputTokens = add(usage.inputTokens, last?.input ?? null);
        usage.outputTokens = add(usage.outputTokens, last?.output ?? null);
        usage.cachedTokens = add(usage.cachedTokens, last?.cached ?? null);
        usage.totalTokens = add(usage.totalTokens, last?.total ?? null);
      }
      const request = refused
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
      meter,
      finish() {
        record(false);
      },
      refuse() {
        record(true);
      },
    };
  };
}
