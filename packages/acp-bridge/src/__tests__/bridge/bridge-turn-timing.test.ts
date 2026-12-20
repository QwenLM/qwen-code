/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  TURN_TIMING_META_KEY,
  TURN_TIMING_REQUEST_META_KEY,
  type TurnTimingMetaSummary,
} from '@qwen-code/qwen-code-core/telemetry/turn-timing.js';
import type { BridgeTelemetry } from '../../bridgeOptions.js';
import type { BridgeEvent } from '../../eventBus.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

function makeTelemetry(
  turnTiming?: (summary: TurnTimingMetaSummary) => void,
): BridgeTelemetry {
  return {
    captureContext: () => undefined,
    runWithContext: (_ctx, fn) => fn(),
    withSpan: (_op, _attrs, fn) => fn(),
    event: vi.fn(),
    injectPromptContext: <T extends object>(request: T) => request,
    metrics: {
      sessionLifecycle: vi.fn(),
      channelLifecycle: vi.fn(),
      promptQueueWait: vi.fn(),
      promptDuration: vi.fn(),
      cancelled: vi.fn(),
      ...(turnTiming ? { turnTiming } : {}),
    },
  };
}

describe('bridge turn timing cross-process handoff', () => {
  it('requests turn timing when wired, forwards valid summaries, and keeps SSE turn_complete unchanged', async () => {
    const validSummary: TurnTimingMetaSummary = {
      status: 'complete',
      outcome: 'ok',
      durationMs: 420,
      durations: {
        samplingMs: 180,
        retryBackoffMs: 40,
        compactionMs: 0,
        autoReviewMs: 20,
        userWaitMs: 60,
        toolsMs: 100,
        overheadMs: 20,
        unknownMs: 0,
      },
      milestones: {
        ttftMs: 75,
        firstVisibleTextMs: 110,
        firstToolStartMs: 230,
      },
    };
    const turnTimingSpy = vi.fn();
    const handle = makeChannel({
      promptImpl: async () => ({
        stopReason: 'end_turn',
        _meta: {
          [TURN_TIMING_META_KEY]: validSummary,
        },
      }),
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      telemetry: makeTelemetry(turnTimingSpy),
    });

    try {
      const { sessionId, clientId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const events: BridgeEvent[] = [];
      const sub = (async () => {
        for await (const event of bridge.subscribeEvents(sessionId)) {
          events.push(event);
        }
      })();
      sub.catch(() => {});

      await bridge.sendPrompt(
        sessionId,
        { sessionId, prompt: [{ type: 'text', text: 'analyze latency' }] },
        undefined,
        { clientId },
      );

      await vi.waitFor(() =>
        expect(events.some((e) => e.type === 'turn_complete')).toBe(true),
      );

      expect(
        handle.agent.promptCalls[0]?._meta?.[TURN_TIMING_REQUEST_META_KEY],
      ).toBe(true);
      expect(turnTimingSpy).toHaveBeenCalledTimes(1);
      expect(turnTimingSpy).toHaveBeenCalledWith(validSummary);

      const turnComplete = events.find((e) => e.type === 'turn_complete');
      expect(turnComplete).toBeDefined();
      const data = turnComplete?.data as Record<string, unknown>;
      expect(data).not.toHaveProperty(TURN_TIMING_META_KEY);
      expect(data).not.toHaveProperty('turnTiming');
      const serializedFrame = JSON.stringify(turnComplete);
      expect(serializedFrame).not.toContain(TURN_TIMING_META_KEY);
      expect(serializedFrame).not.toContain('turnTiming');
    } finally {
      await bridge.shutdown();
    }
  });

  it('drops malformed _meta turn timing payloads without failing settlement and strips untrusted request flags', async () => {
    const turnTimingSpy = vi.fn();
    const handleWithMetric = makeChannel({
      promptImpl: async () => ({
        stopReason: 'end_turn',
        _meta: {
          [TURN_TIMING_META_KEY]: {
            status: 'complete',
            outcome: 'ok',
            durationMs: -50,
            durations: {},
          },
        },
      }),
    });
    const bridgeWithMetric = makeBridge({
      channelFactory: async () => handleWithMetric.channel,
      telemetry: makeTelemetry(turnTimingSpy),
    });

    try {
      const { sessionId, clientId } = await bridgeWithMetric.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const res = await bridgeWithMetric.sendPrompt(
        sessionId,
        { sessionId, prompt: [{ type: 'text', text: 'malformed' }] },
        undefined,
        { clientId },
      );
      expect(res.stopReason).toBe('end_turn');
      expect(turnTimingSpy).not.toHaveBeenCalled();
    } finally {
      await bridgeWithMetric.shutdown();
    }

    const handleWithoutMetric = makeChannel();
    const bridgeWithoutMetric = makeBridge({
      channelFactory: async () => handleWithoutMetric.channel,
      telemetry: makeTelemetry(undefined),
    });
    try {
      const { sessionId, clientId } = await bridgeWithoutMetric.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      await bridgeWithoutMetric.sendPrompt(
        sessionId,
        {
          sessionId,
          prompt: [{ type: 'text', text: 'spoofed' }],
          _meta: { [TURN_TIMING_REQUEST_META_KEY]: true },
        },
        undefined,
        { clientId },
      );
      expect(
        handleWithoutMetric.agent.promptCalls[0]?._meta,
      ).not.toHaveProperty(TURN_TIMING_REQUEST_META_KEY);
    } finally {
      await bridgeWithoutMetric.shutdown();
    }
  });
});
