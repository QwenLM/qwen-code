/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
  type DaemonTranscriptBlock,
  type SessionAgentRunFrame,
  type SessionAgentRunStatus,
} from '@qwen-code/sdk/daemon';
import { useDaemonAvailabilityController } from '../../daemon/availability-context.js';
import type { AgentStreamState } from './agent-events';
import type { SessionAgentsApi } from './session-agents-api';

const STREAM_PROBE_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000];

export function useSessionRunStream(
  api: SessionAgentsApi | undefined,
  sessionId: string | undefined,
  collaboration: boolean,
  enabled = true,
) {
  const availability = useDaemonAvailabilityController();
  const [stream, setStream] = useState<{ api: SessionAgentsApi; id: string }>();
  const activate = useCallback(
    (id: string) => {
      if (api && !collaboration) setStream({ api, id });
    },
    [api, collaboration],
  );
  useEffect(() => {
    if (!api || !sessionId || collaboration || !enabled) return;
    const probeApi = api;
    const probeSession = sessionId;
    let disposed = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    function clearRetry() {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    }
    function scheduleRetry() {
      if (disposed) return;
      const delay = STREAM_PROBE_BACKOFF_MS[attempt];
      if (delay === undefined) return;
      attempt++;
      retryTimer = setTimeout(probe, delay);
    }
    function schedulePoll() {
      if (disposed) return;
      retryTimer = setTimeout(probe, POLL_MS);
    }
    function probe() {
      clearRetry();
      if (disposed) return;
      if (availability && availability.getSnapshot() !== 'available') return;
      void probeApi.listRuns(probeSession).then(({ frames, authoritative }) => {
        if (disposed) return;
        if (frames?.length) {
          attempt = 0;
          activate(probeSession);
          return;
        }
        if (authoritative === false) {
          scheduleRetry();
          return;
        }
        attempt = 0;
        schedulePoll();
      }, scheduleRetry);
    }
    let wasAvailable = availability?.getSnapshot() === 'available';
    const unsubscribe = availability?.subscribe(() => {
      if (disposed) return;
      const available = availability.getSnapshot() === 'available';
      if (available === wasAvailable) return;
      wasAvailable = available;
      if (available) {
        attempt = 0;
        probe();
      } else {
        clearRetry();
      }
    });
    probe();
    return () => {
      disposed = true;
      clearRetry();
      unsubscribe?.();
    };
  }, [api, sessionId, collaboration, enabled, activate, availability]);
  const active =
    collaboration ||
    (enabled && stream?.api === api && stream?.id === sessionId);
  return { streamApi: active ? api : undefined, activate };
}

/** Snapshot polling cadence while the live stream is down. */
const POLL_MS = 5_000;

const TERMINAL: ReadonlySet<SessionAgentRunStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'offline',
  'indeterminate',
]);

export function isTerminalRunStatus(status: SessionAgentRunStatus): boolean {
  return TERMINAL.has(status);
}

/**
 * The runs whose `agent_message` is already in the transcript, as one string
 * (run ids joined by newlines) so a caller can memoize a Set on it: the blocks
 * change on every streamed delta, the answer almost never.
 */
export function settledAgentRunKey(
  blocks: readonly DaemonTranscriptBlock[],
): string {
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.kind !== 'assistant') continue;
    const meta = (block as { meta?: Record<string, unknown> }).meta;
    const value = meta?.[QWEN_AGENT_MESSAGE_META_KEY];
    if (value === undefined) continue;
    const parsed = parseQwenAgentMessageMeta(value);
    if (parsed?.kind === 'agent_message' && parsed.runId) {
      ids.push(parsed.runId);
    }
  }
  return ids.sort().join('\n');
}

interface TrackedFrame {
  frame: SessionAgentRunFrame;
  /** Arrival order, so the list does not reshuffle as frames update. */
  order: number;
  /** Stream arrival or snapshot request that supplied this frame. */
  revision: number;
  /**
   * The run is off the screen for good: its record is in the transcript, or
   * none will be written. Kept, slimmed, so that a stale snapshot cannot put
   * the card back.
   */
  settled?: true;
}

export type RunFrameMap = ReadonlyMap<string, TrackedFrame>;

/**
 * Whether a frame ends the run's card (contract `recorded`): a terminal frame
 * keeps it only while `recorded` is `false` (record pending, or the run is
 * retryable). `true` means the record now renders; absent means none will be
 * written (cancelled while queued, dismissed, retried).
 */
export function isSettledRunFrame(frame: SessionAgentRunFrame): boolean {
  return isTerminalRunStatus(frame.status) && frame.recorded !== false;
}

function settledEntry(tracked: TrackedFrame): TrackedFrame {
  const { frame } = tracked;
  return {
    order: tracked.order,
    revision: tracked.revision,
    settled: true,
    frame: {
      type: 'run',
      sessionId: frame.sessionId,
      runId: frame.runId,
      author: frame.author,
      status: frame.status,
      activityAt: frame.activityAt,
    },
  };
}

function trackRunFrame(
  existing: TrackedFrame | undefined,
  frame: SessionAgentRunFrame,
  order: number,
  revision: number,
): TrackedFrame {
  if (existing) {
    if (existing.settled || existing.revision > revision) return existing;
    const wasTerminal = isTerminalRunStatus(existing.frame.status);
    if (wasTerminal && !isTerminalRunStatus(frame.status)) return existing;
    if (
      frame.activityAt < existing.frame.activityAt &&
      !isTerminalRunStatus(frame.status)
    ) {
      return existing;
    }
  }
  const tracked = { frame, order: existing?.order ?? order, revision };
  return isSettledRunFrame(frame) ? settledEntry(tracked) : tracked;
}

/**
 * Folds one frame into the map. A frame seen twice (the stream opens with a
 * snapshot that a GET may already have delivered) is harmless; an older frame
 * never overwrites a newer one, a terminal run never comes back to life, and
 * a settled run stays settled (a snapshot polled before the record landed can
 * arrive after the frame that settled it).
 */
export function applyRunFrame(
  current: RunFrameMap,
  frame: SessionAgentRunFrame,
  order: number,
): RunFrameMap {
  const existing = current.get(frame.runId);
  const tracked = trackRunFrame(existing, frame, order, order);
  if (tracked === existing) return current;
  const next = new Map(current);
  next.set(frame.runId, tracked);
  return next;
}

/**
 * Settles runs whose `agent_message` the transcript already shows (it can
 * land before the frame that says so). Returns `current` when nothing
 * changed.
 */
export function pruneRunFrames(
  current: RunFrameMap,
  settledRunIds: ReadonlySet<string>,
): RunFrameMap {
  let next: Map<string, TrackedFrame> | undefined;
  for (const [runId, tracked] of current) {
    if (tracked.settled || !settledRunIds.has(runId)) continue;
    next ??= new Map(current);
    next.set(runId, settledEntry(tracked));
  }
  return next ?? current;
}

function reconcileRunSnapshot(
  current: RunFrameMap,
  frames: readonly SessionAgentRunFrame[],
  sessionId: string,
  requested: number,
  arrived: number,
): RunFrameMap {
  const present = new Set<string>();
  let next: Map<string, TrackedFrame> | undefined;
  for (const frame of frames) {
    if (frame.sessionId && frame.sessionId !== sessionId) continue;
    present.add(frame.runId);
    const existing = (next ?? current).get(frame.runId);
    const tracked = trackRunFrame(existing, frame, arrived, requested);
    if (tracked === existing) continue;
    next ??= new Map(current);
    next.set(frame.runId, tracked);
  }
  // A missed terminal event can leave no record or frame to replay.
  // Only retire entries known before this GET began.
  for (const [id, tracked] of current) {
    if (tracked.settled || tracked.revision > requested || present.has(id)) {
      continue;
    }
    next ??= new Map(current);
    next.set(id, settledEntry(tracked));
  }
  return next ?? current;
}

/**
 * Live agent runs of one chat session: the `runs` snapshot, then the
 * `session-events` stream. The authoritative snapshot includes live runs,
 * finished runs whose records are pending, and retryable runs. A run leaves
 * the screen when a frame settles it, its record appears in the transcript,
 * or a snapshot confirms it left while the stream was disconnected.
 */
export function useSessionAgentRuns({
  api,
  sessionId,
  settledRunIds,
  collaboration,
}: {
  api: SessionAgentsApi | undefined;
  sessionId: string | undefined;
  settledRunIds: ReadonlySet<string>;
  collaboration?: boolean;
}): {
  runs: SessionAgentRunFrame[];
  anyLive: boolean;
  /** Runs a `retryable` run again; rejects when the daemon refuses. */
  retry: (runId: string) => Promise<void>;
} {
  const availability = useDaemonAvailabilityController();
  const [state, setState] = useState<{
    key: string | undefined;
    frames: RunFrameMap;
  }>({ key: undefined, frames: new Map() });
  const key = api && sessionId ? sessionId : undefined;

  useEffect(() => {
    setState({ key, frames: new Map() });
    if (!api || !sessionId) return;
    const snapshotApi = api;
    const snapshotSession = sessionId;
    let disposed = false;
    let revision = 0;
    let appliedSnapshot = 0;
    let streamState: AgentStreamState | undefined;
    let snapshotAttempt = 0;
    let snapshotRetry: ReturnType<typeof setTimeout> | undefined;
    let needsSnapshot = false;
    function clearSnapshotRetry() {
      if (snapshotRetry !== undefined) {
        clearTimeout(snapshotRetry);
        snapshotRetry = undefined;
      }
    }
    function scheduleSnapshotRetry() {
      if (disposed) return;
      if (availability && availability.getSnapshot() !== 'available') return;
      const delay = STREAM_PROBE_BACKOFF_MS[snapshotAttempt];
      if (delay === undefined) return;
      snapshotAttempt++;
      snapshotRetry = setTimeout(loadSnapshot, delay);
    }
    const update = (reduce: (current: RunFrameMap) => RunFrameMap) => {
      if (disposed) return;
      setState((current) => {
        if (current.key !== sessionId) return current;
        const next = reduce(current.frames);
        return next === current.frames ? current : { ...current, frames: next };
      });
    };
    function loadSnapshot() {
      clearSnapshotRetry();
      if (availability && availability.getSnapshot() !== 'available') return;
      const requested = ++revision;
      snapshotApi.listRuns(snapshotSession).then(
        ({ frames, authoritative }) => {
          if (disposed || !frames || requested < appliedSnapshot) return;
          appliedSnapshot = requested;
          // Older daemons return an empty list before their orchestrator exists.
          if (!(authoritative ?? frames.length > 0)) {
            needsSnapshot = true;
            if (streamState !== 'closed') scheduleSnapshotRetry();
            return;
          }
          needsSnapshot = false;
          snapshotAttempt = 0;
          const arrived = ++revision;
          update((current) =>
            reconcileRunSnapshot(
              current,
              frames,
              snapshotSession,
              requested,
              arrived,
            ),
          );
        },
        () => {
          if (disposed) return;
          needsSnapshot = true;
          if (streamState !== 'closed') scheduleSnapshotRetry();
        },
      );
    }
    let poll: ReturnType<typeof setInterval> | undefined;
    const stopPolling = () => {
      if (poll !== undefined) clearInterval(poll);
      poll = undefined;
    };
    const startPolling = () => {
      if (
        poll === undefined &&
        streamState !== 'open' &&
        (!availability || availability.getSnapshot() === 'available')
      ) {
        poll = setInterval(loadSnapshot, POLL_MS);
      }
    };
    let wasAvailable = availability?.getSnapshot() === 'available';
    const unsubscribeAvailability = availability?.subscribe(() => {
      const available = availability.getSnapshot() === 'available';
      if (available === wasAvailable) return;
      wasAvailable = available;
      if (!available) {
        stopPolling();
        clearSnapshotRetry();
        return;
      }
      snapshotAttempt = 0;
      loadSnapshot();
      startPolling();
    });
    loadSnapshot();
    const unsubscribe = api.subscribe(
      sessionId,
      (event) => {
        if (
          event?.type !== 'run' ||
          (event.sessionId && event.sessionId !== sessionId)
        ) {
          return;
        }
        const received = ++revision;
        update((current) => applyRunFrame(current, event, received));
      },
      (nextState: AgentStreamState) => {
        if (disposed) return;
        const reconnected = streamState === 'closed' && nextState === 'open';
        streamState = nextState;
        if (streamState === 'open') {
          stopPolling();
          if (reconnected || needsSnapshot) {
            snapshotAttempt = 0;
            loadSnapshot();
          }
        } else {
          clearSnapshotRetry();
          startPolling();
        }
      },
    );
    return () => {
      disposed = true;
      stopPolling();
      clearSnapshotRetry();
      unsubscribeAvailability?.();
      unsubscribe();
    };
  }, [api, availability, collaboration, sessionId, key]);

  // Settle runs the transcript has caught up with.
  const frames = state.key === key ? state.frames : undefined;
  useEffect(() => {
    if (!frames || frames.size === 0) return;
    setState((current) => {
      const next = pruneRunFrames(current.frames, settledRunIds);
      return next === current.frames ? current : { ...current, frames: next };
    });
  }, [frames, settledRunIds]);

  const retry = useCallback(
    async (runId: string) => {
      if (!api || !sessionId) return;
      await api.retryRun(sessionId, runId);
      // The retry is a new run with its own card; this one is done. The
      // daemon's final frame says so too, but a snapshot polled before it
      // must not bring the card back meanwhile.
      setState((current) => {
        const tracked = current.frames.get(runId);
        if (current.key !== sessionId || !tracked || tracked.settled) {
          return current;
        }
        const next = new Map(current.frames);
        next.set(runId, settledEntry(tracked));
        return { ...current, frames: next };
      });
    },
    [api, sessionId],
  );

  return useMemo(() => {
    const runs = frames
      ? [...frames.values()]
          .filter(
            (tracked) =>
              !tracked.settled && !settledRunIds.has(tracked.frame.runId),
          )
          .sort((a, b) => a.order - b.order)
          .map((tracked) => tracked.frame)
      : [];
    return {
      runs,
      anyLive: runs.some((run) => !isTerminalRunStatus(run.status)),
      retry,
    };
  }, [frames, settledRunIds, retry]);
}
