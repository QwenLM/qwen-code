import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useStreamingState,
  useTranscriptBlocks,
} from '@qwen-code/web-shell/daemon-react-sdk';

export interface LoadingMetrics {
  estimatedOutputTokens: number;
  actualOutputTokens: number;
  receivingElapsedMs: number;
  isReceivingContent: boolean;
}

interface BlocksScan {
  turnAnchorId: string | null;
  weightedChars: number;
  agentTokens: number;
  isReceiving: boolean;
}

/**
 * Converts text into ASCII-equivalent characters (4 units ≈ 1 token):
 * ASCII counts 1 unit (0.25 tok/char), non-ASCII/CJK counts 6 units
 * (1.5 tok/char), matching core's `estimateContextTextTokens` ratios.
 */
export function estimateStreamingWeightedChars(text: string): number {
  if (!text) return 0;
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    units += text.charCodeAt(i) < 128 ? 1 : 6;
  }
  return units;
}

/**
 * Streaming loading metrics derived from transcript blocks.
 *
 * Counts main-agent assistant text, thought/reasoning chunks, tool-call
 * arguments, and subagent reported tokens. Smooths the displayed token counter
 * with proportional catch-up (no 125 t/s ceiling), and tracks active receiving
 * duration separately from whole-turn elapsed time so tool execution and
 * approval waits do not deflate live `t/s`.
 */
export function useStreamingLoadingMetrics(isActive?: boolean): LoadingMetrics {
  const streamingState = useStreamingState();
  const blocks = useTranscriptBlocks();
  const active = isActive ?? streamingState !== 'idle';

  const displayRef = useRef(0);
  const prevCharsRef = useRef(0);
  const prevTurnAnchorRef = useRef<string | null>(null);
  const streamingStateRef = useRef(streamingState);
  streamingStateRef.current = streamingState;
  const accumulatedReceivingMsRef = useRef(0);
  const receivingSegmentStartRef = useRef<number | null>(null);

  const [metrics, setMetrics] = useState<LoadingMetrics>({
    estimatedOutputTokens: 0,
    actualOutputTokens: 0,
    receivingElapsedMs: 0,
    isReceivingContent: false,
  });

  // Derive metrics from transcript blocks via useMemo (avoids O(n) work in render body).
  const scan = useMemo((): BlocksScan => {
    let weightedChars = 0;
    let agentTokens = 0;
    let isReceiving = false;
    const countedToolIds = new Set<string>();

    let lastUserIndex = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i]!.kind === 'user') {
        lastUserIndex = i;
        break;
      }
    }
    const turnAnchorId = lastUserIndex >= 0 ? blocks[lastUserIndex]!.id : null;

    for (let i = lastUserIndex + 1; i < blocks.length; i++) {
      const block = blocks[i]!;

      // Main agent assistant and thought text (not subagent).
      if (
        (block.kind === 'assistant' || block.kind === 'thought') &&
        !block.parentToolCallId
      ) {
        weightedChars += estimateStreamingWeightedChars(block.text);
        if (block.streaming) {
          isReceiving = true;
        }
      }

      // Tool args (like CLI's ToolCallRequest → JSON.stringify(args).length).
      // Also extract subagent tokenCount (like CLI's Composer agentTokens).
      if (block.kind === 'tool' && !block.parentToolCallId) {
        if (block.rawInput !== undefined) {
          try {
            weightedChars += estimateStreamingWeightedChars(
              JSON.stringify(block.rawInput),
            );
          } catch {
            // Best-effort
          }
        }
        const taskTokens = getTaskExecutionTokenCount(block.rawOutput);
        if (taskTokens !== undefined && !countedToolIds.has(block.toolCallId)) {
          agentTokens += taskTokens;
          countedToolIds.add(block.toolCallId);
        }
      }
    }

    return { turnAnchorId, weightedChars, agentTokens, isReceiving };
  }, [blocks]);

  // Sync refs from memoized scan results.
  const scanRef = useRef(scan);
  scanRef.current = scan;

  // Reset per-turn receiving clock when a new user turn begins back-to-back
  // without `active` dipping to false (e.g. queued follow-up prompts).
  if (scan.turnAnchorId !== prevTurnAnchorRef.current) {
    prevTurnAnchorRef.current = scan.turnAnchorId;
    displayRef.current = scan.weightedChars;
    accumulatedReceivingMsRef.current = 0;
    receivingSegmentStartRef.current = null;
  } else if (scan.weightedChars < prevCharsRef.current) {
    displayRef.current = scan.weightedChars;
  }
  prevCharsRef.current = scan.weightedChars;

  const syncReceivingClock = (isReceiving: boolean): number => {
    const now = Date.now();
    const activelyReceiving =
      streamingStateRef.current === 'responding' && isReceiving;
    if (activelyReceiving) {
      if (receivingSegmentStartRef.current === null) {
        receivingSegmentStartRef.current = now;
      }
    } else if (receivingSegmentStartRef.current !== null) {
      accumulatedReceivingMsRef.current += Math.max(
        0,
        now - receivingSegmentStartRef.current,
      );
      receivingSegmentStartRef.current = null;
    }
    return (
      accumulatedReceivingMsRef.current +
      (receivingSegmentStartRef.current !== null
        ? Math.max(0, now - receivingSegmentStartRef.current)
        : 0)
    );
  };

  // Anchor/pause the receiving clock immediately on state transitions so
  // segment boundaries do not drift by up to one 100ms poll tick.
  useEffect(() => {
    if (!active) return;
    syncReceivingClock(scan.isReceiving);
  }, [active, streamingState, scan.isReceiving, scan.turnAnchorId]);

  // Animation & active-receiving clock loop: 100ms interval.
  useEffect(() => {
    if (!active) {
      displayRef.current = 0;
      accumulatedReceivingMsRef.current = 0;
      receivingSegmentStartRef.current = null;
      setMetrics({
        estimatedOutputTokens: 0,
        actualOutputTokens: 0,
        receivingElapsedMs: 0,
        isReceivingContent: false,
      });
      return;
    }

    const id = setInterval(() => {
      const {
        weightedChars: realValue,
        agentTokens,
        isReceiving,
      } = scanRef.current;
      const receivingElapsedMs = syncReceivingClock(isReceiving);
      const actualOutputTokens = agentTokens + Math.round(realValue / 4);

      // Snap down on reset.
      if (realValue < displayRef.current) {
        displayRef.current = realValue;
        setMetrics({
          estimatedOutputTokens: actualOutputTokens,
          actualOutputTokens,
          receivingElapsedMs,
          isReceivingContent: isReceiving,
        });
        return;
      }

      const gap = realValue - displayRef.current;
      if (gap <= 0) {
        setMetrics((prev) => {
          const estimatedOutputTokens =
            agentTokens + Math.round(displayRef.current / 4);
          if (
            prev.estimatedOutputTokens === estimatedOutputTokens &&
            prev.actualOutputTokens === actualOutputTokens &&
            prev.receivingElapsedMs === receivingElapsedMs &&
            prev.isReceivingContent === isReceiving
          ) {
            return prev;
          }
          return {
            estimatedOutputTokens,
            actualOutputTokens,
            receivingElapsedMs,
            isReceivingContent: isReceiving,
          };
        });
        return;
      }

      // Smooth interpolation: small gaps crawl, large gaps catch up proportionally
      // so fast models (>125 t/s) are never bottlenecked by a fixed step cap.
      let increment: number;
      if (gap < 70) {
        increment = 3;
      } else if (gap <= 200) {
        increment = Math.max(3, Math.round(gap * 0.2));
      } else {
        increment = Math.max(50, Math.round(gap * 0.35));
      }

      const next = Math.min(displayRef.current + increment, realValue);
      displayRef.current = next;

      setMetrics({
        estimatedOutputTokens: agentTokens + Math.round(next / 4),
        actualOutputTokens,
        receivingElapsedMs,
        isReceivingContent: isReceiving,
      });
    }, 100);

    return () => clearInterval(id);
  }, [active]);

  return metrics;
}

function getTaskExecutionTokenCount(rawOutput: unknown): number | undefined {
  if (
    typeof rawOutput !== 'object' ||
    rawOutput === null ||
    !('type' in rawOutput) ||
    (rawOutput as { type: unknown }).type !== 'task_execution'
  ) {
    return undefined;
  }
  const obj = rawOutput as Record<string, unknown>;
  const tokenCount = obj['tokenCount'];
  if (typeof tokenCount === 'number' && tokenCount > 0) return tokenCount;
  const summary = obj['executionSummary'];
  if (typeof summary === 'object' && summary !== null) {
    const outputTokens = (summary as Record<string, unknown>)['outputTokens'];
    if (typeof outputTokens === 'number' && outputTokens > 0)
      return outputTokens;
  }
  return undefined;
}
