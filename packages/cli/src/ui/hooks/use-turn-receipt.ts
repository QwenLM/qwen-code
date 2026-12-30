/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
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
 * Formats a compact, whisper-quiet telemetry receipt embedded into the
 * composer's top hairline bezel once a turn settles. Returns `null` for
 * instantaneous local commands so slash commands never clutter the bezel.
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
 * Tracks a real agent turn's `Responding → Idle` transition and produces a
 * crisp bezel telemetry readout (`4.2s · 2 tools · 21.9 tok/s`) with zero
 * extra timers and zero extra rows.
 */
export function useTurnReceipt(
  isResponding: boolean,
  config?: Config | null,
): string | null {
  const [receipt, setReceipt] = useState<string | null>(null);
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

    if (isResponding) {
      if (!turnStartRef.current) {
        const metrics = readMetrics();
        turnStartRef.current = {
          startedAt: Date.now(),
          toolCalls: metrics.tools.totalCalls,
          timedRequests: metrics.generation?.timedRequests ?? 0,
        };
        setReceipt(null);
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
    const { lastTps } = computeGenerationRates(metrics.generation);
    const tokensPerSecond =
      timedRequests > start.timedRequests ? lastTps : undefined;

    setReceipt(
      formatTurnReceipt({
        durationMs,
        toolCalls,
        tokensPerSecond,
      }),
    );
  }, [isResponding, config]);

  return receipt;
}
