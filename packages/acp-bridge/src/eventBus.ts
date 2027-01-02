/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Event-bus for the daemon's per-session NDJSON stream.
 *
 * Design notes (from the threat-model):
 *   - Each event carries a monotonic `id` (per session) so the SSE
 *     `Last-Event-ID` reconnect protocol can pick up where the client left
 *     off. Backed by a bounded ring of recent events for replay.
 *   - Subscribers use bounded async queues. A slow subscriber that blows
 *     past its queue limit is sent a final `client_evicted` event and
 *     closed; this keeps a stuck client from holding the daemon hostage
 *     (per the resource-exhaustion entry in the threat-model summary).
 *   - The bus is push-based; consumers iterate the returned AsyncIterable.
 *     Aborting the supplied AbortSignal closes the iterator promptly.
 */

import { randomUUID } from 'node:crypto';
import { summarizeReplayEvent } from './replay/replay-summary.js';
import {
  hasAvailableSkillDetailBodies,
  isAvailableCommandsEvent,
  omitAvailableSkillDetails,
} from './session/available-commands-retention.js';

export { omitAvailableSkillDetails } from './session/available-commands-retention.js';

export interface SessionReplaySnapshot {
  compactedTurns: BridgeEvent[];
  liveJournal: BridgeEvent[];
  lastEventId: number;
  /** Publish-time summary/unverified-seed boundary; absent on summary reads. */
  replayProjectionWatermark?: number;
  /**
   * Present (and `true`) once publication retention or compaction failed
   * for this bus. The snapshot may be
   * silently missing events from that point on; consumers should
   * prefer a full transcript reload over trusting it.
   */
  degraded?: true;
}

export type LiveReplayMode = 'full' | 'summary';

export interface CompactionEngine {
  /**
   * `byteLength` is the serialized size the bus already computed for the
   * event (publish's eager sizing gate) so implementations that track
   * byte budgets don't have to re-stringify. Optional — seeding paths
   * and older callers may omit it and implementations self-compute.
   */
  ingest(event: BridgeEvent, byteLength?: number): void;
  seedReplayEvents(events: BridgeEvent[]): void;
  snapshot(liveReplayMode?: LiveReplayMode): SessionReplaySnapshot;
  /**
   * In-flight journal only — events ingested since the last turn
   * boundary — without flattening the compacted replay window. Optional:
   * consumers fall back to `snapshot()` semantics when absent.
   */
  liveJournalSnapshot?(liveReplayMode?: LiveReplayMode): BridgeEvent[];
  close(): void;
  /**
   * Current live-journal caps — may exceed the configured baseline when
   * adaptive growth raised them mid-turn. Optional: engines without a
   * journal concept simply omit it.
   */
  journalLimits?(): { maxEvents: number; maxBytes: number };
}

export const EVENT_SCHEMA_VERSION = 1 as const;

/** A single frame published on the bus. */
export interface BridgeEvent {
  /**
   * Monotonic per-session id, starting at 1. Absent on synthetic
   * terminal frames (e.g. `client_evicted`) so they don't burn a slot
   * in the sequence other subscribers observe — the gap would be
   * visible on the live stream and the resume ring wouldn't have the
   * skipped id either, silently breaking contiguity.
   */
  id?: number;
  /** Schema version; bumped on breaking frame changes. */
  v: typeof EVENT_SCHEMA_VERSION;
  /** Frame type: `session_update`, `client_evicted`, or daemon-pushed events. */
  type: string;
  /** Set only by the workspace publishers when fanning out across session buses. */
  workspaceBroadcast?: true;
  /** Frame payload — opaque JSON. */
  data: unknown;
  /**
   * Identifier of the admitted prompt that produced this event, when the
   * event belongs to a specific turn.
   */
  promptId?: string;
  /**
   * Envelope metadata shared by SSE and load/replay responses.
   */
  _meta?: Record<string, unknown>;
  /**
   * Identifier of the client that triggered the event, when known. Used by
   * fan-out consumers to suppress echoes of their own actions.
   */
  originatorClientId?: string;
}

export interface SubscribeOptions {
  /**
   * Resume from after this event id. Events with `id <= lastEventId` are
   * skipped (already delivered); newer events still buffered in the ring
   * are replayed before live events flow.
   */
  lastEventId?: number;
  /**
   * Bus epoch token the consumer's `lastEventId` was minted under. When
   * provided and it doesn't match this bus's `epoch`, the cursor belongs
   * to a dead epoch (daemon restart rebuilt the bus) and a full resync is
   * forced regardless of the numeric heuristic below.
   */
  epoch?: string;
  /** Aborts the subscription cleanly. */
  signal?: AbortSignal;
  /**
   * Optional owning client identifier (e.g. `X-Qwen-Client-Id` on REST SSE).
   * Lets `closeClientSubscribers(clientId)` tear down this client's stream
   * when it explicitly detaches without disturbing anonymous or other clients.
   */
  clientId?: string;
  /**
   * Per-subscriber backlog cap. When exceeded the subscriber is evicted
   * with a final `client_evicted` event. Defaults to 256.
   */
  maxQueued?: number;
  /**
   * Receives low-frequency, per-subscriber queue diagnostics. Return `true`
   * after emitting the human-facing diagnostic; `false` (or a throw) keeps the
   * EventBus legacy stderr fallback.
   */
  onSubscriberDiagnostic?: (
    diagnostic: EventBusSubscriberDiagnostic,
  ) => boolean;
}

export interface EventBusSlowClientWarningData {
  queueSize: number;
  maxQueued: number;
  lastEventId: number;
  queuedBytes: number;
  maxQueuedBytes: number;
  threshold: QueueWarningThreshold;
  triggerEventType: string;
  triggerEventBytes: number;
}

export interface EventBusClientEvictedData {
  reason: 'queue_overflow' | 'queue_bytes_overflow';
  droppedAfter: number;
  queueSize: number;
  maxQueued: number;
  queuedBytes: number;
  maxQueuedBytes: number;
  eventBytes?: number;
  triggerEventType: string;
  triggerEventBytes: number;
}

export type EventBusSubscriberDiagnostic =
  | {
      type: 'slow_client_warning';
      data: EventBusSlowClientWarningData;
    }
  | {
      type: 'client_evicted';
      data: EventBusClientEvictedData;
    };

export interface EventBusOptions {
  maxRingBytes?: number;
  maxQueuedBytes?: number;
  /**
   * Total serialized-byte budget for the `Last-Event-ID` replay burst a
   * single `subscribe()` may force-push (DAEMON-011). Replay frames bypass
   * the per-subscriber live caps by design (dropping them would break the
   * resume contract), so without this bound a reconnect against a large
   * ring materializes the whole backlog into the queue at once — up to
   * `maxSubscribers` times under concurrent reconnects. When the budget
   * runs out mid-replay the remaining frames are dropped and the consumer
   * gets a `state_resync_required` (`reason: 'replay_budget_exceeded'`)
   * telling it to recover via `loadSession`. NOT named `maxReplayBytes`:
   * that name is taken by the compaction engine's compacted-window budget
   * and both appear in the same `createSessionEventBus` construction.
   */
  replayBudgetBytes?: number;
  /**
   * Invoked once, on the FIRST compaction failure (`ingest` /
   * `seedReplayEvents` throw). The bus itself doesn't know its session,
   * so the creator injects context-aware diagnostics here. Subsequent
   * failures only keep the degraded flag set, silently.
   */
  onCompactionError?: (err: unknown) => void;
  /**
   * Invoked when the last active subscriber disconnects (transitions from
   * non-empty to zero subscribers while the bus is still open). Used by the
   * session control plane to re-evaluate close-on-last-detach after a
   * trailing SSE stream finishes closing.
   */
  onLastSubscriberRemoved?: () => void;
  /**
   * Invoked synchronously on every `publish()` attempt on an open bus, before
   * the acceptance gate and summary-mode filtering, so a publish that is later
   * rejected still notifies. Exceptions are swallowed to preserve the publish
   * never-throws contract.
   */
  onPublish?: (event: Omit<BridgeEvent, 'id' | 'v'>) => void;
  /**
   * Invoked once when `close()` transitions the bus from open to closed.
   */
  onClose?: () => void;
  /**
   * Retained event size threshold (bytes) above which an entry is subject to
   * bounded oversized-frame ring retention. Default: 256 KiB.
   */
  oversizedFrameThresholdBytes?: number;
  /**
   * Maximum total bytes of oversized (`>= oversizedFrameThresholdBytes`)
   * frames kept in the replay ring before older oversized frames are evicted.
   * Default: `min(2 MiB, maxRingBytes)`.
   */
  maxOversizedRingBytes?: number;
  /**
   * Maximum age (ms) an oversized frame stays in the replay ring before a
   * contiguous prefix up through that frame is evicted. `0` or `Infinity`
   * disables TTL eviction. Default: 60_000 (60s).
   */
  oversizedFrameRetentionMs?: number;
}

const DEFAULT_MAX_QUEUED = 256;
export const DEFAULT_MAX_QUEUED_BYTES = 2 * 1024 * 1024;
export const DEFAULT_REPLAY_BUDGET_BYTES = 4 * DEFAULT_MAX_QUEUED_BYTES;
export const DEFAULT_RING_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_RING_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_OVERSIZED_RING_FRAME_BYTES = 256 * 1024;
export const DEFAULT_MAX_OVERSIZED_RING_BYTES = 2 * 1024 * 1024;
export const DEFAULT_OVERSIZED_RING_RETENTION_MS = 60_000;

function normalizeOversizedThresholdBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_OVERSIZED_RING_FRAME_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(
      'oversizedFrameThresholdBytes must be a positive safe integer',
    );
  }
  return value;
}

function normalizeMaxOversizedRingBytes(
  value: number | undefined,
  maxRingBytes: number,
): number {
  if (value === undefined) {
    return Math.min(DEFAULT_MAX_OVERSIZED_RING_BYTES, maxRingBytes);
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(
      'maxOversizedRingBytes must be a positive safe integer',
    );
  }
  return value;
}

function normalizeOversizedRetentionMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_OVERSIZED_RING_RETENTION_MS;
  if (value === 0 || value === Infinity) return Infinity;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      'oversizedFrameRetentionMs must be a non-negative safe integer or Infinity',
    );
  }
  return value;
}

export function normalizeMaxRingBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_RING_MAX_BYTES;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RING_MAX_BYTES) {
    throw new TypeError(
      `Invalid eventRingMaxBytes: ${value}. Must be a positive safe integer no larger than ${MAX_RING_MAX_BYTES}.`,
    );
  }
  return value;
}
/**
 * Default replay-ring depth per session. Sized for a 5-second
 * reconnect window over a chatty turn — a single long-running prompt
 * can emit hundreds of frames (test plan reports 13 for a short
 * turn, real workloads can be 10× that or more once tool-call /
 * thought streams pile up). 1000 was the original default and could
 * be exhausted by a moderate turn before the client reconnected.
 * 8000 is the current daemon design target; operators with very
 * long agentic turns can raise it via `qwen serve --event-ring-size <n>`.
 */
export const DEFAULT_RING_SIZE = 8_000;
/**
 * Fraction of the frame and byte caps at which a `slow_client_warning`
 * synthetic frame is force-pushed to the at-risk subscriber. The warning
 * fires ONCE per overflow episode (tracked via `sub.warned`); the queue
 * must drain below `WARN_RESET_RATIO` for both caps before another warning
 * can fire — small hysteresis prevents flap-near-threshold spam when a
 * subscriber oscillates around 75% full.
 */
const WARN_THRESHOLD_RATIO = 0.75;
/** See `WARN_THRESHOLD_RATIO` doc. */
const WARN_RESET_RATIO = 0.375;
/**
 * Per-bus subscriber cap. With per-subscriber `maxQueued` defaulting to
 * 256 frames, 64 concurrent subscribers caps the per-session subscriber
 * memory at ~64 × 256 = 16k queued frames (worst case). Keeps a single
 * session from being opened thousands of times by an attacker to amplify
 * each `publish()` (which is O(N) over subscribers) into a CPU/memory
 * DoS. Daemon's HTTP listener also wants `server.maxConnections`
 * configured at the listener level — see `run-qwen-serve.ts`.
 */
const DEFAULT_MAX_SUBSCRIBERS = 64;

function getServerTimestamp(meta: Record<string, unknown> | undefined): number {
  const existing = meta?.['serverTimestamp'];
  return typeof existing === 'number' && Number.isFinite(existing)
    ? existing
    : Date.now();
}

function normalizeMaxQueuedBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_QUEUED_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('maxQueuedBytes must be a positive safe integer');
  }
  return value;
}

function normalizeReplayBudgetBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_REPLAY_BUDGET_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('replayBudgetBytes must be a positive safe integer');
  }
  return value;
}

export function serializedBridgeEventByteLength(
  event: BridgeEvent,
): number | undefined {
  try {
    const serialized = JSON.stringify(event);
    // `undefined` (a bare non-JSON value) and throws (BigInt, circular
    // references) both mean the event cannot survive the SSE wire —
    // report that to the caller instead of pretending it weighs 0 bytes
    // (which let unserializable events bypass every byte cap and then
    // fail at send time — DAEMON-011).
    if (serialized === undefined) return undefined;
    return Buffer.byteLength(serialized, 'utf8');
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The over-budget degrade for an MCP App frame: blank the optional HTML,
 * keep the text result. `html: ''` is the renderer's degrade sentinel
 * (the App iframe mounts only when `html` is non-empty), so a frame whose
 * `fallbackText` is empty would degrade to zero renderable content —
 * those are left to the byte cap's eviction, which keeps the original
 * resumable from the replay ring. Matches both `tool_call_update` (live
 * delivery) and `tool_call` (the compacted replay window normalizes to
 * it) so the replay window can apply the same degrade.
 */
export function mcpAppTextFallback(
  event: BridgeEvent,
): BridgeEvent | undefined {
  if (event.type !== 'session_update' || !isRecord(event.data))
    return undefined;
  const update = event.data['update'];
  if (
    !isRecord(update) ||
    (update['sessionUpdate'] !== 'tool_call_update' &&
      update['sessionUpdate'] !== 'tool_call')
  ) {
    return undefined;
  }
  const output = update['rawOutput'];
  if (
    !isRecord(output) ||
    output['type'] !== 'mcp_app' ||
    typeof output['html'] !== 'string' ||
    !output['html'] ||
    typeof output['fallbackText'] !== 'string' ||
    !output['fallbackText']
  ) {
    return undefined;
  }
  return {
    ...event,
    data: {
      ...event.data,
      update: { ...update, rawOutput: { ...output, html: '' } },
    },
  };
}

export function logEventSizingFailed(type: string): void {
  try {
    process.stderr.write(
      `qwen serve: EventBus event sizing failed ${JSON.stringify({ type })}\n`,
    );
  } catch {
    // Best-effort diagnostic; logging must not break publish()'s never-throws contract.
  }
}

function logSubscriberEvicted(data: Record<string, unknown>): void {
  try {
    process.stderr.write(
      `qwen serve: EventBus subscriber evicted ${JSON.stringify(data)}\n`,
    );
  } catch {
    // Best-effort diagnostic; logging must not break publish()'s never-throws contract.
  }
}

export type QueueWarningThreshold = 'frames' | 'bytes' | 'frames_and_bytes';

function logSlowClientWarning(data: Record<string, unknown>): void {
  try {
    process.stderr.write(
      `qwen serve: EventBus slow_client_warning ${JSON.stringify(data)}\n`,
    );
  } catch {
    // Best-effort diagnostic; logging must not break publish()'s never-throws contract.
  }
}

interface InternalSub {
  queue: BoundedAsyncQueue<BridgeEvent>;
  evicted: boolean;
  clientId?: string;
  /** Cap remembered per subscriber so the warning ratio + reset can be
   * checked without rummaging through the queue's private state. */
  maxQueued: number;
  /**
   * Pre-computed `WARN_THRESHOLD_RATIO * maxQueued` so `publish()`
   * does one integer compare per subscriber instead of a multiply +
   * compare. `publish()` is on the per-event hot path; per-sub
   * caching here collapses to a single field read in the steady
   * state (after the `!warned` short-circuit).
   */
  warnThreshold: number;
  /** Pre-computed `WARN_RESET_RATIO * maxQueued` — see `warnThreshold`. */
  warnResetThreshold: number;
  /** Serialized-byte backlog cap for live entries. */
  maxQueuedBytes: number;
  /** Pre-computed `WARN_THRESHOLD_RATIO * maxQueuedBytes`. */
  warnBytesThreshold: number;
  /** Pre-computed `WARN_RESET_RATIO * maxQueuedBytes`. */
  warnBytesResetThreshold: number;
  /**
   * True once `slow_client_warning` has been force-pushed to this
   * subscriber in the current overflow episode. Cleared when the queue
   * drains below `warnResetThreshold` (hysteresis), so a subscriber
   * that recovers and then lags again gets a fresh warning.
   */
  warned: boolean;
  onSubscriberDiagnostic?: (
    diagnostic: EventBusSubscriberDiagnostic,
  ) => boolean;
  /**
   * Note: cleanup hook for the eviction path (overflow → close queue
   * → remove from `subs`). Without this, the abort listener registered
   * in `subscribe()` would stay attached against the consumer's
   * AbortSignal — and the consumer is by definition stalled (that's
   * what caused the overflow), so `next()` / `return()` / consumer's
   * own abort never fire to detach it. Closures over the queue +
   * signal stay live until the AbortSignal itself goes out of scope.
   * The eviction path calls this to break that retention.
   */
  dispose: (notify?: boolean) => void;
}

function subscriberDiagnosticHandled(
  sub: InternalSub,
  diagnostic: EventBusSubscriberDiagnostic,
): boolean {
  try {
    return sub.onSubscriberDiagnostic?.(diagnostic) === true;
  } catch {
    return false;
  }
}

/**
 * Thrown by `EventBus.subscribe()` when the per-bus subscriber cap
 * has been reached. The SSE route catches this and surfaces a
 * `stream_error` frame so rejected clients see a readable failure
 * rather than a silent empty stream.
 */
export class SubscriberLimitExceededError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`EventBus subscriber limit reached (${limit})`);
    this.name = 'SubscriberLimitExceededError';
    this.limit = limit;
  }
}

// FIXME(stage-1.5):
// `EventBus` is currently private to the SSE route handler. Stage 1.5
// should lift it to a top-level building block (likely
// `packages/event-bus`) so other agent-exposing surfaces
// (`channels/`, `dualOutput/`, `remoteInput/`, future TUI co-host
// and WebSocket transports) subscribe through the same bus instead
// of running parallel event streams. The `BridgeEvent` shape is
// already close to what's needed; what's missing is the bus being
// publicly addressable. Reference:
// https://github.com/QwenLM/qwen-code/pull/3889#issuecomment-4427773706
export class EventBus {
  private nextId = 1;
  /**
   * Identity token for this bus instance. Regenerated on every construction
   * (daemon restart / bus rebuild), never persisted — a cursor minted under
   * a different epoch is provably stale no matter its numeric value.
   */
  readonly epoch: string = randomUUID();
  private compactionDegraded = false;
  private projectionWatermark = 0;
  private readonly onCompactionError?: (err: unknown) => void;
  private readonly onLastSubscriberRemoved?: () => void;
  private readonly onPublish?: (event: Omit<BridgeEvent, 'id' | 'v'>) => void;
  private readonly onClose?: () => void;
  private readonly ring: Array<{
    event: BridgeEvent;
    bytes: number;
    oversized: boolean;
    publishedAt: number;
  }> = [];
  private ringBytes = 0;
  private oversizedRingBytes = 0;
  private oversizedRingCount = 0;
  private oldestOversizedExpiresAt = Infinity;
  private oversizedExpiryTimer?: ReturnType<typeof setTimeout>;
  private oversizedExpiryTargetId?: number;
  private ringEvictedEvents = 0;
  private ringEvictedBytes = 0;
  private latestAvailableCommands?: { event: BridgeEvent; bytes: number };
  private readonly maxRingBytes: number;
  private readonly oversizedFrameThresholdBytes: number;
  private readonly maxOversizedRingBytes: number;
  private readonly oversizedFrameRetentionMs: number;
  private readonly subs = new Set<InternalSub>();
  private readonly maxQueuedBytes: number;
  private readonly replayBudgetBytes: number;
  private closed = false;
  private adoptedForRestore = false;

  constructor(
    private readonly ringSize: number = DEFAULT_RING_SIZE,
    private readonly maxSubscribers: number = DEFAULT_MAX_SUBSCRIBERS,
    private readonly compactionEngine?: CompactionEngine,
    opts: EventBusOptions = {},
  ) {
    this.maxRingBytes = normalizeMaxRingBytes(opts.maxRingBytes);
    this.oversizedFrameThresholdBytes = normalizeOversizedThresholdBytes(
      opts.oversizedFrameThresholdBytes,
    );
    this.maxOversizedRingBytes = normalizeMaxOversizedRingBytes(
      opts.maxOversizedRingBytes,
      this.maxRingBytes,
    );
    this.oversizedFrameRetentionMs = normalizeOversizedRetentionMs(
      opts.oversizedFrameRetentionMs,
    );
    this.maxQueuedBytes = normalizeMaxQueuedBytes(opts.maxQueuedBytes);
    this.replayBudgetBytes = normalizeReplayBudgetBytes(opts.replayBudgetBytes);
    this.onCompactionError = opts.onCompactionError;
    this.onLastSubscriberRemoved = opts.onLastSubscriberRemoved;
    this.onPublish = opts.onPublish;
    this.onClose = opts.onClose;
  }

  snapshotReplay(
    liveReplayMode: LiveReplayMode = 'full',
  ): SessionReplaySnapshot | undefined {
    const snapshot = this.compactionEngine?.snapshot(liveReplayMode);
    if (!snapshot) return undefined;
    const result: SessionReplaySnapshot = {
      ...snapshot,
      compactedTurns: snapshot.compactedTurns.map((event) =>
        this.restoreLatestCommandSnapshot(event),
      ),
      liveJournal: snapshot.liveJournal.map((event) =>
        this.restoreLatestCommandSnapshot(event),
      ),
      ...(this.compactionDegraded ? { degraded: true as const } : {}),
    };
    if (liveReplayMode === 'full') {
      result.replayProjectionWatermark = this.projectionWatermark;
    } else {
      delete result.replayProjectionWatermark;
    }
    return result;
  }

  /**
   * Events ingested since the last turn boundary (the boundary itself is
   * folded into the replay window), without flattening that window.
   * Undefined when no compaction engine is wired or it exposes no journal
   * snapshot.
   */
  liveJournalSnapshot(
    liveReplayMode: LiveReplayMode = 'full',
  ): BridgeEvent[] | undefined {
    return this.compactionEngine
      ?.liveJournalSnapshot?.(liveReplayMode)
      .map((event) => this.restoreLatestCommandSnapshot(event));
  }

  /**
   * The engine's current live-journal caps — may have grown past the
   * configured baseline under adaptive growth. Read by the bridge's
   * growth policy to account granted headroom across its live sessions
   * and by daemon status for the per-session effective limits.
   */
  journalLimits(): { maxEvents: number; maxBytes: number } | undefined {
    return this.compactionEngine?.journalLimits?.();
  }

  /** The byte half of `journalLimits()`; the growth-policy hot path. */
  journalLimitBytes(): number | undefined {
    return this.journalLimits()?.maxBytes;
  }

  private markCompactionDegraded(err: unknown): void {
    if (this.compactionDegraded) return;
    this.compactionDegraded = true;
    try {
      this.onCompactionError?.(err);
    } catch {
      // Diagnostics callback must not break publish()'s never-throws
      // contract.
    }
  }

  /** Most recent id ever assigned by `publish`. 0 if no events published. */
  get lastEventId(): number {
    return this.nextId - 1;
  }

  /** Whether a subscriber resuming from `lastEventId` can replay every miss. */
  canReplayFrom(lastEventId: number): boolean {
    if (this.closed || lastEventId >= this.nextId) return false;
    const earliestInRing = this.ring[0]?.event.id;
    if (earliestInRing === undefined) {
      if (lastEventId < this.nextId - 1) return false;
    } else if (earliestInRing > lastEventId + 1) {
      return false;
    }
    let replayBytes = 0;
    let replayedCount = 0;
    for (const entry of this.ring) {
      const event = this.restoreLatestCommandSnapshot(entry.event);
      if (event.id === undefined || event.id <= lastEventId) continue;
      replayBytes += serializedBridgeEventByteLength(event) ?? 0;
      if (replayBytes > this.replayBudgetBytes && replayedCount > 0) {
        return false;
      }
      replayedCount += 1;
    }
    return true;
  }

  /** Same-epoch source boundary, including filtering that did not assign an ID. */
  get replayProjectionWatermark(): number {
    return this.projectionWatermark;
  }

  /** Snapshot of the live subscriber count. */
  get subscriberCount(): number {
    return this.subs.size;
  }

  isOnlySubscriber(clientIds: ReadonlySet<string> | undefined): boolean {
    if (
      clientIds === undefined ||
      clientIds.size === 0 ||
      this.subs.size !== 1
    ) {
      return false;
    }
    const clientId = this.subs.values().next().value?.clientId;
    return clientId !== undefined && clientIds.has(clientId);
  }

  retentionSnapshot(): {
    ringCount: number;
    ringBytes: number;
    earliestEventId?: number;
    evictedEvents: number;
    evictedBytes: number;
    availableCommandsSnapshotBytes: number;
  } {
    this.evictExpiredOversizedEntries();
    return {
      ringCount: this.ring.length,
      ringBytes: this.retainedBytes(),
      ...(this.ring[0]?.event.id !== undefined
        ? { earliestEventId: this.ring[0].event.id }
        : {}),
      evictedEvents: this.ringEvictedEvents,
      evictedBytes: this.ringEvictedBytes,
      availableCommandsSnapshotBytes: this.latestAvailableCommands?.bytes ?? 0,
    };
  }

  private retainedBytes(): number {
    return this.ringBytes + (this.latestAvailableCommands?.bytes ?? 0);
  }

  private restoreLatestCommandSnapshot(event: BridgeEvent): BridgeEvent {
    const latest = this.latestAvailableCommands;
    return latest && latest.event.id === event.id ? latest.event : event;
  }

  private retainCommandSnapshot(event: BridgeEvent): BridgeEvent {
    if (!isAvailableCommandsEvent(event)) return event;
    if (!hasAvailableSkillDetailBodies(event)) {
      this.latestAvailableCommands = undefined;
      return event;
    }
    const retained = omitAvailableSkillDetails(event);
    this.latestAvailableCommands = {
      event,
      bytes: serializedBridgeEventByteLength(event) ?? 0,
    };
    return retained;
  }

  private clearOversizedExpiryTimer(): void {
    if (this.oversizedExpiryTimer !== undefined) {
      clearTimeout(this.oversizedExpiryTimer);
      this.oversizedExpiryTimer = undefined;
    }
    this.oversizedExpiryTargetId = undefined;
  }

  private evictRingHead(): void {
    const dropped = this.ring.shift()!;
    this.ringBytes -= dropped.bytes;
    if (dropped.oversized) {
      this.oversizedRingBytes -= dropped.bytes;
      this.oversizedRingCount -= 1;
      if (
        this.oversizedRingCount === 0 ||
        !Number.isFinite(this.oversizedFrameRetentionMs)
      ) {
        this.oldestOversizedExpiresAt = Infinity;
      } else {
        const nextOldest = this.ring.find((entry) => entry.oversized);
        this.oldestOversizedExpiresAt = nextOldest
          ? nextOldest.publishedAt + this.oversizedFrameRetentionMs
          : Infinity;
      }
    }
    this.ringEvictedEvents += 1;
    this.ringEvictedBytes += dropped.bytes;
  }

  private rescheduleOversizedExpiryTimer(now = Date.now()): void {
    if (
      this.closed ||
      this.oversizedRingCount === 0 ||
      !Number.isFinite(this.oversizedFrameRetentionMs)
    ) {
      this.clearOversizedExpiryTimer();
      return;
    }
    const oldestOversized = this.ring.find((entry) => entry.oversized);
    if (!oldestOversized) {
      this.clearOversizedExpiryTimer();
      return;
    }
    if (
      this.oversizedExpiryTimer !== undefined &&
      this.oversizedExpiryTargetId === oldestOversized.event.id
    ) {
      return;
    }
    this.clearOversizedExpiryTimer();
    const delayMs = Math.min(
      2_147_483_647,
      Math.max(
        1,
        oldestOversized.publishedAt + this.oversizedFrameRetentionMs - now,
      ),
    );
    this.oversizedExpiryTargetId = oldestOversized.event.id;
    this.oversizedExpiryTimer = setTimeout(() => {
      this.oversizedExpiryTimer = undefined;
      this.oversizedExpiryTargetId = undefined;
      if (!this.closed) {
        this.evictExpiredOversizedEntries();
        this.rescheduleOversizedExpiryTimer();
      }
    }, delayMs);
    this.oversizedExpiryTimer.unref?.();
  }

  private evictExpiredOversizedEntries(now = Date.now()): void {
    if (this.oversizedRingCount === 0 || now < this.oldestOversizedExpiresAt) {
      return;
    }
    let lastExpiredIdx = -1;
    for (let i = 0; i < this.ring.length; i += 1) {
      const entry = this.ring[i]!;
      if (
        entry.oversized &&
        now - entry.publishedAt >= this.oversizedFrameRetentionMs
      ) {
        lastExpiredIdx = i;
      }
    }
    if (lastExpiredIdx < 0) return;
    for (let i = 0; i <= lastExpiredIdx; i += 1) {
      this.evictRingHead();
    }
    this.rescheduleOversizedExpiryTimer(now);
  }

  private canEvictOversizedPrefix(): boolean {
    if (this.oversizedRingBytes <= this.maxOversizedRingBytes) return false;
    if (this.ring.length <= 1) return false;
    if (this.oversizedRingCount > 1) return true;
    return (
      this.oversizedRingCount === 1 &&
      !this.ring[this.ring.length - 1]!.oversized
    );
  }

  private clearRetention(): void {
    this.clearOversizedExpiryTimer();
    this.ring.length = 0;
    this.ringBytes = 0;
    this.oversizedRingBytes = 0;
    this.oversizedRingCount = 0;
    this.oldestOversizedExpiresAt = Infinity;
    this.latestAvailableCommands = undefined;
  }

  resetReplay(): void {
    this.compactionEngine?.seedReplayEvents([]);
    this.clearRetention();
  }

  /**
   * Retained live events currently in the ring, stripped of their bus ids so
   * a restore can re-publish them after seeding the replayed history.
   */
  retainedEventsForReseed(): Array<Omit<BridgeEvent, 'id' | 'v'>> {
    return this.ring.map(({ event }) => {
      const {
        id: _id,
        v: _v,
        ...rest
      } = this.restoreLatestCommandSnapshot(event);
      return rest;
    });
  }

  get isAdoptedForRestore(): boolean {
    return this.adoptedForRestore;
  }

  adoptRetainedEventsInto(target: EventBus): void {
    for (const event of this.retainedEventsForReseed()) {
      target.publish(event);
    }
    this.adoptedForRestore = true;
  }

  seedReplayEvents(
    inputs: Array<Omit<BridgeEvent, 'id' | 'v'>>,
  ): BridgeEvent[] {
    if (this.closed) return [];
    if (inputs.length === 0) return [];

    const events: BridgeEvent[] = [];
    for (const input of inputs) {
      const existingMeta = input._meta;
      const event: BridgeEvent = {
        id: this.nextId++,
        v: EVENT_SCHEMA_VERSION,
        ...input,
        _meta: {
          ...(existingMeta ?? {}),
          serverTimestamp: getServerTimestamp(existingMeta),
        },
      };
      events.push(event);
    }
    // Seeds can copy projected cached replay and assign it newer IDs.
    this.projectionWatermark = this.lastEventId;
    this.clearRetention();
    try {
      const retainedEvents = events.map((event) =>
        this.retainCommandSnapshot(event),
      );
      this.compactionEngine?.seedReplayEvents(retainedEvents);
    } catch (err) {
      this.latestAvailableCommands = undefined;
      // CompactionEngine is best-effort; mirror publish()'s never-throws
      // contract for bulk replay seeding. Mark the snapshot degraded so
      // consumers stop trusting it silently (DAEMON-008).
      this.markCompactionDegraded(err);
    }

    // Seeded replay frames intentionally do not enter the reconnect ring. A
    // partially retained ring would no longer be a contiguous suffix of all ids
    // this bus produced, so clear it and let subscribe() surface resync for
    // stale cursors.
    return events;
  }

  private eventDetailMode: LiveReplayMode = 'full';
  private publishSuppressed = false;

  setEventDetailMode(mode: LiveReplayMode): void {
    this.eventDetailMode = mode;
  }

  get isPublishSuppressed(): boolean {
    return this.publishSuppressed;
  }

  setPublishSuppressed(suppressed: boolean): void {
    this.publishSuppressed = suppressed;
  }

  /**
   * Publish an event to the bus. Returns the constructed `BridgeEvent`
   * (with `id` + `v` assigned) on success, or `undefined` when the bus
   * is closed, the event is unserializable, or summary mode filters it.
   * Filtering is a normal no-op; rejected events do not consume an ID.
   *
   * **Never throws** (never-throws contract). Closed-bus and unserializable
   * events are handled as return-undefined no-ops;
   * subscriber-enqueue failures are caught internally and
   * translated to per-subscriber eviction. Call sites can rely on
   * this — the historical `try { publish(...) } catch {}` blocks in
   * `httpAcpBridge.ts` are defense-in-depth, not load-bearing, and
   * may be removed in a future cleanup pass without changing
   * behavior. Don't add new try/catch wrappers around `publish()`.
   */
  publish(input: Omit<BridgeEvent, 'id' | 'v'>): BridgeEvent | undefined {
    return this.retainEvent(input, true);
  }

  retain(input: Omit<BridgeEvent, 'id' | 'v'>): BridgeEvent | undefined {
    return this.retainEvent(input, false);
  }

  private retainEvent(
    input: Omit<BridgeEvent, 'id' | 'v'>,
    fanout: boolean,
  ): BridgeEvent | undefined {
    // Publishing against a closed bus is a no-op rather than a throw.
    // The shutdown path closes per-session buses *before* awaiting
    // `channel.kill()`, which leaves a small window where the agent can
    // still emit a `sessionUpdate` notification or fire a
    // `requestPermission`. Throwing here would force every call site to
    // wrap publish in try/catch — and would corrupt state in
    // `BridgeClient.requestPermission`, where the daemon-wide pending
    // map mutation runs *before* the publish (see executor in
    // `httpAcpBridge.ts`). Returning undefined keeps callers
    // straightforward; nobody can observe a frame nobody can subscribe
    // to anyway.
    if (this.closed || this.publishSuppressed) return undefined;
    if (this.onPublish) {
      try {
        this.onPublish(input);
      } catch {
        // Observer callback must not break the publish() never-throws contract.
      }
    }
    const existingMeta = input._meta;
    let event: BridgeEvent = {
      // Read WITHOUT incrementing: a rejected event must not burn an id —
      // other subscribers would see a sequence gap (3 → 5) that resume
      // logic misreads as ring eviction. `nextId` advances only after the
      // event has passed the serializability gate below.
      id: this.nextId,
      v: EVENT_SCHEMA_VERSION,
      ...input,
      _meta: {
        ...(existingMeta ?? {}),
        serverTimestamp: getServerTimestamp(existingMeta),
      },
    };
    if (this.eventDetailMode === 'summary') {
      const projected = summarizeReplayEvent(event);
      if (!projected) {
        this.projectionWatermark = this.lastEventId;
        return undefined;
      }
      event = projected;
    }
    // Eager sizing doubles as the serializability gate (DAEMON-011): an
    // event JSON.stringify cannot represent would bypass every byte cap
    // at weight 0 and then fail at SSE send time anyway. Reject it here —
    // no ring entry, no compaction ingest, no fanout — so "in the ring"
    // implies "serializable" for the replay and journal byte accounting.
    // The SSE route stringifies every delivered frame regardless, so this
    // only moves that cost earlier (once per publish, memoized for all
    // subscribers).
    const eventBytes = serializedBridgeEventByteLength(event);
    if (eventBytes === undefined) {
      logEventSizingFailed(event.type);
      this.markCompactionDegraded(new Error('Event serialization failed'));
      return undefined;
    }
    let retained: BridgeEvent;
    let retainedBytes: number | undefined;
    let commandSnapshot: boolean;
    try {
      commandSnapshot = isAvailableCommandsEvent(event);
      retained =
        commandSnapshot && hasAvailableSkillDetailBodies(event)
          ? omitAvailableSkillDetails(event)
          : event;
      retainedBytes =
        retained === event
          ? eventBytes
          : serializedBridgeEventByteLength(retained);
    } catch (error) {
      logEventSizingFailed(event.type);
      this.markCompactionDegraded(error);
      return undefined;
    }
    if (retainedBytes === undefined) {
      logEventSizingFailed(event.type);
      this.markCompactionDegraded(
        new Error('Retained event serialization failed'),
      );
      return undefined;
    }
    if (commandSnapshot) {
      this.latestAvailableCommands =
        retained === event ? undefined : { event, bytes: eventBytes };
    }
    this.nextId += 1;
    if (this.eventDetailMode === 'summary') {
      this.projectionWatermark = this.lastEventId;
    }
    const publishedAt = Date.now();
    const oversized = retainedBytes >= this.oversizedFrameThresholdBytes;
    this.ring.push({
      event: retained,
      bytes: retainedBytes,
      oversized,
      publishedAt,
    });
    this.ringBytes += retainedBytes;
    if (oversized) {
      this.oversizedRingBytes += retainedBytes;
      this.oversizedRingCount += 1;
      if (Number.isFinite(this.oversizedFrameRetentionMs)) {
        const expiresAt = publishedAt + this.oversizedFrameRetentionMs;
        if (expiresAt < this.oldestOversizedExpiresAt) {
          this.oldestOversizedExpiresAt = expiresAt;
        }
      }
    }
    try {
      this.compactionEngine?.ingest(retained, retainedBytes);
    } catch (err) {
      // CompactionEngine is best-effort; a throw must not break the
      // publish() never-throws contract (never-throws). Mark the snapshot
      // degraded so consumers stop trusting it silently (DAEMON-008).
      this.markCompactionDegraded(err);
    }
    this.evictExpiredOversizedEntries(publishedAt);
    // Eviction-by-shift is O(n) once the ring is full. At the current
    // default `ringSize=8000` (the target) the per-publish shift work
    // measures in low milliseconds on chatty sessions — still well
    // below per-frame latency budgets. A circular-buffer refactor
    // would push it to O(1) but adds index bookkeeping; deferred until
    // profiling actually flags it, or the operator bumps
    // `--event-ring-size` to an order of magnitude larger.
    const evictionsBeforePublish = this.ringEvictedEvents;
    while (
      this.ring.length > this.ringSize ||
      (this.retainedBytes() > this.maxRingBytes && this.ring.length > 1) ||
      this.canEvictOversizedPrefix()
    ) {
      this.evictRingHead();
    }
    // Appending at the tail cannot change the oldest oversized entry, so a
    // small publish with no eviction leaves the armed timer untouched. Only
    // those three cases can move the expiry target, and skipping the rest
    // keeps `rescheduleOversizedExpiryTimer`'s ring scan off the hot path.
    if (
      oversized ||
      this.ringEvictedEvents !== evictionsBeforePublish ||
      this.oversizedExpiryTimer === undefined
    ) {
      this.rescheduleOversizedExpiryTimer(publishedAt);
    }
    if (!fanout) return event;
    const getEventBytes = () => eventBytes;
    // Snapshot the subscribers so an in-loop `this.subs.delete(sub)`
    // (the new immediate-eviction cleanup below) doesn't mutate the
    // Set we're iterating.
    let evictedSubscriber = false;
    for (const sub of Array.from(this.subs)) {
      if (sub.evicted) continue;
      const pushResult = sub.queue.push(event, getEventBytes, () => {
        // Only queued subscribers lose optional HTML; direct delivery and
        // the replay ring retain the original App. Keep both queue caps.
        const fallback = mcpAppTextFallback(event);
        const bytes = fallback && serializedBridgeEventByteLength(fallback);
        return fallback && bytes !== undefined
          ? { value: fallback, bytes }
          : undefined;
      });
      if (!pushResult.ok) {
        sub.evicted = true;
        // Synthetic terminal frame: NO `id` field. Otherwise it would
        // burn a slot in the per-session monotonic sequence (`nextId++`)
        // visible to every OTHER subscriber as a gap (3 → 5, missing 4).
        // Healthy subscribers would see the gap on the live stream and
        // on `Last-Event-ID: 3` resume the ring has no record of 4
        // either — silently broken contiguity contradicts the
        // `BridgeEvent.id` doc-comment. Same pattern as `stream_error`
        // in server.ts; `formatSseFrame` omits the `id:` line when
        // `id` is absent.
        const evictionData = {
          reason: pushResult.reason,
          droppedAfter: event.id as number,
          queueSize: pushResult.liveSize,
          maxQueued: sub.maxQueued,
          queuedBytes: pushResult.liveBytes,
          maxQueuedBytes: sub.maxQueuedBytes,
          ...(pushResult.reason === 'queue_bytes_overflow'
            ? { eventBytes: pushResult.eventBytes }
            : {}),
        };
        const evictionDiagnostic: EventBusSubscriberDiagnostic = {
          type: 'client_evicted',
          data: {
            ...evictionData,
            triggerEventType: event.type,
            triggerEventBytes: eventBytes,
          },
        };
        if (!subscriberDiagnosticHandled(sub, evictionDiagnostic)) {
          logSubscriberEvicted(evictionData);
        }
        const evictionFrame: BridgeEvent = {
          v: EVENT_SCHEMA_VERSION,
          type: 'client_evicted',
          data: evictionData,
        };
        // Force-push the eviction frame; close immediately after so the
        // consumer iterator unwinds with a final synthetic event.
        sub.queue.forcePush(evictionFrame);
        sub.queue.close();
        // Note: dispose the subscription cleanly. `sub.dispose()`
        // both removes from `this.subs` AND detaches the
        // AbortSignal listener that `subscribe()` registered. Pre-
        // fix the eviction path only did `this.subs.delete(sub)`,
        // leaving the abort listener attached against the stalled
        // consumer's signal — the queue + sub closures were
        // retained until the AbortSignal itself went out of scope.
        // Under attack (thousands of stalled SSE clients) this
        // amplified into significant heap retention.
        // Defer `onLastSubscriberRemoved` until after the fan-out loop finishes
        // so a teardown callback cannot re-enter `close()` mid-publish.
        sub.dispose(false);
        evictedSubscriber = true;
        continue;
      }
      // Backpressure warning: synthetic `slow_client_warning` frame to
      // the at-risk subscriber when its live backlog crosses
      // `WARN_THRESHOLD_RATIO`. Fires ONCE per overflow episode (the
      // `warned` flag clears only after `WARN_RESET_RATIO` hysteresis
      // drain). Like `client_evicted` the frame carries no `id` — it
      // is private to this subscriber and must not burn a sequence
      // slot the replay ring would otherwise be missing for other
      // healthy subscribers. Force-push so the warning bypasses the
      // exact backlog cap that triggered it.
      //
      // Ordering: `forcePush` appends to the queue's back. Pushing to
      // the FRONT was considered to maximize lead-time, but (a) the
      // forward-position invariant in `BoundedAsyncQueue.next()`'s
      // `forcedInBuf` accounting is sized for "replay at front, live
      // at back" — mid-stream front-insertion would mis-count the
      // live backlog cap; and (b) when a consumer is actively
      // `await`ing `next()`, `forcePush`'s `resolvers.shift()`
      // shortcut delivers the warning immediately without ever
      // touching `buf`. The back-of-queue case only matters for
      // stalled consumers — and a stalled consumer can't drain
      // regardless of warning position, so the ordering is
      // informational by the time they finally pull it.
      //
      // The `warnThreshold` / `warnResetThreshold` are pre-computed
      // at `subscribe()` time so the per-publish hot path is one
      // integer compare per subscriber (after the `!warned`
      // short-circuit collapses warm-state checks to a single
      // boolean read).
      const liveSize = pushResult.liveSize;
      const liveBytes = pushResult.liveBytes;
      if (
        sub.warned &&
        liveSize <= sub.warnResetThreshold &&
        liveBytes <= sub.warnBytesResetThreshold
      ) {
        sub.warned = false;
      }
      const frameThresholdReached = liveSize >= sub.warnThreshold;
      const byteThresholdReached = liveBytes >= sub.warnBytesThreshold;
      if (!sub.warned && (frameThresholdReached || byteThresholdReached)) {
        sub.warned = true;
        const threshold: QueueWarningThreshold =
          frameThresholdReached && byteThresholdReached
            ? 'frames_and_bytes'
            : byteThresholdReached
              ? 'bytes'
              : 'frames';
        const warningData = {
          queueSize: liveSize,
          maxQueued: sub.maxQueued,
          // `event.id` is always defined here — the just-published
          // `event` is constructed at the top of `publish()` with
          // `id: this.nextId++`. No `??` fallback needed.
          lastEventId: event.id as number,
          queuedBytes: liveBytes,
          maxQueuedBytes: sub.maxQueuedBytes,
          threshold,
        };
        const warningDiagnostic: EventBusSubscriberDiagnostic = {
          type: 'slow_client_warning',
          data: {
            ...warningData,
            triggerEventType: event.type,
            triggerEventBytes: eventBytes,
          },
        };
        if (!subscriberDiagnosticHandled(sub, warningDiagnostic)) {
          logSlowClientWarning(warningData);
        }
        const warningFrame: BridgeEvent = {
          v: EVENT_SCHEMA_VERSION,
          type: 'slow_client_warning',
          data: warningData,
        };
        sub.queue.forcePush(warningFrame);
      }
    }
    if (evictedSubscriber && !this.closed && this.subs.size === 0) {
      try {
        this.onLastSubscriberRemoved?.();
      } catch {
        // Diagnostics/teardown callback must not break EventBus publish.
      }
    }
    return event;
  }

  /**
   * Note: registration is synchronous — by the time `subscribe()` returns,
   * the subscriber is already attached and will receive any subsequent
   * `publish()` even if the consumer hasn't started iterating yet. (A
   * generator-style implementation would defer registration to the first
   * `next()` call, which races with publishes that happen before the
   * consumer's first await.)
   *
   * The returned iterator is NOT safe to drive from concurrent callers —
   * two simultaneous `.next()` calls would race for the same event from
   * the underlying queue. Daemon usage is sequential (`for await ... of`
   * inside the SSE route), so this is safe in production. Callers that
   * fan an iterator out to multiple consumers must serialize themselves.
   */
  subscribe(opts: SubscribeOptions = {}): AsyncIterable<BridgeEvent> {
    if (this.closed) {
      return emptyAsyncIterable<BridgeEvent>();
    }
    // Per-bus subscriber cap: refuse rather than admit a subscriber
    // that would push us past the limit. An accepted-but-immediately-
    // evicted alternative would still pay the `BoundedAsyncQueue`
    // allocation + the per-publish iteration cost. Throw a typed
    // error so the SSE route can surface a `stream_error` frame to
    // the rejected client (rather than returning an empty iterable
    // that closes silently — that left oncall blind to "some
    // clients get events, some don't" under load).
    if (this.subs.size >= this.maxSubscribers) {
      throw new SubscriberLimitExceededError(this.maxSubscribers);
    }
    const maxQueued = opts.maxQueued ?? DEFAULT_MAX_QUEUED;
    const queue = new BoundedAsyncQueue<BridgeEvent>(
      maxQueued,
      this.maxQueuedBytes,
    );

    // `dispose` is assigned below (mutable so the closure can reference
    // `sub.dispose`); placeholder no-op covers the brief window between
    // `subs.add(sub)` and the real assignment so an absurdly fast
    // `publish() → forcePush → close → dispose()` race can't crash.
    const sub: InternalSub = {
      queue,
      evicted: false,
      ...(opts.clientId !== undefined ? { clientId: opts.clientId } : {}),
      maxQueued,
      warnThreshold: WARN_THRESHOLD_RATIO * maxQueued,
      warnResetThreshold: WARN_RESET_RATIO * maxQueued,
      maxQueuedBytes: this.maxQueuedBytes,
      warnBytesThreshold: WARN_THRESHOLD_RATIO * this.maxQueuedBytes,
      warnBytesResetThreshold: WARN_RESET_RATIO * this.maxQueuedBytes,
      warned: false,
      onSubscriberDiagnostic: opts.onSubscriberDiagnostic,
      dispose: () => {},
    };
    this.subs.add(sub);

    if (opts.lastEventId !== undefined) {
      this.evictExpiredOversizedEntries();
      // Detect ring eviction on resume
      // (ring eviction detection): if the earliest event still in the ring has
      // `id > lastEventId + 1`, then events between `lastEventId + 1`
      // and `earliestInRing - 1` were evicted before the consumer
      // reconnected — the consumer's reducer has a gap it doesn't
      // know about. Pre-fix the resume silently succeeded ("you
      // caught up!") even though the SDK reducer's state was now
      // diverged from the daemon's truth.
      //
      // Emit `state_resync_required` as an id-less synthetic frame
      // (no `id` — same no-burn pattern as `client_evicted`, so it
      // doesn't occupy a slot in the per-session monotonic sequence
      // other subscribers observe). **Unlike `client_evicted`, the
      // stream stays OPEN after this frame** — the resync frame is
      // emitted FIRST (before replay), and replay + live frames
      // continue flowing afterward. The SDK reducer treats this as
      // "your state is stale; call loadSession before applying any
      // further deltas" — see `awaitingResync` flag in the SDK
      // reducer. The prior wording was corrected to note
      // that called this "TERMINAL" — that's misleading for oncall;
      // `client_evicted` is genuinely terminal (closes stream),
      // `state_resync_required` is recovery-oriented (keeps stream
      // open).
      //
      // Replay continues after the resync frame (per design): the
      // SDK reducer will auto-skip delta application until
      // loadSession clears the flag, but the frames stay on the
      // wire so SDK has the option to compute a "what you missed"
      // diff later. This is network-friendly (no extra reconnect).
      // Epoch-reset detection (epoch-reset detection).
      // `this.nextId` is the next id this bus will assign, so the bus has
      // only ever emitted ids `< nextId` THIS epoch. A consumer presenting
      // `lastEventId >= nextId` therefore saw an id this epoch never
      // produced — the only way that happens is a previous bus epoch
      // (daemon restart / EventBus rebuild resets `nextId` to 1 and clears
      // the ring). The `ring_evicted` check below is structurally blind to
      // this: after a restart the ring is empty (`earliestInRing ===
      // undefined`), so it is skipped and the consumer would otherwise get
      // a bare `replay_complete{replayedCount:0}` — a false "you're caught
      // up" while its accumulated reducer state is stale data from the dead
      // epoch. Emit `state_resync_required` (reason `epoch_reset`) first.
      //
      // The numeric heuristic alone is defeated once the new epoch's event
      // count catches up with the stale cursor. When the consumer also
      // presents the epoch token it minted the cursor under, a mismatch
      // forces the same resync deterministically (DAEMON-001); `detail`
      // lets operators tell the two triggers apart.
      const epochMismatch =
        opts.epoch !== undefined && opts.epoch !== this.epoch;
      const epochReset = epochMismatch || opts.lastEventId >= this.nextId;
      if (epochReset) {
        queue.forcePush({
          v: EVENT_SCHEMA_VERSION,
          type: 'state_resync_required',
          data: {
            reason: 'epoch_reset',
            ...(epochMismatch ? { detail: 'epoch_mismatch' } : {}),
            lastDeliveredId: opts.lastEventId,
            // Ring is typically empty right after a restart; fall back to
            // `nextId` (the first id this epoch will assign) so the field
            // stays meaningful ("fresh sequence starts here").
            earliestAvailableId: this.ring[0]?.event.id ?? this.nextId,
          },
        });
      } else {
        const earliestInRing = this.ring[0]?.event.id;
        if (
          earliestInRing === undefined &&
          opts.lastEventId < this.nextId - 1
        ) {
          queue.forcePush({
            v: EVENT_SCHEMA_VERSION,
            type: 'state_resync_required',
            data: {
              reason: 'seeded_replay_not_in_ring',
              lastDeliveredId: opts.lastEventId,
              earliestAvailableId: this.nextId,
            },
          });
        } else if (
          earliestInRing !== undefined &&
          earliestInRing > opts.lastEventId + 1
        ) {
          queue.forcePush({
            v: EVENT_SCHEMA_VERSION,
            type: 'state_resync_required',
            data: {
              reason: 'ring_evicted',
              lastDeliveredId: opts.lastEventId,
              earliestAvailableId: earliestInRing,
            },
          });
        }
      }
      // After an epoch reset the consumer's cursor belongs to a dead epoch,
      // so every current-epoch event is "new" to it. Filtering replay by the
      // stale `lastEventId` (e.g. 50) would drop the fresh low-id events
      // (1,2,3…) entirely. Replay the whole current ring in that case.
      const replayFrom = epochReset ? 0 : opts.lastEventId;
      // Force-push replay frames so they bypass the per-subscriber size
      // cap. The cap protects against a slow live consumer; replay is
      // already historical and silently dropping it would undermine the
      // `Last-Event-ID` resume contract (the consumer would think they
      // caught up). The bypass is still bounded: `replayBudgetBytes` caps
      // the total serialized bytes one replay burst may materialize
      // (DAEMON-011) — past it the remaining frames are dropped and the
      // consumer is told to recover via loadSession (resync frame below).
      let replayedCount = 0;
      let lastReplayedId: number | undefined;
      let replayBytes = 0;
      let budgetExceededAtId: number | undefined;
      for (const entry of this.ring) {
        const e = this.restoreLatestCommandSnapshot(entry.event);
        // The ring only ever contains live events (publish() always
        // assigns an id before pushing to ring), so `e.id` is never
        // undefined here — but the type system can't see that since
        // BridgeEvent.id is optional for synthetic terminal frames.
        // Guard explicitly to keep narrow typing without runtime cost.
        if (e.id !== undefined && e.id > replayFrom) {
          if (budgetExceededAtId !== undefined) continue;
          // Ring events passed publish's serializability gate, so sizing
          // cannot fail here; `?? 0` keeps the accounting total-ordered
          // if it ever does. Sized lazily per frame — replay is a
          // low-frequency path.
          replayBytes += serializedBridgeEventByteLength(e) ?? 0;
          if (replayBytes > this.replayBudgetBytes && replayedCount > 0) {
            budgetExceededAtId = e.id;
            continue;
          }
          queue.forcePush(e);
          replayedCount += 1;
          lastReplayedId = e.id;
        }
      }
      // Budget exhausted mid-replay: the frames already pushed are the
      // contiguous prefix from `replayFrom + 1`, so the consumer applied
      // them safely — but everything past `budgetExceededAtId` was
      // dropped. Tell the consumer its accumulated state is no longer
      // trustworthy (recover via loadSession), exactly like the
      // ring-eviction path. `replayedCount > 0` above guarantees at least
      // one frame always fits so a single event larger than the budget
      // still resumes (parity with the live byte cap's first-item rule).
      if (budgetExceededAtId !== undefined) {
        queue.forcePush({
          v: EVENT_SCHEMA_VERSION,
          type: 'state_resync_required',
          data: {
            reason: 'replay_budget_exceeded',
            lastDeliveredId: lastReplayedId ?? opts.lastEventId,
            earliestAvailableId: budgetExceededAtId,
          },
        });
      }
      // Emit a `replay_complete` sentinel so consumers can deterministically
      // drop catch-up indicators. Fires both when replay actually
      // delivered frames AND when there was nothing to replay (so the
      // consumer always sees the transition from "catching up" to
      // "live"). Synthetic frame — no `id` so it doesn't burn a slot in
      // the per-session sequence (same pattern as `client_evicted` /
      // `state_resync_required`).
      //
      // Without this sentinel, a consumer attaching via Last-Event-ID
      // has no positive signal that replay drained — they have to
      // heuristically time out the spinner. The state_resync_required
      // path already has its own frame (above); the success path
      // needed parity.
      //
      // `replayedCount` is the actual number of frames force-pushed,
      // counted in the loop above — NOT `lastId - opts.lastEventId`,
      // which would over-count when the ring has holes (state_resync
      // path leaves a gap before the ring's earliest id).
      queue.forcePush({
        v: EVENT_SCHEMA_VERSION,
        type: 'replay_complete',
        data: {
          // Note: `lastReplayedEventId`
          // is the canonical wire name — the old `lastEventId` collided
          // semantically with the SSE protocol's `Last-Event-ID` (envelope
          // `id`) in raw daemon traces. Emit both: `lastReplayedEventId`
          // for current SDKs and `lastEventId` as a deprecated alias so
          // pre-rename consumers keep working (additive, non-breaking).
          ...(lastReplayedId !== undefined
            ? {
                lastReplayedEventId: lastReplayedId,
                lastEventId: lastReplayedId,
              }
            : {}),
          replayedCount,
        },
      });
    }

    let disposed = false;
    const dispose = (notify = true) => {
      if (disposed) return;
      disposed = true;
      const removed = this.subs.delete(sub);
      opts.signal?.removeEventListener('abort', onAbort);
      if (notify && removed && !this.closed && this.subs.size === 0) {
        try {
          this.onLastSubscriberRemoved?.();
        } catch {
          // Diagnostics/teardown callback must not break EventBus disposal.
        }
      }
    };
    sub.dispose = dispose;

    // Abort tears the subscription down immediately, even if the consumer
    // never iterates again — without this the entry would linger in
    // `this.subs` until somebody called `next()`/`return()`. Idempotent
    // through `disposed`, so a double-abort or race with `return()` is
    // safe.
    //
    // `{ drain: false }` so the consumer doesn't keep yielding
    // already-queued events after the abort — the subscribe doc says
    // abort closes the iterator "promptly". Draining first contradicts
    // that contract and adds post-abort work to the SSE route (each
    // drained event ends up serialized over a socket nobody is
    // listening to). The eviction path keeps default (drain=true) so
    // the synthetic `client_evicted` terminal frame still reaches the
    // consumer.
    const onAbort = () => {
      queue.close({ drain: false });
      dispose(true);
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        queue.close({ drain: false });
        dispose(false);
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    return {
      [Symbol.asyncIterator]: (): AsyncIterator<BridgeEvent> => ({
        async next(): Promise<IteratorResult<BridgeEvent>> {
          const r = await queue.next();
          if (r.done) dispose(true);
          return r;
        },
        async return(): Promise<IteratorResult<BridgeEvent>> {
          queue.close();
          dispose(true);
          return { value: undefined as unknown as BridgeEvent, done: true };
        },
      }),
    };
  }

  /**
   * Close and remove live subscriptions tagged with `clientId`. Anonymous
   * subscriptions and other clients' streams are untouched. Callers are
   * expected to re-evaluate session teardown right after, so this does not
   * fire `onLastSubscriberRemoved`.
   */
  closeClientSubscribers(clientId: string): number {
    let closedCount = 0;
    for (const sub of [...this.subs]) {
      if (sub.clientId !== clientId) continue;
      sub.queue.close({ drain: false });
      sub.dispose(false);
      closedCount += 1;
    }
    return closedCount;
  }

  /** Close all live subscribers and prevent further `publish`/`subscribe`. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearOversizedExpiryTimer();
    for (const sub of this.subs) {
      sub.queue.close();
      // Dispose, not just close: `dispose()` also detaches the
      // AbortSignal listener that `subscribe()` registered. Without it a
      // subscriber that never started iterating kept its abort listener
      // (and the queue + sub closures it captures) alive for as long as
      // the caller's signal, long after the bus was gone — the same
      // retention bug the eviction path fixed (see publish()) showing up
      // on the close() path (DAEMON-010). Dispose is idempotent, and
      // mutating `this.subs` mid-iteration is safe for Sets when only
      // deleting the current element.
      sub.dispose(false);
    }
    this.subs.clear();
    this.clearRetention();
    this.compactionEngine?.close();
    if (this.onClose) {
      try {
        this.onClose();
      } catch {
        // Observer callback must not break EventBus close().
      }
    }
  }
}

function emptyAsyncIterable<T>(): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<T> => ({
      async next(): Promise<IteratorResult<T>> {
        return { value: undefined as unknown as T, done: true };
      },
    }),
  };
}

/**
 * Promise-based bounded queue. `push` returns a rejection result (instead of
 * blocking or throwing) when full so callers can decide how to react — the
 * EventBus uses that signal to evict slow subscribers.
 *
 * The caps (`maxSize` and `maxBytes`) apply only to LIVE items pushed via
 * `push()`. Items inserted via `forcePush()` (the `Last-Event-ID` replay
 * path on subscribe, the terminal `client_evicted` frame, and the mid-stream
 * `slow_client_warning` frame) carry a `forced` tag per entry and never
 * count toward either cap. Without this split, a reconnect with a large
 * backlog would force-push ~ringSize entries into `buf`, push `buf.length`
 * past `maxSize`, and the very next live publish would evict the
 * just-resumed subscriber — defeating the resume contract.
 *
 * Previously this class tracked `forcedInBuf` as a count, which was
 * correct only when forced frames stayed contiguous at the FRONT of the
 * buffer (subscribe-time replay). The `slow_client_warning` path
 * force-pushes mid-stream to the BACK of the queue, so the count-based
 * approach drifted: a live shift would decrement `forcedInBuf`, then a
 * later cap check on a live push would under-count the live backlog and
 * warn/evict the client before there were actually `maxSize` live
 * items. The per-entry `forced` tag below is the position-independent
 * fix.
 */
interface BoundedQueueEntry<T> {
  value: T;
  /** True for replay / eviction / slow_client_warning frames (don't count toward caps). */
  forced: boolean;
  bytes: number;
}

type PushResult =
  | {
      ok: true;
      liveSize: number;
      liveBytes: number;
    }
  | {
      ok: false;
      reason: 'queue_overflow';
      liveSize: number;
      liveBytes: number;
    }
  | {
      ok: false;
      reason: 'queue_bytes_overflow';
      liveSize: number;
      liveBytes: number;
      eventBytes: number;
    };

class BoundedAsyncQueue<T> {
  private readonly buf: Array<BoundedQueueEntry<T>> = [];
  private readonly resolvers: Array<(v: IteratorResult<T>) => void> = [];
  private closed = false;
  /**
   * O(1) snapshot of how many LIVE (non-forced) entries are in `buf`.
   * Maintained directly by `push()`/`next()`: any time a forced entry
   * is added or removed `liveCount` is untouched; any time a live entry
   * is added or removed `liveCount` moves with it. Replaces the
   * position-dependent `forcedInBuf` heuristic — `liveCount` is correct
   * no matter where in the queue the forced entries are.
   */
  private liveCount = 0;
  private liveBytes = 0;

  constructor(
    private readonly maxSize: number,
    private readonly maxBytes: number,
  ) {}

  /**
   * Number of LIVE (non-force-pushed) items currently waiting in the
   * buffer. Backpressure decisions in `EventBus.publish()` (the
   * `slow_client_warning` threshold) read this value.
   */
  get size(): number {
    return this.liveCount;
  }

  get bytes(): number {
    return this.liveBytes;
  }

  push(
    value: T,
    getBytes: () => number,
    fallback?: () => { value: T; bytes: number } | undefined,
  ): PushResult {
    if (this.closed) {
      return {
        ok: false,
        reason: 'queue_overflow',
        liveSize: this.liveCount,
        liveBytes: this.liveBytes,
      };
    }
    const r = this.resolvers.shift();
    if (r) {
      r({ value, done: false });
      return {
        ok: true,
        liveSize: this.liveCount,
        liveBytes: this.liveBytes,
      };
    }
    // Cap is on the LIVE backlog only.
    if (this.liveCount >= this.maxSize) {
      return {
        ok: false,
        reason: 'queue_overflow',
        liveSize: this.liveCount,
        liveBytes: this.liveBytes,
      };
    }
    let bytes = getBytes();
    const reduced =
      this.liveCount > 0 && this.liveBytes + bytes > this.maxBytes
        ? fallback?.()
        : undefined;
    if (reduced) {
      value = reduced.value;
      bytes = reduced.bytes;
    }
    // First-item rule: an empty queue admits one over-budget frame
    // without degrading it (parity with the replay path's `replayedCount > 0`
    // guarantee). A subscriber with an empty backlog is keeping up;
    // evicting it buys nothing — the ring keeps the original frame and a
    // resume would replay the identical bytes.
    if (this.liveCount > 0 && this.liveBytes + bytes > this.maxBytes) {
      return {
        ok: false,
        reason: 'queue_bytes_overflow',
        liveSize: this.liveCount,
        liveBytes: this.liveBytes,
        eventBytes: bytes,
      };
    }
    this.buf.push({ value, forced: false, bytes });
    this.liveCount += 1;
    this.liveBytes += bytes;
    return {
      ok: true,
      liveSize: this.liveCount,
      liveBytes: this.liveBytes,
    };
  }

  /** Bypasses the size cap. Used for replay frames, eviction terminal,
   * and slow-client warnings. */
  forcePush(value: T): void {
    if (this.closed) return;
    const r = this.resolvers.shift();
    if (r) {
      r({ value, done: false });
      return;
    }
    this.buf.push({ value, forced: true, bytes: 0 });
  }

  /**
   * Mark the queue closed. By default `next()` continues to drain
   * any items already in `buf` before returning `done: true` —
   * that's what the eviction path relies on (the synthetic
   * `client_evicted` frame is force-pushed THEN close is called,
   * and we want the consumer to see the terminal frame before the
   * iterator unwinds).
   *
   * Pass `{ drain: false }` to drop buffered items immediately
   * (the AbortSignal-driven unsubscribe path uses this — the
   * subscribe docstring says abort should close the iterator
   * promptly, but draining hundreds of queued events first
   * contradicts that and adds post-abort work to the SSE route).
   */
  close(opts: { drain?: boolean } = {}): void {
    if (this.closed) return;
    this.closed = true;
    if (opts.drain === false) {
      // Truncate the buffer so subsequent `next()` calls see the
      // closed sentinel immediately.
      this.buf.length = 0;
      this.liveCount = 0;
      this.liveBytes = 0;
    }
    while (this.resolvers.length > 0) {
      this.resolvers.shift()!({
        value: undefined as unknown as T,
        done: true,
      });
    }
  }

  next(): Promise<IteratorResult<T>> {
    // Length check first — `buf.shift() !== undefined` would mis-handle a
    // queue whose element type legitimately includes `undefined`. The bus
    // never pushes undefined today, but the queue is generic.
    if (this.buf.length > 0) {
      const entry = this.buf.shift() as BoundedQueueEntry<T>;
      if (!entry.forced) {
        this.liveCount -= 1;
        this.liveBytes -= entry.bytes;
      }
      return Promise.resolve({ value: entry.value, done: false });
    }
    if (this.closed) {
      return Promise.resolve({
        value: undefined as unknown as T,
        done: true,
      });
    }
    return new Promise((resolve) => this.resolvers.push(resolve));
  }
}
