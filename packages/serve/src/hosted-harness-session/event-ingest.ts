/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
  type ManagedEventIngestRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { Application } from 'express';
import { writeStderrLineSafe } from '../support/utils/stdioHelpers.js';
import type {
  HostedEphemeralDelta,
  HostedPromptDeltaBuffer,
} from '../hosted-ephemeral-deltas.js';
import { HOSTED_UUID } from '../hosted-file-history.js';
import { eventEnvelope } from './observation-routes.js';
import { error, identity, object } from './session-http.js';
import type { HostedSession } from './session-state.js';

const MAX_EVENTS = 64;
const NOT_READY_LIMIT_MS = 60_000;
const DEFAULT_RENEW_AFTER_MS = 20_000;
const DEFAULT_INTERVAL_MS = 250;
const RETRY_CAP_MS = 5_000;

function isCursorOnlyEnvelope(envelope: unknown): boolean {
  if (!envelope || typeof envelope !== 'object') return false;
  const record = envelope as {
    type?: unknown;
    data?: unknown;
    _meta?: unknown;
  };
  if (record.type !== 'managed_journal_event') return false;
  if (record._meta !== undefined) return false;
  if (record.data && typeof record.data === 'object') {
    return (record.data as { update?: unknown }).update === undefined;
  }
  return true;
}

/** Pushes one admitted Turn's committed envelopes to the control plane. */
export interface HostedEventIngest {
  /** Triggers an immediate push if idle, or right after an in-flight push succeeds. */
  wake(): void;
  /** Stops pushing and waits for a request in flight. */
  pause(): Promise<void>;
  /** Drains committed events after pause and before sealing the writer. */
  flush(): Promise<void>;
  /** After a clean seal: posts the remaining tail with the end marker. */
  park(end?: 'parked' | 'handed_over'): Promise<void>;
  stop(): void;
  /** Pushes the rest of the Turn from a Session that replaced this one. */
  continueIn(session: HostedSession): void;
}

export function startHostedEventIngest(options: {
  readonly session: HostedSession;
  readonly sessionId: string;
  readonly epoch: string;
  readonly promptId: string;
  readonly turnId: string;
  readonly afterSequence: number;
  readonly intervalMs?: number;
}): HostedEventIngest {
  const { session, sessionId, epoch, promptId, turnId } = options;
  const stores = session.stores!;
  const authority = session.managed.authority;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const retryCapMs = Math.max(intervalMs, RETRY_CAP_MS);
  let cursor = options.afterSequence;
  let deltaCursor = 0;
  let renewAfterMs = DEFAULT_RENEW_AFTER_MS;
  // The dispatcher just granted the lease; wait one renewal interval before
  // sending an empty heartbeat so it does not race the 202 admission reply.
  let lastSentAt = Date.now();
  let notReadySince: number | undefined;
  let cancelling = false;
  let endRefusedThrough: number | undefined;
  let retryDelayMs = intervalMs;
  let backingOff = false;
  let wakePending = false;
  let stopped = false;
  let paused = false;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const builtEnvelopes = new Map<
    number,
    Awaited<ReturnType<typeof eventEnvelope>>
  >();
  let cacheBuffer: HostedPromptDeltaBuffer | undefined;
  let cacheAbandoned = false;
  let cacheEphemeralIngest = false;

  const deltaBuffer = () => session.ephemeralDeltas?.get(promptId);
  deltaBuffer()?.ack(0, cursor);

  const syncEnvelopeCache = (): void => {
    const buffer = deltaBuffer();
    const abandoned = buffer?.isAbandoned ?? false;
    const ephemeralIngest = stores.supportsEphemeralTextDeltas?.() === true;
    if (
      buffer !== cacheBuffer ||
      abandoned !== cacheAbandoned ||
      ephemeralIngest !== cacheEphemeralIngest
    ) {
      builtEnvelopes.clear();
      cacheBuffer = buffer;
      cacheAbandoned = abandoned;
      cacheEphemeralIngest = ephemeralIngest;
    }
  };

  const pruneBuiltEnvelopes = (through: number): void => {
    for (const seq of builtEnvelopes.keys()) {
      if (seq <= through) builtEnvelopes.delete(seq);
    }
  };

  const schedule = (delayMs: number): void => {
    if (stopped || paused) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, delayMs);
    timer.unref();
  };

  const finish = (dropDeltas = false): void => {
    stopped = true;
    wakePending = false;
    clearTimeout(timer);
    timer = undefined;
    builtEnvelopes.clear();
    session.streams.delete(stop);
    if (session.eventIngests?.get(promptId) === handle)
      session.eventIngests.delete(promptId);
    if (dropDeltas) {
      session.ephemeralDeltas?.get(promptId)?.close();
      session.ephemeralDeltas?.delete(promptId);
    }
  };
  const stop = (): void => finish();

  const ephemeralEnvelope = (
    delta: HostedEphemeralDelta,
  ): Record<string, unknown> => ({
    v: 1,
    id: delta.anchorSequence,
    deltaSeq: delta.deltaSeq,
    messageId: delta.messageId,
    type: 'session_update',
    promptId,
    data: {
      sessionId,
      update: delta.toolUpdate ?? {
        sessionUpdate:
          delta.kind === 'thought'
            ? 'agent_thought_chunk'
            : 'agent_message_chunk',
        content: {
          type: 'text',
          text: delta.text,
        },
      },
    },
  });

  const batch = async (): Promise<{
    events: unknown[];
    through: number;
    sentDeltaThrough: number;
    hasMore: boolean;
  }> => {
    const events: unknown[] = [];
    let through = cursor;
    let sentDeltaThrough = deltaCursor;
    syncEnvelopeCache();
    const buffer = deltaBuffer();
    const pendingDeltas = buffer?.unacknowledged(deltaCursor, cursor) ?? [];
    let deltaIndex = 0;
    while (
      deltaIndex < pendingDeltas.length &&
      pendingDeltas[deltaIndex]!.anchorSequence <= cursor
    ) {
      if (events.length >= MAX_EVENTS) {
        return { events, through, sentDeltaThrough, hasMore: true };
      }
      const delta = pendingDeltas[deltaIndex++]!;
      events.push(ephemeralEnvelope(delta));
      sentDeltaThrough = delta.deltaSeq;
    }
    const committed = await authority.readCommittedEvents({
      afterSequence: cursor,
      limit: MAX_EVENTS,
    });
    for (const event of committed) {
      if (events.length >= MAX_EVENTS) {
        return { events, through, sentDeltaThrough, hasMore: true };
      }
      let envelope = builtEnvelopes.get(event.sequence);
      if (envelope === undefined) {
        const snapshotBuffer = cacheBuffer;
        const snapshotAbandoned = cacheAbandoned;
        const snapshotEphemeralIngest = cacheEphemeralIngest;
        envelope = await eventEnvelope(session, event, true);
        const currentBuffer = deltaBuffer();
        if (
          !stopped &&
          currentBuffer === snapshotBuffer &&
          (currentBuffer?.isAbandoned ?? false) === snapshotAbandoned &&
          (stores.supportsEphemeralTextDeltas?.() === true) ===
            snapshotEphemeralIngest
        ) {
          builtEnvelopes.set(event.sequence, envelope);
        }
      }
      events.push(envelope);
      through = event.sequence;
      while (
        deltaIndex < pendingDeltas.length &&
        pendingDeltas[deltaIndex]!.anchorSequence <= through
      ) {
        if (events.length >= MAX_EVENTS) {
          return { events, through, sentDeltaThrough, hasMore: true };
        }
        const delta = pendingDeltas[deltaIndex++]!;
        events.push(ephemeralEnvelope(delta));
        sentDeltaThrough = delta.deltaSeq;
      }
    }
    const hasMore =
      deltaIndex < pendingDeltas.length ||
      through < authority.committedSequence ||
      (buffer?.hasUnacknowledged(sentDeltaThrough, through) ?? false);
    return { events, through, sentDeltaThrough, hasMore };
  };

  const send = async (
    request: ManagedEventIngestRequest,
    sentDeltaThrough: number,
  ): Promise<boolean> => {
    deltaBuffer()?.markSentThrough(sentDeltaThrough);
    try {
      const receipt = await stores.ingestEvents(request);
      notReadySince = undefined;
      endRefusedThrough = undefined;
      lastSentAt = Date.now();
      cursor = receipt.cursor;
      pruneBuiltEnvelopes(cursor);
      const acknowledgedDelta = receipt.deltaCursor ?? sentDeltaThrough;
      if (acknowledgedDelta > deltaCursor) deltaCursor = acknowledgedDelta;
      deltaBuffer()?.ack(deltaCursor, cursor);
      renewAfterMs = receipt.leaseRenewAfterMillis;
      if (receipt.terminal || request.end !== undefined)
        finish(receipt.terminal);
      return false;
    } catch (cause) {
      if (cause instanceof ManagedSessionStoreTransportError) return true;
      if (cause instanceof ManagedSessionStoreHttpError) {
        const reported = cause.details?.['cursor'];
        if (
          cause.remoteCode === 'managed_event_ingest_cursor_mismatch' &&
          typeof reported === 'number'
        ) {
          notReadySince = undefined;
          cursor = reported;
          builtEnvelopes.clear();
          const reportedDelta = cause.details?.['deltaCursor'];
          if (typeof reportedDelta === 'number')
            deltaCursor = Math.max(deltaCursor, reportedDelta);
          deltaBuffer()?.ack(deltaCursor, cursor);
          return false;
        }
        if (cause.remoteCode === 'managed_event_ingest_not_ready') {
          notReadySince ??= Date.now();
          if (Date.now() - notReadySince < NOT_READY_LIMIT_MS) return true;
        } else if (cause.status >= 500 || cause.contentionExhausted) {
          return true;
        } else if (
          request.end === 'recovery_blocked' &&
          cause.remoteCode === 'managed_event_ingest_end_refused'
        ) {
          const reason = cause.details?.['reason'];
          const repeatedAtSameSequence =
            endRefusedThrough === request.throughSequence;
          if (reason === 'journal_behind') {
            notReadySince = undefined;
            endRefusedThrough = request.throughSequence;
            // A commit that had no answer may have landed. A blocked Turn has
            // no later write that would find out.
            await authority.settlePendingAppend().catch(() => undefined);
            return repeatedAtSameSequence;
          }
          if (
            reason === 'turn_state_unsupported' &&
            cause.details?.['turnStatus'] === 'CANCELLING'
          ) {
            // The cancelled result still has to reach the control plane.
            cancelling = true;
            notReadySince = undefined;
            return false;
          }
          if (reason !== 'turn_state_unsupported' && !repeatedAtSameSequence) {
            notReadySince = undefined;
            endRefusedThrough = request.throughSequence;
            return false;
          }
        }
      }
      const details =
        cause instanceof ManagedSessionStoreHttpError
          ? cause.details
          : undefined;
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${sessionId} stopped event ingest for ${promptId}: ${String(cause)}${details ? ` (${JSON.stringify(details)})` : ''}`,
      );
      deltaBuffer()?.abandon();
      finish();
      return false;
    }
  };

  // The control plane's recovery probe, evaluated where its evidence lives.
  const recoveryBlocked = (): boolean =>
    !cancelling &&
    session.active === undefined &&
    session.recoveredTurn === undefined &&
    (session.blocked ||
      (session.mcp?.recoveryBlocked ?? false) ||
      (session.hooks?.hasPendingOperations ?? false));

  const tick = async (): Promise<void> => {
    if (stopped || paused || inFlight) return;
    wakePending = false;
    let nextDelayMs = intervalMs;
    let failed = false;
    inFlight = (async () => {
      const { events, through, sentDeltaThrough, hasMore } = await batch();
      const blocked =
        !hasMore &&
        through === authority.committedSequence &&
        recoveryBlocked();
      const hasPublic = events.some((event) => !isCursorOnlyEnvelope(event));
      if (
        !hasPublic &&
        events.length < MAX_EVENTS &&
        !blocked &&
        Date.now() - lastSentAt < renewAfterMs
      ) {
        backingOff = false;
        retryDelayMs = intervalMs;
        return;
      }
      const beforeCursor = cursor;
      const beforeDelta = deltaCursor;
      const backoff = await send(
        {
          eventEpoch: epoch,
          turnId,
          promptId,
          afterSequence: cursor,
          throughSequence: through,
          events,
          ...(blocked ? { end: 'recovery_blocked' as const } : {}),
        },
        sentDeltaThrough,
      );
      if (backoff) {
        failed = true;
        backingOff = true;
        nextDelayMs = retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 2, retryCapMs);
      } else {
        backingOff = false;
        retryDelayMs = intervalMs;
        if (hasMore && (cursor > beforeCursor || deltaCursor > beforeDelta)) {
          nextDelayMs = 0;
        }
      }
    })()
      .catch((cause: unknown) => {
        failed = true;
        backingOff = true;
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} event ingest failed: ${String(cause)}`,
        );
      })
      .finally(() => {
        inFlight = undefined;
        const immediate = wakePending && !failed;
        wakePending = false;
        schedule(immediate ? 0 : nextDelayMs);
      });
    await inFlight;
  };

  const handle: HostedEventIngest = {
    wake() {
      if (stopped || paused) return;
      if (inFlight) {
        wakePending = true;
        return;
      }
      if (backingOff) return;
      clearTimeout(timer);
      timer = undefined;
      void tick();
    },
    async pause() {
      paused = true;
      wakePending = false;
      clearTimeout(timer);
      timer = undefined;
      await inFlight;
    },
    async flush() {
      try {
        while (
          !stopped &&
          (cursor < authority.committedSequence ||
            (deltaBuffer()?.hasUnacknowledged(deltaCursor, cursor) ?? false))
        ) {
          const before = cursor;
          const beforeDelta = deltaCursor;
          const { events, through, sentDeltaThrough } = await batch();
          if (events.length === 0) return;
          await send(
            {
              eventEpoch: epoch,
              turnId,
              promptId,
              afterSequence: before,
              throughSequence: through,
              events,
            },
            sentDeltaThrough,
          );
          if (cursor <= before && deltaCursor <= beforeDelta) return;
        }
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} event ingest flush failed: ${String(cause)}`,
        );
      }
    },
    async park(end = 'parked') {
      await handle.pause();
      if (stopped) return;
      try {
        while (!stopped) {
          const before = cursor;
          const beforeDelta = deltaCursor;
          const { events, through, sentDeltaThrough, hasMore } = await batch();
          if (!hasMore) {
            if (through === authority.committedSequence)
              await send(
                {
                  eventEpoch: epoch,
                  turnId,
                  promptId,
                  afterSequence: cursor,
                  throughSequence: through,
                  events,
                  end,
                },
                sentDeltaThrough,
              );
            break;
          }
          await send(
            {
              eventEpoch: epoch,
              turnId,
              promptId,
              afterSequence: before,
              throughSequence: through,
              events,
            },
            sentDeltaThrough,
          );
          if (cursor <= before && deltaCursor <= beforeDelta) break;
        }
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} park marker failed: ${String(cause)}`,
        );
      } finally {
        finish();
      }
    },
    stop,
    continueIn(next) {
      startHostedEventIngest({
        ...options,
        session: next,
        afterSequence: cursor,
      });
    },
  };

  session.eventIngests?.get(promptId)?.stop();
  session.eventIngests ??= new Map();
  session.eventIngests.set(promptId, handle);
  session.streams.add(stop);
  void tick();
  return handle;
}

/**
 * Where the control plane would open an event stream for a Session it reaches
 * only through this Harness's work poll, it hands the Turn's dispatch lease to
 * this Harness first and asks it to push from the consumed cursor instead.
 */
export function registerHostedEventPushRoute(
  app: Application,
  sessions: Map<string, HostedSession>,
  epoch: string,
): void {
  app.post('/session/:id/events/push', (req, res) => {
    const unattached = req.get('X-Qwen-Client-Id') === undefined;
    const session = identity(req, sessions, unattached);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const body = object(req.body);
    const turnId = body?.['turnId'];
    const promptId = body?.['promptId'];
    const afterSequence = body?.['afterSequence'];
    if (
      typeof turnId !== 'string' ||
      turnId.length === 0 ||
      turnId.length > 64 ||
      typeof promptId !== 'string' ||
      !HOSTED_UUID.test(promptId) ||
      typeof body?.['eventEpoch'] !== 'string' ||
      !Number.isSafeInteger(afterSequence) ||
      (afterSequence as number) < 0
    )
      return error(res, 400, 'invalid_hosted_event_delivery');
    if (body['eventEpoch'] !== epoch)
      return error(res, 409, 'hosted_event_epoch_mismatch');
    const maxCursor =
      session.managed.authority.observedSequenceHighWater ??
      session.managed.authority.committedSequence;
    if ((afterSequence as number) > maxCursor)
      return error(res, 400, 'invalid_event_cursor');
    if (!session.stores)
      return error(res, 409, 'hosted_event_ingest_unavailable');
    startHostedEventIngest({
      session,
      sessionId: req.params['id'],
      epoch,
      promptId,
      turnId,
      afterSequence: afterSequence as number,
    });
    res.status(202).json({ accepted: true, promptId });
  });
}
