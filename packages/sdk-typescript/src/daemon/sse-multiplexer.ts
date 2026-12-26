/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { composeAbortSignals, isRecord } from './acpTransportUtils.js';
import { discardResponseBody } from './client-utils.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import {
  DaemonTransportClosedError,
  type DaemonTransportSubscribeOptions,
} from './DaemonTransport.js';
import {
  DaemonSseIdleTimeoutError,
  DEFAULT_SSE_READ_IDLE_TIMEOUT_MS,
  isEventStreamContentType,
  normalizeSseReadIdleTimeoutMs,
  parseNamedSseStream,
  SseMultiplexUnavailableError,
} from './sse.js';
import type { DaemonEvent } from './types.js';

export { SseMultiplexUnavailableError };

const DEFAULT_IDLE_CLOSE_MS = 1_500;
const UNSUBSCRIBE_TIMEOUT_MS = 5_000;
const UNSUBSCRIBE_BACKOFF_MS = [250, 1_000];
const MAX_CONCURRENT_UNSUBSCRIBE_RETRIES = 4;
// Serve admits at most 64 logical subscriptions on one stream.
const MAX_QUEUED_UNSUBSCRIBE_RETRIES = 64;
const DEFAULT_MAX_QUEUED = 256;
const MAX_STALE_REPLACEMENTS = 2;
const SSE_STREAM_ID_RE = /^[a-z0-9-]{1,64}$/i;
const MUX_PATH = '/events/multiplex';
const MUX_TOKEN_HEADER = 'X-Qwen-Mux-Stream-Token';

export interface RestSseMultiplexerOptions {
  idleCloseMs?: number;
  /**
   * Read-idle watchdog threshold in ms for the shared multiplexed SSE stream.
   * Defaults to `DEFAULT_SSE_READ_IDLE_TIMEOUT_MS` (45,000ms). Pass `0` to
   * disable.
   */
  sseReadIdleTimeoutMs?: number;
  /**
   * Invoked after an idle stream closes with no remaining subscribers or
   * pending opens so a bucket pool can evict unused multiplexers.
   */
  onIdleClose?: () => void;
}

export interface RestSseMultiplexer {
  readonly isUnavailable: boolean;
  resetAvailability(): void;
  /** Local close is intentional EOF; callers choose whether to reconnect. */
  closeStream(): void;
  dispose(): void;
  subscribe(
    sessionId: string,
    opts?: DaemonTransportSubscribeOptions,
  ): AsyncGenerator<DaemonEvent>;
}

interface MuxSub {
  readonly id: string;
  readonly maxQ: number;
  readonly buffer: DaemonEvent[];
  readonly onActivity?: () => void;
  ended: boolean;
  error: unknown;
  waiter: (() => void) | undefined;
}

interface MuxStream {
  readonly id: string;
  readonly token: string;
  readonly ctrl: AbortController;
  readonly subs: Map<string, MuxSub>;
  readonly retryUnsubscribe: ReturnType<typeof createUnsubscribeRetryQueue>;
  pendingPosts: number;
  closed: boolean;
  lastActivityAt: number;
  cancelled?: boolean;
  replaced?: boolean;
  idleCloseNotified?: boolean;
}

let fallbackSubSeq = 0;

function isValidEvent(v: unknown): v is DaemonEvent {
  if (!isRecord(v) || v['v'] !== 1 || typeof v['type'] !== 'string') {
    return false;
  }
  const id = v['id'];
  return id === undefined || (Number.isSafeInteger(id) && (id as number) >= 1);
}

function isPageHidden(): boolean {
  return (
    (globalThis as { document?: { visibilityState?: string } }).document
      ?.visibilityState === 'hidden'
  );
}

function nextSubId(): string {
  const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
    ?.randomUUID;
  if (typeof uuid === 'function') return uuid.call(globalThis.crypto);
  return `sub-${Date.now().toString(36)}-${++fallbackSubSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

function unref(t: ReturnType<typeof setTimeout>): void {
  (t as { unref?: () => void }).unref?.();
}

/** A burst of rejected DELETEs must not re-saturate the transport on retry. */
function createUnsubscribeRetryQueue(signal: AbortSignal) {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const ready: Array<() => Promise<void>> = [];
  let active = 0;

  signal.addEventListener(
    'abort',
    () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      ready.length = 0;
    },
    { once: true },
  );

  function drain() {
    while (active < MAX_CONCURRENT_UNSUBSCRIBE_RETRIES && ready.length) {
      const retry = ready.shift()!;
      active++;
      void retry().finally(() => {
        active--;
        drain();
      });
    }
  }

  return (delayMs: number, retry: () => Promise<void>) => {
    if (
      signal.aborted ||
      timers.size + ready.length >= MAX_QUEUED_UNSUBSCRIBE_RETRIES
    )
      return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      ready.push(retry);
      drain();
    }, delayMs);
    timers.add(timer);
    unref(timer);
  };
}

function unsubscribeRetryDelay(
  res: Response,
  backoffMs: number,
): number | undefined {
  if (![408, 429, 500, 502, 503, 504].includes(res.status)) return undefined;
  const value = res.headers.get('retry-after')?.trim();
  if (!value) return backoffMs;
  const delay = /^\d+(?:\.\d+)?$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  // Skip a long server-directed wait instead of retrying before Retry-After.
  if (delay > UNSUBSCRIBE_TIMEOUT_MS) return undefined;
  return Number.isFinite(delay) ? Math.max(delay, backoffMs) : backoffMs;
}

export function startConnectTimer(
  ctrl: AbortController,
  timeoutMs: number | undefined,
  onExpire?: () => void,
): ReturnType<typeof setTimeout> | undefined {
  if (!timeoutMs || !Number.isFinite(timeoutMs)) return undefined;
  const t = setTimeout(() => {
    onExpire?.();
    ctrl.abort(new DOMException('connect timed out', 'TimeoutError'));
  }, timeoutMs);
  unref(t);
  return t;
}

export async function toHttpError(
  res: Response,
  label: string,
): Promise<DaemonHttpError> {
  let body: unknown;
  try {
    const text = await res.text();
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  } catch {
    /* unreadable */
  }
  const detail =
    isRecord(body) && 'error' in body
      ? String(body['error'])
      : `HTTP ${res.status}`;
  return new DaemonHttpError(res.status, body, `${label}: ${detail}`);
}

export async function assertEventStream(
  res: Response,
  label: string,
): Promise<ReadableStream<Uint8Array>> {
  const ct = res.headers.get('content-type') ?? '';
  if (!isEventStreamContentType(ct)) {
    await discardResponseBody(res);
    throw new DaemonHttpError(
      res.status,
      ct,
      `${label}: expected text/event-stream, got "${ct}"`,
    );
  }
  if (!res.body) throw new Error('No SSE body');
  return res.body;
}

function wakeSub(sub: MuxSub): void {
  const w = sub.waiter;
  sub.waiter = undefined;
  w?.();
}

function finishSub(sub: MuxSub, error?: unknown): void {
  if (sub.ended) return;
  sub.ended = true;
  if (error !== undefined) sub.error = error;
  wakeSub(sub);
}

function raceAbort<T>(
  p: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/**
 * Shares one `GET /events/multiplex` HTTP/1.1 SSE connection across all
 * concurrent session event subscriptions owned by one `RestSseTransport`.
 */
export function createRestSseMultiplexer(
  baseUrl: string,
  token: string | undefined,
  fetchFn: typeof globalThis.fetch,
  options?: RestSseMultiplexerOptions,
): RestSseMultiplexer {
  const idleMs = options?.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
  const defaultReadIdleTimeoutMs = normalizeSseReadIdleTimeoutMs(
    options?.sseReadIdleTimeoutMs,
    DEFAULT_SSE_READ_IDLE_TIMEOUT_MS,
  );
  let stream: MuxStream | undefined;
  let opening: Promise<MuxStream> | undefined;
  const supersededOpens = new WeakSet<Promise<MuxStream>>();
  let openStartedAt = 0;
  let openCtrl: AbortController | undefined;
  let openWaiters = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let unavailable = false;
  let disposed = false;

  const authHeaders = (extra?: Record<string, string>) =>
    token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra };

  const clearIdle = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const subBaseUrl = (s: MuxStream) =>
    `${baseUrl}${MUX_PATH}/${encodeURIComponent(s.id)}/subscriptions`;

  /** Drop a local subscription and best-effort detach it server-side. */
  const drop = (s: MuxStream, subId: string) => {
    s.subs.delete(subId);
    void unsub(s, subId);
  };

  const unsub = async (s: MuxStream, subId: string, attempt = 0) => {
    if (s.closed) return;
    // The first DELETE can race stream teardown. Only retries belong to the
    // live stream, and none of the attempts inherit the caller's abort.
    const ctrl = new AbortController();
    const abortRetry = () => ctrl.abort();
    if (attempt > 0)
      s.ctrl.signal.addEventListener('abort', abortRetry, { once: true });
    const timer = startConnectTimer(ctrl, UNSUBSCRIBE_TIMEOUT_MS);
    let delay: number | undefined = UNSUBSCRIBE_BACKOFF_MS[attempt];
    try {
      const res = await fetchFn(
        `${subBaseUrl(s)}/${encodeURIComponent(subId)}`,
        {
          method: 'DELETE',
          headers: authHeaders({ [MUX_TOKEN_HEADER]: s.token }),
          signal: ctrl.signal,
        },
      );
      if (delay !== undefined) delay = unsubscribeRetryDelay(res, delay);
      // A slow body cancellation must not permanently occupy a retry slot.
      await raceAbort(discardResponseBody(res), ctrl.signal);
    } catch (error) {
      if (error instanceof DaemonTransportClosedError) return;
    } finally {
      clearTimeout(timer);
      if (attempt > 0) s.ctrl.signal.removeEventListener('abort', abortRetry);
    }
    if (delay !== undefined) {
      s.retryUnsubscribe(delay, () => unsub(s, subId, attempt + 1));
    }
  };

  const closeStream = (cancelled = false) => {
    clearIdle();
    openCtrl?.abort();
    openCtrl = undefined;
    const s = stream;
    stream = undefined;
    if (s && !s.closed) {
      if (s.pendingPosts > 0) {
        for (const id of s.subs.keys()) void unsub(s, id);
      }
      // Idle cleanup after source_complete must not suppress buffered events.
      s.cancelled = cancelled;
      s.closed = true;
      s.ctrl.abort();
      for (const sub of s.subs.values()) finishSub(sub);
      s.subs.clear();
    }
  };

  const isIdle = (s: MuxStream) =>
    stream === s &&
    !s.closed &&
    s.subs.size === 0 &&
    s.pendingPosts === 0 &&
    openWaiters === 0;

  const notifyIdleCloseIfDone = (s: MuxStream) => {
    if (
      s.idleCloseNotified ||
      s.cancelled ||
      s.replaced ||
      disposed ||
      unavailable ||
      stream ||
      opening ||
      openWaiters > 0 ||
      s.pendingPosts > 0
    ) {
      return;
    }
    s.idleCloseNotified = true;
    options?.onIdleClose?.();
  };

  const closeIdleStream = (s: MuxStream) => {
    if (!isIdle(s)) return;
    closeStream();
    notifyIdleCloseIfDone(s);
  };

  const scheduleIdle = (s: MuxStream) => {
    if (!isIdle(s)) return;
    clearIdle();
    if (idleMs <= 0 || isPageHidden()) {
      closeIdleStream(s);
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      closeIdleStream(s);
    }, idleMs);
    unref(idleTimer);
  };

  const pump = async (
    s: MuxStream,
    iter: AsyncGenerator<{ event?: string; data: Record<string, unknown> }>,
  ) => {
    let err: unknown;
    try {
      for await (const { data } of iter) {
        if (s.closed) break;
        const type = data['type'];
        const subId = data['subscriptionId'];
        if (typeof subId !== 'string') continue;
        const sub = s.subs.get(subId);
        if (!sub) continue;
        if (type === 'mux_event') {
          const ev = data['event'];
          if (sub.ended || !isValidEvent(ev)) continue;
          if (sub.buffer.length < sub.maxQ) {
            sub.buffer.push(ev);
            wakeSub(sub);
            continue;
          }
          void unsub(s, subId);
          finishSub(sub, new Error('Session event queue overflow'));
        } else if (type !== 'mux_subscription_closed') {
          continue;
        } else {
          finishSub(
            sub,
            data['reason'] === 'iterator_error'
              ? new Error(String(data['error'] || 'session stream error'))
              : undefined,
          );
        }
        s.subs.delete(subId);
        scheduleIdle(s);
      }
    } catch (e) {
      if (!s.closed && !s.ctrl.signal.aborted) err = e;
    } finally {
      s.closed = true;
      s.ctrl.abort();
      if (stream === s) {
        stream = undefined;
        clearIdle();
      }
      for (const sub of s.subs.values()) finishSub(sub, err);
      s.subs.clear();
      notifyIdleCloseIfDone(s);
    }
  };

  const replaceStaleStream = (s: MuxStream) => {
    clearIdle();
    if (stream === s) stream = undefined;
    if (s.closed) return;
    const silentMs = Math.max(0, Date.now() - s.lastActivityAt);
    s.replaced = true;
    s.closed = true;
    s.ctrl.abort();
    const err = new DaemonSseIdleTimeoutError(
      silentMs,
      `Multiplexed SSE stream replaced after ${silentMs}ms without wire activity`,
    );
    for (const sub of s.subs.values()) finishSub(sub, err);
    s.subs.clear();
  };

  const connect = async (timeoutMs: number | undefined): Promise<MuxStream> => {
    const ctrl = new AbortController();
    openCtrl = ctrl;
    openStartedAt = Date.now();
    // Our own connect-phase deadline aborts ctrl too, so track it separately:
    // a deadline expiry must degrade to per-session SSE, while a caller cancel
    // or dispose must propagate unchanged.
    let connectTimedOut = false;
    const timer = startConnectTimer(ctrl, timeoutMs, () => {
      connectTimedOut = true;
    });
    let boundStream: MuxStream | undefined;
    let res: Response;
    try {
      res = await fetchFn(`${baseUrl}${MUX_PATH}`, {
        headers: authHeaders({
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
        }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const error = await toHttpError(res, `GET ${MUX_PATH}`);
        if (res.status === 404) {
          if (openCtrl === ctrl && openWaiters > 0) unavailable = true;
          throw new SseMultiplexUnavailableError();
        }
        throw error;
      }

      const body = await assertEventStream(res, `GET ${MUX_PATH}`);
      const iter = parseNamedSseStream(body, ctrl.signal, {
        readIdleTimeoutMs: defaultReadIdleTimeoutMs,
        onActivity: () => {
          if (!boundStream || boundStream.closed) return;
          boundStream.lastActivityAt = Date.now();
          for (const sub of boundStream.subs.values()) {
            try {
              sub.onActivity?.();
            } catch {
              /* isolate subscriber callback errors from the shared mux stream */
            }
          }
        },
      });
      const hId = res.headers.get('x-qwen-sse-stream-id');
      let id =
        hId && SSE_STREAM_ID_RE.test(hId) ? hId.toLowerCase() : undefined;
      let tok = res.headers.get('x-qwen-mux-stream-token') || undefined;

      if (!id || !tok) {
        const first = await raceAbort(iter.next(), ctrl.signal);
        const d = !first.done ? first.value?.data : undefined;
        const r =
          d?.['type'] === 'mux_ready' && isRecord(d['data'])
            ? d['data']
            : undefined;
        if (
          typeof r?.['streamId'] === 'string' &&
          SSE_STREAM_ID_RE.test(r['streamId'])
        ) {
          id = r['streamId'].toLowerCase();
        }
        if (typeof r?.['streamToken'] === 'string' && r['streamToken']) {
          tok = r['streamToken'];
        }
        if (!id || !tok) {
          ctrl.abort();
          throw new Error('mux_ready missing');
        }
      }

      if (disposed) {
        ctrl.abort();
        throw new DaemonTransportClosedError();
      }

      ctrl.signal.throwIfAborted();
      const s: MuxStream = {
        id,
        token: tok,
        ctrl,
        subs: new Map(),
        retryUnsubscribe: createUnsubscribeRetryQueue(ctrl.signal),
        pendingPosts: 0,
        closed: false,
        lastActivityAt: Date.now(),
      };
      boundStream = s;
      stream = s;
      void pump(s, iter);
      scheduleIdle(s);
      return s;
    } catch (e) {
      // A CORS/network TypeError or our own connect deadline means this
      // daemon/intermediary cannot serve the mux endpoint right now; mark it
      // unavailable so the caller degrades instead of erroring every pane.
      if (connectTimedOut || (!ctrl.signal.aborted && e instanceof TypeError)) {
        ctrl.abort();
        if (openCtrl === ctrl && openWaiters > 0) unavailable = true;
        throw new SseMultiplexUnavailableError();
      }
      ctrl.abort();
      throw e;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (openCtrl === ctrl) openCtrl = undefined;
    }
  };

  const acquireStream = async (
    signal: AbortSignal | undefined,
    joinSignal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    minStreamActivityAt: number | undefined,
  ): Promise<MuxStream> => {
    openWaiters += 1;
    let acquired: MuxStream | undefined;
    try {
      while (true) {
        clearIdle();
        if (disposed) throw new DaemonTransportClosedError();
        if (unavailable) throw new SseMultiplexUnavailableError();
        if (stream && !stream.closed) {
          // Only replace a live shared stream when the caller explicitly
          // demands fresher wire activity (e.g., foreground/online recovery).
          // Diagnostic `sseConnectReason: 'resume'` on ordinary re-subscriptions
          // must keep sharing the live stream and honor the configured
          // read-idle timeout.
          if (
            minStreamActivityAt !== undefined &&
            stream.lastActivityAt < minStreamActivityAt
          ) {
            replaceStaleStream(stream);
          } else {
            acquired = stream;
            acquired.pendingPosts += 1;
            return acquired;
          }
        }
        if (
          opening &&
          minStreamActivityAt !== undefined &&
          openStartedAt < minStreamActivityAt
        ) {
          supersededOpens.add(opening);
          openCtrl?.abort();
          openCtrl = undefined;
          opening = undefined;
        }
        const joining = opening !== undefined;
        if (!opening) {
          const p = connect(timeoutMs);
          opening = p;
          const clear = () => {
            if (opening === p) opening = undefined;
          };
          p.then(clear, clear);
        }
        const pending = opening;
        const waitSignal = joining ? joinSignal : signal;
        try {
          acquired = await raceAbort(pending, waitSignal);
          acquired.pendingPosts += 1;
          return acquired;
        } catch (err) {
          // If another subscriber superseded our in-flight connect with a
          // fresher replacement (foreground/online recovery), seamlessly
          // re-await the replacement instead of surfacing an AbortError to an
          // innocent co-waiter.
          if (
            supersededOpens.has(pending) &&
            !waitSignal?.aborted &&
            !joinSignal?.aborted &&
            !disposed
          ) {
            continue;
          }
          throw err;
        }
      }
    } finally {
      openWaiters -= 1;
      // An orphaned connect failure must not leave the bucket latched
      // unavailable with no waiter left to reset it on fallback.
      if (!acquired && openWaiters === 0 && !stream && joinSignal?.aborted) {
        unavailable = false;
      }
      // connect() schedules idle itself on completion, so an aborted sole
      // waiter only needs to release an already-registered stream here.
      if (!acquired && stream) scheduleIdle(stream);
    }
  };

  async function* subscribe(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    if (disposed) throw new DaemonTransportClosedError();
    if (unavailable) throw new SseMultiplexUnavailableError();
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (
      opts.sseReadIdleTimeoutMs !== undefined &&
      normalizeSseReadIdleTimeoutMs(
        opts.sseReadIdleTimeoutMs,
        defaultReadIdleTimeoutMs,
      ) !== defaultReadIdleTimeoutMs
    ) {
      // Conflicting per-subscription watchdog policies must not override the
      // shared stream for other subscribers; let the transport isolate this
      // subscription on a per-session SSE stream without disabling mux.
      throw new SseMultiplexUnavailableError();
    }

    let bound: { s: MuxStream; sub: MuxSub; epoch?: string } | undefined;
    const postCtrl = new AbortController();
    const postTimer = startConnectTimer(postCtrl, opts.connectTimeoutMs);
    const joinSignal = opts.signal
      ? composeAbortSignals([opts.signal, postCtrl.signal])
      : postCtrl.signal;

    try {
      let staleReplacements = 0;
      for (let attempt = 0; ; attempt += 1) {
        const s = await acquireStream(
          attempt ? joinSignal : opts.signal,
          joinSignal,
          opts.connectTimeoutMs,
          opts.minStreamActivityAt,
        );
        if (s.cancelled) {
          s.pendingPosts -= 1;
          return;
        }
        if (disposed) {
          s.pendingPosts -= 1;
          throw new DaemonTransportClosedError();
        }

        const subId = nextSubId();
        const q = opts.maxQueued ?? 0;
        const maxQ = q > 0 && q < Infinity ? Math.floor(q) : DEFAULT_MAX_QUEUED;
        const sub: MuxSub = {
          id: subId,
          maxQ,
          buffer: [],
          onActivity: opts.onActivity,
          ended: false,
          error: undefined,
          waiter: undefined,
        };
        // Register before POST so events pushed immediately after server-side
        // EventBus attachment buffer in wire order without loss.
        s.subs.set(subId, sub);

        const postSignal = composeAbortSignals([joinSignal, s.ctrl.signal]);

        const payload: Record<string, unknown> = {
          subscriptionId: subId,
          sessionId,
        };
        const optional: Array<[string, unknown]> = [
          ['workspace', opts.workspaceCwd],
          ['maxQueued', opts.maxQueued],
          ['clientId', opts.clientId],
          ['connectReason', opts.sseConnectReason],
          ['previousStreamId', opts.previousSseStreamId],
        ];
        if (opts.lastEventId !== undefined) {
          payload['lastEventId'] = opts.lastEventId;
          // Pair the cursor with its bus epoch so a restarted daemon resyncs.
          if (opts.epoch !== undefined) payload['epoch'] = opts.epoch;
        }
        for (const [key, value] of optional) {
          if (value !== undefined && value !== '') payload[key] = value;
        }

        let res: Response;
        let json: { eventEpoch?: unknown };
        let retrying = false;
        try {
          try {
            res = await fetchFn(subBaseUrl(s), {
              method: 'POST',
              headers: authHeaders({
                'Content-Type': 'application/json',
                [MUX_TOKEN_HEADER]: s.token,
              }),
              body: JSON.stringify(payload),
              signal: postSignal,
            });
          } catch (e) {
            drop(s, subId);
            if (s.cancelled) return;
            if (
              s.closed &&
              !joinSignal.aborted &&
              (attempt === 0 ||
                (s.replaced && staleReplacements < MAX_STALE_REPLACEMENTS))
            ) {
              if (s.replaced) staleReplacements += 1;
              retrying = true;
              continue;
            }
            // A proxy can allow the stream GET but block the token-bearing POST.
            if (!postSignal.aborted && e instanceof TypeError) {
              throw new SseMultiplexUnavailableError();
            }
            throw e;
          }

          if (!res.ok) {
            const error = await toHttpError(res, 'POST mux subs');
            s.subs.delete(subId);
            if (s.cancelled) return;
            joinSignal.throwIfAborted();
            if (
              res.status === 404 &&
              isRecord(error.body) &&
              error.body['code'] === 'mux_stream_not_found' &&
              attempt === 0
            ) {
              if (stream === s) closeStream();
              retrying = true;
              continue;
            }
            throw error;
          }

          try {
            json = (await res.json()) as { eventEpoch?: unknown };
          } catch (e) {
            drop(s, subId);
            if (s.cancelled) return;
            if (
              s.replaced &&
              !joinSignal.aborted &&
              staleReplacements < MAX_STALE_REPLACEMENTS
            ) {
              staleReplacements += 1;
              retrying = true;
              continue;
            }
            throw e;
          }
        } finally {
          s.pendingPosts -= 1;
          scheduleIdle(s);
          // If the stream died while the POST was in flight, pump()'s finally
          // could not latch onIdleClose due to pendingPosts > 0. Retrying
          // attempts immediately reuse the bucket, so only notify on settle.
          if (!retrying) notifyIdleCloseIfDone(s);
        }

        if (opts.signal?.aborted) {
          drop(s, subId);
          scheduleIdle(s);
          return;
        }

        if (s.cancelled) return;

        bound = {
          s,
          sub,
          epoch:
            typeof json.eventEpoch === 'string' && json.eventEpoch
              ? json.eventEpoch
              : undefined,
        };
        break;
      }
    } finally {
      postCtrl.abort();
      if (postTimer !== undefined) clearTimeout(postTimer);
    }

    const { s, sub, epoch } = bound;
    const onAbort = () => wakeSub(sub);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // Callbacks run inside the teardown-owning try: a caller callback that
      // throws must still release the subscription and let the shared stream
      // idle-close, otherwise it pins the stream open and leaks daemon slots.
      opts.onSseStreamAccepted?.(s.id);
      if (!s.cancelled && epoch) opts.onEpoch?.(epoch);
      if (!s.cancelled) opts.onEventStreamReady?.();
      while (true) {
        while (sub.buffer.length > 0) {
          if (opts.signal?.aborted) return;
          yield sub.buffer.shift()!;
        }
        if (opts.signal?.aborted) return;
        if (sub.ended) {
          if (sub.error !== undefined) throw sub.error;
          return;
        }
        await new Promise<void>((resolve) => {
          sub.waiter = resolve;
        });
      }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      const stillOpen = s.subs.delete(sub.id);
      if (isIdle(s) && isPageHidden()) {
        closeIdleStream(s);
      } else {
        if (stillOpen) void unsub(s, sub.id);
        scheduleIdle(s);
      }
    }
  }

  return {
    get isUnavailable() {
      return unavailable;
    },
    resetAvailability() {
      unavailable = false;
    },
    closeStream: () => closeStream(true),
    dispose() {
      if (disposed) return;
      disposed = true;
      closeStream(true);
    },
    subscribe,
  };
}
