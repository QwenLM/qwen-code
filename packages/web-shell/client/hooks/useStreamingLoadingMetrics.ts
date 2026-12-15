import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useStreamingState,
  useTranscriptBlocks,
} from '@qwen-code/web-shell/daemon-react-sdk';

export interface LoadingMetrics {
  /** Smoothed total output estimate for display (assistant, thought, tool, subagents). */
  estimatedOutputTokens: number;
  /** Unthrottled main-assistant text tokens over the active receiving interval. */
  actualOutputTokens: number;
  /** Active receiving milliseconds over the same assistant-text interval. */
  receivingElapsedMs: number;
  /** True while receiving main-assistant or thought text. */
  isReceivingContent: boolean;
}

interface BlocksScan {
  turnAnchorId: string | null;
  totalWeightedChars: number;
  assistantWeightedChars: number;
  agentTokens: number;
  isReceivingContent: boolean;
  isAssistantStreaming: boolean;
}

interface TextWeightCacheEntry {
  length: number;
  updatedAt: number;
  weightedChars: number;
}

interface ToolWeightCacheEntry {
  updatedAt: number;
  rawInput: unknown;
  rawInputWeightedChars: number;
  rawOutput: unknown;
  taskTokens: number | undefined;
}

interface ScanCache {
  anchorId: string | null;
  texts: Map<string, TextWeightCacheEntry>;
  tools: Map<string, ToolWeightCacheEntry>;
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

interface TextBlockLike {
  kind: string;
  id: string;
  text: string;
  updatedAt: number;
}

interface ToolBlockLike {
  toolCallId: string;
  updatedAt: number;
  rawInput?: unknown;
  rawOutput?: unknown;
}

function cachedTextWeight(
  cache: Map<string, TextWeightCacheEntry>,
  block: TextBlockLike,
): number {
  const key = `${block.kind}:${block.id}`;
  const previous = cache.get(key);
  if (previous) {
    if (previous.length === block.text.length) {
      if (previous.updatedAt === block.updatedAt) {
        return previous.weightedChars;
      }
      const recomputed = estimateStreamingWeightedChars(block.text);
      previous.weightedChars = recomputed;
      previous.updatedAt = block.updatedAt;
      return recomputed;
    }
    if (block.text.length > previous.length) {
      // Transcript deltas append; only weigh the new suffix.
      const delta = estimateStreamingWeightedChars(
        block.text.slice(previous.length),
      );
      previous.length = block.text.length;
      previous.updatedAt = block.updatedAt;
      previous.weightedChars += delta;
      return previous.weightedChars;
    }
  }
  const weightedChars = estimateStreamingWeightedChars(block.text);
  cache.set(key, {
    length: block.text.length,
    updatedAt: block.updatedAt,
    weightedChars,
  });
  return weightedChars;
}

function cachedToolWeight(
  cache: Map<string, ToolWeightCacheEntry>,
  block: ToolBlockLike,
): { rawInputWeightedChars: number; taskTokens: number | undefined } {
  const previous = cache.get(block.toolCallId);
  if (
    previous &&
    previous.updatedAt === block.updatedAt &&
    previous.rawInput === block.rawInput &&
    previous.rawOutput === block.rawOutput
  ) {
    return {
      rawInputWeightedChars: previous.rawInputWeightedChars,
      taskTokens: previous.taskTokens,
    };
  }
  let rawInputWeightedChars = 0;
  if (block.rawInput !== undefined) {
    try {
      rawInputWeightedChars = estimateStreamingWeightedChars(
        JSON.stringify(block.rawInput),
      );
    } catch {
      // Best-effort
    }
  }
  const taskTokens =
    previous && block.rawOutput === previous.rawOutput
      ? previous.taskTokens
      : getTaskExecutionTokenCount(block.rawOutput);
  cache.set(block.toolCallId, {
    updatedAt: block.updatedAt,
    rawInput: block.rawInput,
    rawInputWeightedChars,
    rawOutput: block.rawOutput,
    taskTokens,
  });
  return { rawInputWeightedChars, taskTokens };
}

/**
 * Streaming loading metrics derived from transcript blocks.
 *
 * The token counter estimates assistant text, thought/reasoning chunks,
 * tool-call arguments, and subagent reported tokens. The live rate numerator
 * and `receivingElapsedMs` cover the same population: main-assistant streamed
 * text and the time actually spent receiving it, so thought, tool waits and
 * subagent output cannot inflate the rate. A mid-turn mount seeds the active
 * clock from `startedAt` so it reports a turn average rather than tokens over
 * time-since-mount.
 */
export function useStreamingLoadingMetrics(
  isActive?: boolean,
  startedAt?: number,
): LoadingMetrics {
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
  const wasActiveRef = useRef(false);
  const prevSeededAnchorRef = useRef<string | null | undefined>(undefined);
  const prevSeededStartedAtRef = useRef<number | undefined>(undefined);
  const cacheRef = useRef<ScanCache>({
    anchorId: null,
    texts: new Map(),
    tools: new Map(),
  });

  const [metrics, setMetrics] = useState<LoadingMetrics>({
    estimatedOutputTokens: 0,
    actualOutputTokens: 0,
    receivingElapsedMs: 0,
    isReceivingContent: false,
  });

  const scan = useMemo((): BlocksScan => {
    let totalWeightedChars = 0;
    let assistantWeightedChars = 0;
    let agentTokens = 0;
    let isReceivingContent = false;
    let isAssistantStreaming = false;

    let lastUserIndex = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i]!.kind === 'user') {
        lastUserIndex = i;
        break;
      }
    }
    const turnAnchorId = lastUserIndex >= 0 ? blocks[lastUserIndex]!.id : null;
    if (cacheRef.current.anchorId !== turnAnchorId) {
      cacheRef.current = {
        anchorId: turnAnchorId,
        texts: new Map(),
        tools: new Map(),
      };
    }
    const cache = cacheRef.current;
    const countedToolIds = new Set<string>();

    for (let i = lastUserIndex + 1; i < blocks.length; i++) {
      const block = blocks[i]!;

      if (
        (block.kind === 'assistant' || block.kind === 'thought') &&
        !block.parentToolCallId
      ) {
        const weightedChars = cachedTextWeight(cache.texts, block);
        totalWeightedChars += weightedChars;
        if (block.kind === 'assistant') {
          assistantWeightedChars += weightedChars;
          if (block.streaming) {
            isAssistantStreaming = true;
          }
        }
        if (block.streaming) {
          isReceivingContent = true;
        }
      }

      if (block.kind === 'tool' && !block.parentToolCallId) {
        const { rawInputWeightedChars, taskTokens } = cachedToolWeight(
          cache.tools,
          block,
        );
        totalWeightedChars += rawInputWeightedChars;
        if (taskTokens !== undefined && !countedToolIds.has(block.toolCallId)) {
          agentTokens += taskTokens;
          countedToolIds.add(block.toolCallId);
        }
      }
    }

    return {
      turnAnchorId,
      totalWeightedChars,
      assistantWeightedChars,
      agentTokens,
      isReceivingContent,
      isAssistantStreaming,
    };
  }, [blocks]);

  const scanRef = useRef(scan);
  scanRef.current = scan;

  if (scan.turnAnchorId !== prevTurnAnchorRef.current) {
    prevTurnAnchorRef.current = scan.turnAnchorId;
    displayRef.current = scan.totalWeightedChars;
  } else if (scan.totalWeightedChars < prevCharsRef.current) {
    displayRef.current = scan.totalWeightedChars;
  }
  prevCharsRef.current = scan.totalWeightedChars;

  const syncReceivingClock = (isAssistantStreaming: boolean): number => {
    const now = Date.now();
    const activelyReceiving =
      streamingStateRef.current === 'responding' && isAssistantStreaming;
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

  // Seed or reset the per-turn clock on activation or turn change so a
  // mid-turn mount keeps the turn average instead of inflating the rate.
  // Within one active turn a silent tool gap drops the host's startedAt to
  // undefined and restores it on resume (or a retry swaps its anchor); the
  // accumulated receiving time must survive those changes, except a mount
  // that became active before startedAt was available seeds once when the
  // first defined startedAt arrives.
  useEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      return;
    }
    const hasStartedAt = startedAt !== undefined && Number.isFinite(startedAt);
    const anchorChanged = scan.turnAnchorId !== prevSeededAnchorRef.current;
    const firstStartedAt =
      hasStartedAt && prevSeededStartedAtRef.current === undefined;
    if (!wasActiveRef.current || anchorChanged || firstStartedAt) {
      wasActiveRef.current = true;
      prevSeededAnchorRef.current = scan.turnAnchorId;
      prevSeededStartedAtRef.current = hasStartedAt ? startedAt : undefined;
      accumulatedReceivingMsRef.current =
        scanRef.current.assistantWeightedChars > 0 && hasStartedAt
          ? Math.max(0, Date.now() - startedAt)
          : 0;
      receivingSegmentStartRef.current = null;
    }
  }, [active, startedAt, scan.turnAnchorId]);

  // Anchor/pause the receiving clock immediately on state transitions so
  // segment boundaries do not drift by up to one 100ms poll tick.
  useEffect(() => {
    if (!active) return;
    syncReceivingClock(scan.isAssistantStreaming);
  }, [
    active,
    startedAt,
    streamingState,
    scan.isAssistantStreaming,
    scan.turnAnchorId,
  ]);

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
        totalWeightedChars: realValue,
        assistantWeightedChars,
        agentTokens,
        isReceivingContent,
        isAssistantStreaming,
      } = scanRef.current;
      const receivingElapsedMs = syncReceivingClock(isAssistantStreaming);
      const actualOutputTokens = Math.round(assistantWeightedChars / 4);

      if (realValue < displayRef.current) {
        displayRef.current = realValue;
        setMetrics({
          estimatedOutputTokens: agentTokens + Math.round(realValue / 4),
          actualOutputTokens,
          receivingElapsedMs,
          isReceivingContent,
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
            prev.isReceivingContent === isReceivingContent
          ) {
            return prev;
          }
          return {
            estimatedOutputTokens,
            actualOutputTokens,
            receivingElapsedMs,
            isReceivingContent,
          };
        });
        return;
      }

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
        isReceivingContent,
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
