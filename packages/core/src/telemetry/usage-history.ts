/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { isChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { subagentIdentityContext } from '../utils/subagentNameContext.js';
import { getGenAiUsageProvenance } from './gen-ai-usage.js';

interface Span {
  id: string;
  kind: 'model' | 'tool' | 'agent' | 'wait';
  startMs: number;
  endMs: number;
  agentId?: string;
  label?: string;
  turnId?: string;
}

interface Minute {
  startMs: number;
  requests: number;
  errors: number;
  durationMs: number;
  cacheInput: number;
  cached: number;
  contextTokens?: number;
  contextAt?: number;
  retry: number;
  compression: number;
  modelChange: number;
}

interface Turn {
  turnId: string;
  daemonPromptId?: string;
  startMs: number;
  requests: number;
  errors: number;
  tools: number;
  slowestMs: number;
}

const histories = new WeakMap<object, UsageHistory>();

// Pin the current history, not the parent Config: /clear reuses that object.
export function inheritUsageHistory(base: object, derived: object) {
  const history = histories.get(base);
  if (history) histories.set(derived, history);
}

export function usageHistory(
  config: { getSessionId(): string },
  sessionId?: string,
) {
  if (isChatRecordingSuppressed()) return undefined;
  const history = histories.get(config);
  return history && history.sessionId === (sessionId ?? config.getSessionId())
    ? history
    : undefined;
}

export type UsageHistoryMinute = Omit<Minute, 'contextAt'>;
export type UsageHistoryTurn = Omit<Turn, 'tools'> & { tools?: number };
export interface UsageHistorySnapshot {
  minutes: UsageHistoryMinute[];
  turns: UsageHistoryTurn[];
  truncated: boolean;
}

export class UsageHistory {
  private minutes = new Map<number, Minute>();
  private turns = new Map<string, Turn>();
  private spans: Span[] = [];
  private sequence = 0;
  private truncated = false;

  constructor(
    config: object | undefined,
    readonly sessionId: string,
  ) {
    if (config) {
      histories.set(config, this);
    }
  }

  markTruncated() {
    this.truncated = true;
  }

  beginTurn(turnId: string, daemonPromptId?: string, startMs = Date.now()) {
    this.turns.set(turnId, {
      turnId,
      daemonPromptId,
      startMs,
      requests: 0,
      errors: 0,
      tools: 0,
      slowestMs: 0,
    });
    if (this.turns.size > 50) {
      this.turns.delete(this.turns.keys().next().value!);
      this.truncated = true;
    }
  }

  private minute(at: number) {
    const startMs = Math.floor(at / 60000) * 60000;
    const existing = this.minutes.get(startMs);
    if (existing) return existing;
    const minute: Minute = {
      startMs,
      requests: 0,
      errors: 0,
      durationMs: 0,
      cacheInput: 0,
      cached: 0,
      retry: 0,
      compression: 0,
      modelChange: 0,
    };
    this.minutes.set(startMs, minute);
    if (this.minutes.size > 120) {
      this.minutes.delete(Math.min(...this.minutes.keys()));
      this.truncated = true;
    }
    return minute;
  }

  mark(kind: 'retry' | 'compression' | 'modelChange', at = Date.now()) {
    this.minute(at)[kind]++;
  }

  beginWait(agentId?: string): () => void {
    const startMs = Date.now();
    const id = agentId ?? subagentIdentityContext.getStore()?.id;
    return () => {
      this.span('wait', startMs, Date.now(), undefined, id);
    };
  }

  span(
    kind: Span['kind'],
    startMs: number,
    endMs: number,
    promptId?: string,
    agentId = subagentIdentityContext.getStore()?.id,
    label?: string,
  ) {
    if (
      !Number.isFinite(startMs) ||
      startMs <= 0 ||
      !Number.isFinite(endMs) ||
      endMs < startMs
    )
      return undefined;
    const turn = promptId ? this.turns.get(promptId) : undefined;
    if (turn && kind === 'tool') turn.tools++;
    const normalizedLabel = label?.trim() || undefined;
    this.spans.push({
      id: String(++this.sequence),
      kind,
      startMs,
      endMs,
      turnId: turn?.turnId,
      agentId,
      ...(normalizedLabel ? { label: normalizedLabel } : {}),
    });
    if (this.spans.length > 200) this.spans.shift();
    return turn;
  }

  request(
    startMs: number,
    durationMs: number,
    promptId: string,
    failed: boolean,
    usage?: GenerateContentResponseUsageMetadata,
    agentId?: string,
    label?: string,
  ) {
    const endMs = startMs + durationMs;
    if (!Number.isFinite(endMs) || durationMs < 0 || startMs <= 0) return;
    const turn = this.span('model', startMs, endMs, promptId, agentId, label);
    if (turn) {
      turn.requests++;
      if (failed) turn.errors++;
      turn.slowestMs = Math.max(turn.slowestMs, durationMs);
    }
    const minute = this.minute(endMs);
    minute.requests++;
    if (failed) minute.errors++;
    minute.durationMs += durationMs;
    const input = usage?.promptTokenCount;
    if (input === undefined || !Number.isSafeInteger(input) || input <= 0)
      return;
    if (endMs >= (minute.contextAt ?? 0)) {
      minute.contextTokens = input;
      minute.contextAt = endMs;
    }
    const cached = usage?.cachedContentTokenCount;
    if (
      cached !== undefined &&
      Number.isSafeInteger(cached) &&
      cached >= 0 &&
      cached <= input &&
      getGenAiUsageProvenance(usage)?.cachedInputTokensReported !== false
    ) {
      minute.cacheInput += input;
      minute.cached += cached;
    }
  }

  snapshot() {
    return {
      usageHistory: {
        minutes: Array.from(
          this.minutes.values(),
          ({ contextAt: _contextAt, ...m }) => m,
        ).sort((a, b) => a.startMs - b.startMs),
        turns: Array.from(this.turns.values(), (t) => ({ ...t })),
        truncated: this.truncated,
      },
      executionSpans: this.spans.map((s) => ({ ...s })),
      executionSpansTruncated: this.sequence > this.spans.length,
    };
  }
}
