/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-tool-call side channel for presenter-owned ask settlement facts.
 *
 * The decision says an ask ran and how it landed, but not who answered it,
 * how long the prompt sat, or how much was idle. The presenter records those
 * here, keyed by tool call id; the execution gate and telemetry consume them,
 * and consumption clears the entry.
 *
 * Session-scoped: a process-shared map could attribute one session's facts to
 * another's same tool call id. Every field is optional.
 */

/** Presenter-side ask facts the decision cannot carry. Column names mirror the event. */
export interface AskMetrics {
  handlerKind?: string;
  promptChannel?: string;
  winnerParty?: string;
  decisionOption?: string;
  /** `'serial'` or `'race'`; only meaningful when the winner is the hook party. */
  hookPhase?: string;
  outcome?: string;
  waitLatencyMs?: number;
  /** Of `waitLatencyMs`, how much elapsed before the first human interaction. */
  idleLatencyMs?: number;
  /** Whether the permission response carried non-empty user input. */
  hasFeedback?: boolean;
  updateCount?: number;
}

/** One session's ask facts, keyed by tool call id. */
export interface AskMetricsStore {
  /** Record, or merge into what is already recorded for that tool call. */
  record(toolCallId: string, metrics: AskMetrics): void;
  /** Read and clear. Undefined when nothing was recorded. */
  consume(toolCallId: string): AskMetrics | undefined;
  /** Read without clearing — for observers that run before the consumer. */
  peek(toolCallId: string): AskMetrics | undefined;
  /** Drop everything recorded. */
  clear(): void;
}

const MAX_TRACKED = 2000;

export function createAskMetricsStore(): AskMetricsStore {
  const byToolCall = new Map<string, AskMetrics>();
  return {
    record(toolCallId: string, metrics: AskMetrics): void {
      if (!toolCallId) return;
      const existing = byToolCall.get(toolCallId);
      byToolCall.set(toolCallId, existing ? { ...existing, ...metrics } : metrics);
      // Bound the map: a long session must not grow it without limit.
      if (byToolCall.size > MAX_TRACKED) {
        const oldest = byToolCall.keys().next().value;
        if (oldest !== undefined && oldest !== toolCallId) {
          byToolCall.delete(oldest);
        }
      }
    },
    consume(toolCallId: string): AskMetrics | undefined {
      const metrics = byToolCall.get(toolCallId);
      if (metrics) byToolCall.delete(toolCallId);
      return metrics;
    },
    peek(toolCallId: string): AskMetrics | undefined {
      return byToolCall.get(toolCallId);
    },
    clear(): void {
      byToolCall.clear();
    },
  };
}
