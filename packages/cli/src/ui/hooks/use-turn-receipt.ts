/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { computeGenerationRates } from '../utils/computeStats.js';
import { formatDuration } from '../utils/formatters.js';

export interface TurnReceiptInput {
  durationMs: number;
  toolCalls: number;
  tokensPerSecond?: number;
}

const MIN_RECEIPT_DURATION_MS = 400;

/**
 * Formats a compact, quiet completion receipt shown beneath an assistant reply
 * in the chat transcript (`5.1s · 2 tools · 37.9 tok/s`). Returns `null` for
 * instantaneous local commands so slash commands never clutter the transcript.
 */
export function formatTurnReceipt({
  durationMs,
  toolCalls,
  tokensPerSecond,
}: TurnReceiptInput): string | null {
  const hasTps =
    typeof tokensPerSecond === 'number' &&
    Number.isFinite(tokensPerSecond) &&
    tokensPerSecond > 0;
  if (durationMs < MIN_RECEIPT_DURATION_MS && toolCalls <= 0 && !hasTps) {
    return null;
  }

  const parts: string[] = [];
  if (durationMs >= 100) {
    parts.push(formatDuration(durationMs));
  }
  if (toolCalls > 0) {
    parts.push(toolCalls === 1 ? '1 tool' : `${toolCalls} tools`);
  }
  if (hasTps) {
    parts.push(`${tokensPerSecond.toFixed(1)} tok/s`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Watches a real agent turn's active → idle transition and invokes `onReceipt`
 * once the reply settles (only when actual model generation or tool execution
 * occurred, never for local slash commands or empty cancelled turns).
 */
export function useTurnReceipt(
  isTurnActive: boolean,
  config: Config | null | undefined,
  onReceipt: (receipt: string) => void,
): void {
  const onReceiptRef = useRef(onReceipt);
  onReceiptRef.current = onReceipt;
  const turnStartRef = useRef<{
    startedAt: number;
    toolCalls: number;
    timedRequests: number;
  } | null>(null);

  useEffect(() => {
    const readMetrics = () => {
      const sessionId = config?.getSessionId?.();
      return sessionId
        ? uiTelemetryService.getMetricsForSession(sessionId)
        : uiTelemetryService.getMetrics();
    };

    if (isTurnActive) {
      if (!turnStartRef.current) {
        const metrics = readMetrics();
        turnStartRef.current = {
          startedAt: Date.now(),
          toolCalls: metrics.tools.totalCalls,
          timedRequests: metrics.generation?.timedRequests ?? 0,
        };
      }
      return;
    }

    const start = turnStartRef.current;
    if (!start) return;
    turnStartRef.current = null;

    const metrics = readMetrics();
    const durationMs = Math.max(0, Date.now() - start.startedAt);
    const toolCalls = Math.max(0, metrics.tools.totalCalls - start.toolCalls);
    const timedRequests = metrics.generation?.timedRequests ?? 0;
    const hasNewGeneration = timedRequests > start.timedRequests;
    if (!hasNewGeneration && toolCalls <= 0) {
      return;
    }

    const { lastTps } = computeGenerationRates(metrics.generation);
    const receipt = formatTurnReceipt({
      durationMs,
      toolCalls,
      tokensPerSecond: hasNewGeneration ? lastTps : undefined,
    });
    if (receipt) {
      onReceiptRef.current(receipt);
    }
  }, [isTurnActive, config]);
}
