/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from './types.js';
import type {
  DaemonTransport,
  DaemonTransportFetchOptions,
  DaemonTransportSubscribeOptions,
} from './DaemonTransport.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import { DaemonTransportClosedError } from './DaemonTransport.js';
import {
  DEFAULT_SSE_READ_IDLE_TIMEOUT_MS,
  normalizeSseReadIdleTimeoutMs,
  parseSseStream,
} from './sse.js';
import {
  SSE_CATCH_UP_RETRY_DELAY_MS,
  getSseBudgetRegistry,
  type SseCatchUpCursor,
} from './SseBudget.js';
import { composeAbortSignals } from './abortSignals.js';
import {
  assertEventStream,
  createRestSseMultiplexer,
  SseMultiplexUnavailableError,
  startConnectTimer,
  toHttpError,
  type RestSseMultiplexer,
  type RestSseMultiplexerOptions,
} from './sse-multiplexer.js';

// Keep in sync with the daemon route's predecessor-query validator.
const SSE_STREAM_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Default REST+SSE transport. Delegates `fetch()` to the underlying
 * `_fetch` callable and implements `subscribeEvents()` by opening an
 * SSE connection to `GET /session/:id/events`.
 *
 * This is the transport `DaemonClient` uses when no explicit transport
 * is provided — it exactly reproduces the pre-abstraction behavior.
 */
export class RestSseTransport implements DaemonTransport {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly _fetch: typeof globalThis.fetch;
  private readonly activeSseRequests = new Set<AbortController>();
  private readonly multiplexerOptions?: RestSseMultiplexerOptions;
  private readonly multiplexers = new Map<number, RestSseMultiplexer>();
  private multiplexEnabled = false;
  private _disposed = false;

  readonly type = 'rest' as const;
  readonly supportsReplay = true;
  readonly restFetch: typeof globalThis.fetch;

  constructor(
    baseUrl: string,
    token: string | undefined,
    fetchFn: typeof globalThis.fetch,
    multiplexerOptions?: RestSseMultiplexerOptions,
  ) {
    this.baseUrl = baseUrl;
    this.token = token;
    this._fetch = fetchFn;
    this.restFetch = fetchFn;
    this.multiplexerOptions = multiplexerOptions;
  }

  private getMultiplexer(readIdleTimeoutMs: number): RestSseMultiplexer {
    let mux = this.multiplexers.get(readIdleTimeoutMs);
    if (!mux) {
      const created = createRestSseMultiplexer(
        this.baseUrl,
        this.token,
        this._fetch,
        {
          ...this.multiplexerOptions,
          sseReadIdleTimeoutMs: readIdleTimeoutMs,
          onIdleClose: () => {
            if (this.multiplexers.get(readIdleTimeoutMs) === created) {
              this.multiplexers.delete(readIdleTimeoutMs);
            }
            this.multiplexerOptions?.onIdleClose?.();
          },
        },
      );
      this.multiplexers.set(readIdleTimeoutMs, created);
      mux = created;
    }
    return mux;
  }

  setMultiplexEnabled(enabled: boolean): void {
    this.multiplexEnabled = enabled;
    if (enabled) {
      for (const mux of this.multiplexers.values()) {
        mux.resetAvailability();
      }
    } else {
      for (const mux of this.multiplexers.values()) {
        mux.closeStream();
      }
    }
  }

  get connected(): boolean {
    return !this._disposed;
  }

  async fetch(
    url: string,
    init: RequestInit,
    _opts?: DaemonTransportFetchOptions,
  ): Promise<Response> {
    if (this._disposed) {
      throw new DaemonTransportClosedError();
    }
    return this._fetch(url, init);
  }

  /**
   * Open an SSE stream for the given session. Mirrors the inline
   * logic that previously lived in `DaemonClient.subscribeEvents`:
   *   - connect-phase timeout via AbortController
   *   - `Last-Event-ID` header
   *   - `?maxQueued=N` query param
   *   - content-type validation
   *   - delegation to `parseSseStream`
   */
  async *subscribeEvents(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    if (this._disposed) {
      throw new DaemonTransportClosedError();
    }

    const defaultIdleTimeoutMs = normalizeSseReadIdleTimeoutMs(
      this.multiplexerOptions?.sseReadIdleTimeoutMs,
      DEFAULT_SSE_READ_IDLE_TIMEOUT_MS,
    );
    const readIdleTimeoutMs = normalizeSseReadIdleTimeoutMs(
      opts.sseReadIdleTimeoutMs,
      defaultIdleTimeoutMs,
    );

    const hasWorkspaceSelector =
      typeof opts.workspaceCwd === 'string' &&
      opts.workspaceCwd.trim().length > 0;
    let degradedMux: RestSseMultiplexer | undefined;
    // Isolate distinct watchdog timeout policies onto separate multiplexed
    // connections rather than falling back to per-session GET /events, which
    // lacks the `workspace` selector supported by multiplex subscription POSTs.
    // Scope transient unavailability strictly to the failing bucket's mux so
    // one bucket's connect failure never strips workspace routing from healthy
    // buckets, and refuse legacy fallback entirely whenever an explicit
    // `workspaceCwd` selector must be preserved.
    if (this.multiplexEnabled) {
      const mux = this.getMultiplexer(readIdleTimeoutMs);
      if (!mux.isUnavailable) {
        try {
          yield* mux.subscribe(sessionId, opts);
          return;
        } catch (err) {
          if (!(err instanceof SseMultiplexUnavailableError)) {
            throw err;
          }
          if (hasWorkspaceSelector) {
            mux.resetAvailability();
            throw err;
          }
          degradedMux = mux;
        }
      } else if (hasWorkspaceSelector) {
        throw new SseMultiplexUnavailableError();
      }
    }

    // Request-lifetime controller. It drives the connect-phase timeout
    // (request → headers received) AND owns teardown of the long-lived
    // SSE body: aborting it in the `finally` below releases the
    // underlying fetch/TCP connection when the consumer exits the
    // iterator for any reason (break, return, throw, or normal end),
    // even when no caller signal was supplied. Without this,
    // `reader.cancel()` alone does not reliably close the connection on
    // some runtimes (e.g. Bun), leaking the daemon-side EventBus
    // subscriber. It is also tracked in `activeSseRequests` so
    // `dispose()` can abort in-flight subscriptions. The SSE body must
    // NOT be timed out, so the connect timer only fires before headers
    // arrive.
    const requestCtrl = new AbortController();
    this.activeSseRequests.add(requestCtrl);

    // Every subscription owns a live-stream budget slot (see
    // SseBudget.ts). The key is created before the try so the finally
    // below can release the slot even when the live fetch itself
    // throws. It is unique per (session, connection) via the registry
    // sequence.
    const budget = getSseBudgetRegistry();
    const budgetKey = `${sessionId}#${budget.seq++}`;
    // The SDK's internal turn-await subscription (DaemonClient's
    // blocking prompt path) opts out of the budget: it is temporary
    // (one turn) and must never be parked in catch-up — its consumer
    // rejects the moment the stream ends, so a demotion would
    // surface as a prompt failure while the daemon is still
    // generating. Created before the try so the finally below can
    // skip the release for exempt subscriptions.
    const budgetExempt = opts.budgetExempt === true;

    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (this.token) {
        headers['Authorization'] = `Bearer ${this.token}`;
      }
      if (opts.clientId) {
        headers['X-Qwen-Client-Id'] = opts.clientId;
      }
      if (opts.lastEventId !== undefined) {
        headers['Last-Event-ID'] = String(opts.lastEventId);
        // Pair the resume cursor with the epoch of the bus that produced
        // it so a restarted daemon (new epoch) forces a resync instead of
        // resuming from a stale cursor (DAEMON-001). Meaningless without
        // a cursor, hence nested.
        if (opts.epoch !== undefined) {
          headers['X-Qwen-Event-Epoch'] = opts.epoch;
        }
      }

      const fetchSignal = opts.signal
        ? composeAbortSignals([opts.signal, requestCtrl.signal])
        : requestCtrl.signal;

      // Build the SSE URL with optional subscription diagnostics.
      let url = `${this.baseUrl}/session/${encodeURIComponent(sessionId)}/events`;
      const query = new URLSearchParams();
      if (opts.maxQueued !== undefined) {
        query.set('maxQueued', String(opts.maxQueued));
      }
      if (opts.sseConnectReason !== undefined) {
        query.set('connectReason', opts.sseConnectReason);
      }
      if (opts.previousSseStreamId !== undefined) {
        query.set('previousStreamId', opts.previousSseStreamId);
      }
      const queryString = query.toString();
      if (queryString) {
        url += `?${queryString}`;
      }

      // Live-stream budget (see SseBudget.ts): at most `budget.max`
      // concurrent live SSE streams per context, so 4-5 split-view
      // panes cannot saturate the browser's per-origin HTTP/1.1
      // connection pool (QwenLM/qwen-code#13908). A subscription that
      // cannot take a slot does catch-up cycles instead of opening a
      // live connection — serialized replay requests with the running
      // cursor — until a slot frees up. Consumers dedupe by event id,
      // so replayed frames are idempotent. The focused pane has
      // priority over the least-recently active background holder.
      //
      // A host whose path to the daemon cannot carry Last-Event-ID
      // end-to-end (a cross-origin proxy that strips the header) opts
      // out with `replayAvailable: false`: the daemon would read a
      // cursorless catch-up as a fresh live-only subscription, and a
      // pane parked in catch-up would lose every event emitted between
      // cycles. Such subscriptions stay continuous instead.
      const replayAvailable = opts.replayAvailable !== false;
      const catchUpCursor: SseCatchUpCursor = { value: opts.lastEventId };
      let demoted = false;
      // One-shot stream readiness: a demoted subscription signals
      // readiness after its first completed catch-up cycle, so
      // `waitForEventStream` (and the pane's submission path) does not
      // outlive the 30 s timeout while the pane is parked — an empty
      // replay never delivers an event, and the live callbacks would
      // otherwise never fire.
      let streamReadyFired = false;
      const fireStreamReady = (streamId?: string) => {
        if (streamReadyFired) {
          if (streamId) opts.onSseStreamAccepted?.(streamId);
          return;
        }
        streamReadyFired = true;
        // A ready callback may synchronously start a new subscription.
        // Let it retry mux after either a live or a replay handshake.
        if (degradedMux) degradedMux.resetAvailability();
        opts.onSseStreamAccepted?.(streamId);
        opts.onEventStreamReady?.();
      };
      // Pair the resume cursor with the daemon's current bus epoch on
      // every subsequent request (DAEMON-001): without the write-back,
      // a daemon restart during a demotion would force a whole-ring
      // replay — and a `state_resync_required` — on every catch-up
      // cycle.
      const noteEpoch = (epoch: string) => {
        headers['X-Qwen-Event-Epoch'] = epoch;
        opts.onEpoch?.(epoch);
      };
      // The demotion period's FIRST replay boundary is forwarded to
      // the consumer: it leaves replay mode (initial config read, turn
      // settlements) as soon as the pane has caught up once. Later
      // boundaries stay swallowed — forwarding them would make every
      // catch-up cycle look like a live reconnect (a turn-index REST
      // refresh and an assistant-block split per demoted cycle).
      let catchUpBoundaryForwarded = false;
      for (;;) {
        if (fetchSignal.aborted) return;
        if (budgetExempt || !replayAvailable) break;
        const focused = budget.focus === null || budget.focus === sessionId;
        if (
          budget.acquire(
            budgetKey,
            sessionId,
            focused,
            requestCtrl,
            opts.subscriberId,
          )
        ) {
          break;
        }
        demoted = true;
        const releaseCycle = budget.startCycle();
        if (!releaseCycle) {
          // Another subscription is catching up: wait a beat and
          // probe again.
          await budget.wait(SSE_CATCH_UP_RETRY_DELAY_MS, fetchSignal);
          continue;
        }
        // The cycle lock is held until the replay response closes —
        // the catchUp generator's own finally aborts the per-cycle
        // controller and cancels the body — so a second over-budget
        // pane cannot open a request while this one's body is still
        // open. The body is wall-clock bounded by the frame window
        // regardless of consumer pacing, so a paused consumer cannot
        // hold the lock (and the pool) past that deadline.
        try {
          for await (const event of budget.catchUp(
            this._fetch,
            url,
            headers,
            fetchSignal,
            catchUpCursor,
            noteEpoch,
            releaseCycle,
          )) {
            if (event && event.type === 'replay_complete') {
              fireStreamReady();
              if (catchUpBoundaryForwarded) continue;
              catchUpBoundaryForwarded = true;
            }
            yield event;
          }
          fireStreamReady(undefined);
        } catch (error) {
          if (fetchSignal.aborted) return;
          // Rate limiting and transient failures retry after releasing
          // the cycle. Other client errors must reach the provider.
          if (
            error instanceof DaemonHttpError &&
            error.status < 500 &&
            error.status !== 429
          ) {
            throw error;
          }
        } finally {
          releaseCycle();
        }
        await budget.wait(SSE_CATCH_UP_RETRY_DELAY_MS, fetchSignal);
      }
      // A demoted subscription resumes from the furthest id its
      // catch-up cycles delivered. A cursorless promotion sends
      // `Last-Event-ID: 0` on purpose: a missing header makes the
      // daemon open a live-only stream, which would drop every event
      // emitted between the last catch-up cycle and the live
      // handshake — the one reconnect-shaped refresh is the accepted
      // cost of resuming from the ring start. A never-demoted
      // subscription keeps the headers set above (a caller cursor or
      // no header at all).
      if (demoted) {
        headers['Last-Event-ID'] = String(catchUpCursor.value ?? 0);
      }

      // Connect-phase timeout (request → headers received). The SSE
      // body itself is long-lived and must NOT be timed out.
      const connectTimer = startConnectTimer(
        requestCtrl,
        opts.connectTimeoutMs,
      );

      let res: Response;
      let sseBody: ReadableStream<Uint8Array>;
      try {
        try {
          res = await this._fetch(url, { headers, signal: fetchSignal });
        } finally {
          if (connectTimer !== undefined) clearTimeout(connectTimer);
        }

        if (!res.ok) {
          throw await toHttpError(res, 'GET /session/:id/events');
        }

        sseBody = await assertEventStream(res, 'GET /session/:id/events');
      } finally {
        // Release the degraded bucket's temporary unavailable mark as soon as
        // the fallback handshake settles (success, HTTP error, framing error,
        // or abort) so no bucket is ever stranded off multiplexing.
        degradedMux?.resetAvailability();
      }

      // Learn the daemon's current bus epoch so the caller can pair it
      // with its resume cursor on the next reconnect (DAEMON-001).
      const responseEpoch = res.headers.get('x-qwen-event-epoch');
      if (responseEpoch) {
        noteEpoch(responseEpoch);
      }

      const responseStreamId = res.headers.get('x-qwen-sse-stream-id');
      fireStreamReady(
        responseStreamId && SSE_STREAM_ID_RE.test(responseStreamId)
          ? responseStreamId.toLowerCase()
          : undefined,
      );

      for await (const event of parseSseStream(sseBody, fetchSignal, {
        readIdleTimeoutMs,
        onActivity: opts.onActivity,
      })) {
        // Keep the LRU ordering honest: a pane that is actively
        // delivering frames is the last one the budget evicts.
        if (!budgetExempt) budget.touch(budgetKey);
        yield event;
      }
    } finally {
      if (!budgetExempt) budget.release(budgetKey);
      requestCtrl.abort();
      this.activeSseRequests.delete(requestCtrl);
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    for (const mux of this.multiplexers.values()) {
      mux.dispose();
    }
    this.multiplexers.clear();
    for (const requestCtrl of this.activeSseRequests) {
      requestCtrl.abort();
    }
    this.activeSseRequests.clear();
  }
}
