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
import { composeAbortSignals } from './acpTransportUtils.js';
import { DaemonTransportClosedError } from './DaemonTransport.js';
import {
  DEFAULT_SSE_READ_IDLE_TIMEOUT_MS,
  normalizeSseReadIdleTimeoutMs,
  parseSseStream,
} from './sse.js';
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

      const responseStreamId = res.headers.get('x-qwen-sse-stream-id');
      opts.onSseStreamAccepted?.(
        responseStreamId && SSE_STREAM_ID_RE.test(responseStreamId)
          ? responseStreamId.toLowerCase()
          : undefined,
      );

      // Learn the daemon's current bus epoch so the caller can pair it
      // with its resume cursor on the next reconnect (DAEMON-001).
      const responseEpoch = res.headers.get('x-qwen-event-epoch');
      if (responseEpoch) {
        opts.onEpoch?.(responseEpoch);
      }

      opts.onEventStreamReady?.();
      yield* parseSseStream(sseBody, fetchSignal, {
        readIdleTimeoutMs,
        onActivity: opts.onActivity,
      });
    } finally {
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
