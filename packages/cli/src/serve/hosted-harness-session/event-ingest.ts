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
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import { HOSTED_UUID } from '../hosted-file-history.js';
import { eventEnvelope } from './observation-routes.js';
import { error, identity, object } from './session-http.js';
import type { HostedSession } from './session-state.js';

const MAX_EVENTS = 64;
const NOT_READY_LIMIT_MS = 60_000;
const DEFAULT_RENEW_AFTER_MS = 20_000;
const DEFAULT_INTERVAL_MS = 250;
const RETRY_CAP_MS = 5_000;

/** Pushes one admitted Turn's committed envelopes to the control plane. */
export interface HostedEventIngest {
  /** Triggers an immediate push if idle, or right after an in-flight push succeeds. */
  wake(): void;
  /** Stops pushing and waits for a request in flight. */
  pause(): Promise<void>;
  /** Drains committed events after pause and before sealing the writer. */
  flush(): Promise<void>;
  /** After a clean seal: posts the remaining tail with the park marker. */
  park(): Promise<void>;
  stop(): void;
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
  let renewAfterMs = DEFAULT_RENEW_AFTER_MS;
  // The dispatcher just granted the lease; wait one renewal interval before
  // sending an empty heartbeat so it does not race the 202 admission reply.
  let lastSentAt = Date.now();
  let notReadySince: number | undefined;
  let endRefusedThrough: number | undefined;
  let retryDelayMs = intervalMs;
  let backingOff = false;
  let wakePending = false;
  let stopped = false;
  let paused = false;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (delayMs: number): void => {
    if (stopped || paused) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, delayMs);
    timer.unref();
  };

  const finish = (): void => {
    stopped = true;
    wakePending = false;
    clearTimeout(timer);
    timer = undefined;
    session.streams.delete(stop);
    if (session.eventIngests?.get(promptId) === handle)
      session.eventIngests.delete(promptId);
  };
  const stop = (): void => finish();

  const batch = async (): Promise<{ events: unknown[]; through: number }> => {
    const events: unknown[] = [];
    let through = cursor;
    for (const event of await authority.readCommittedEvents({
      afterSequence: cursor,
      limit: MAX_EVENTS,
    })) {
      events.push(await eventEnvelope(session, event));
      through = event.sequence;
    }
    return { events, through };
  };

  const send = async (request: ManagedEventIngestRequest): Promise<boolean> => {
    try {
      const receipt = await stores.ingestEvents(request);
      notReadySince = undefined;
      endRefusedThrough = undefined;
      lastSentAt = Date.now();
      cursor = receipt.cursor;
      renewAfterMs = receipt.leaseRenewAfterMillis;
      if (receipt.terminal || request.end !== undefined) finish();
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
            return repeatedAtSameSequence;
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
      finish();
      return false;
    }
  };

  // The control plane's recovery probe, evaluated where its evidence lives.
  const recoveryBlocked = (): boolean =>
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
      const { events, through } = await batch();
      const blocked =
        through === authority.committedSequence && recoveryBlocked();
      if (
        events.length === 0 &&
        !blocked &&
        Date.now() - lastSentAt < renewAfterMs
      ) {
        backingOff = false;
        retryDelayMs = intervalMs;
        return;
      }
      const backoff = await send({
        eventEpoch: epoch,
        turnId,
        promptId,
        afterSequence: cursor,
        throughSequence: through,
        events,
        ...(blocked ? { end: 'recovery_blocked' as const } : {}),
      });
      if (backoff) {
        failed = true;
        backingOff = true;
        nextDelayMs = retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 2, retryCapMs);
      } else {
        backingOff = false;
        retryDelayMs = intervalMs;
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
        while (!stopped && cursor < authority.committedSequence) {
          const before = cursor;
          const { events, through } = await batch();
          if (events.length === 0) return;
          await send({
            eventEpoch: epoch,
            turnId,
            promptId,
            afterSequence: before,
            throughSequence: through,
            events,
          });
          if (cursor <= before) return;
        }
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} event ingest flush failed: ${String(cause)}`,
        );
      }
    },
    async park() {
      await handle.pause();
      if (stopped) return;
      try {
        const { events, through } = await batch();
        if (through === authority.committedSequence)
          await send({
            eventEpoch: epoch,
            turnId,
            promptId,
            afterSequence: cursor,
            throughSequence: through,
            events,
            end: 'parked',
          });
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} park marker failed: ${String(cause)}`,
        );
      } finally {
        finish();
      }
    },
    stop,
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
    if ((afterSequence as number) > session.managed.authority.committedSequence)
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
