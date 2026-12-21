/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from './types.js';

export function isEventStreamContentType(contentType: string): boolean {
  // Fetch joins repeated Content-Type headers with commas.
  const [mediaType] = contentType.split(/[;,]/, 1);
  return mediaType?.trim().toLowerCase() === 'text/event-stream';
}

/**
 * Bd10T: typed error raised by `parseSseStream` on framing-level
 * violations (today: buffer-overflow from a non-SSE upstream that
 * never emits the `\n\n` separator). Lets SDK consumers distinguish
 * "the upstream isn't an SSE stream" from generic network failures
 * via `err instanceof SseFramingError` instead of fragile string
 * matching on `err.message`.
 */
export class SseFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SseFramingError';
  }
}

/**
 * Default read-idle watchdog threshold (45s = 3x the daemon's 15s
 * `: heartbeat` interval) used by SSE transports to break out of silent
 * half-open TCP connections after network switches or mobile suspension.
 */
export const DEFAULT_SSE_READ_IDLE_TIMEOUT_MS = 45_000;

/**
 * Transient transport error raised when an SSE stream receives zero bytes
 * (including `: heartbeat` comments) for longer than `readIdleTimeoutMs`.
 *
 * Intentionally does NOT extend `DaemonTransportClosedError`: callers must
 * treat it as a retryable stream interruption and reconnect with their latest
 * `Last-Event-ID` cursor rather than replacing the transport or tripping a
 * global outage immediately.
 */
const SSE_IDLE_TIMEOUT_ERROR_BRAND = Symbol.for(
  '@qwen-code/sdk/DaemonSseIdleTimeoutError',
);

export class DaemonSseIdleTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly retryable = true as const;
  readonly [SSE_IDLE_TIMEOUT_ERROR_BRAND] = true as const;

  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      typeof value === 'object' &&
      value !== null &&
      SSE_IDLE_TIMEOUT_ERROR_BRAND in value
    );
  }

  constructor(timeoutMs: number, message?: string) {
    super(
      message ??
        `SSE stream idle timeout after ${timeoutMs}ms with no bytes received`,
    );
    this.name = 'DaemonSseIdleTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

const SSE_MULTIPLEX_UNAVAILABLE_ERROR_BRAND = Symbol.for(
  '@qwen-code/sdk/SseMultiplexUnavailableError',
);

/**
 * Transient error raised when the multiplexed SSE endpoint is temporarily
 * unavailable and the subscription cannot safely fall back to the legacy
 * per-session endpoint (for example, when an explicit `workspaceCwd` selector
 * must be preserved).
 */
export class SseMultiplexUnavailableError extends Error {
  readonly retryable = true as const;
  readonly [SSE_MULTIPLEX_UNAVAILABLE_ERROR_BRAND] = true as const;

  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      typeof value === 'object' &&
      value !== null &&
      SSE_MULTIPLEX_UNAVAILABLE_ERROR_BRAND in value
    );
  }

  constructor(
    message = 'Multiplexed SSE stream is temporarily unavailable; retry to preserve workspace selection',
  ) {
    super(message);
    this.name = 'SseMultiplexUnavailableError';
  }
}

export interface SseStreamOptions {
  /**
   * Maximum duration (in ms) allowed between non-empty chunks from the
   * underlying `ReadableStream` (including `: heartbeat` comment frames).
   * Pass `0` or omit to disable the watchdog.
   */
  readIdleTimeoutMs?: number;
  /**
   * Invoked whenever non-empty bytes arrive from the stream (including
   * `: heartbeat` comments).
   */
  onActivity?: () => void;
}

/** Normalize an optional idle timeout; non-positive / non-finite values disable it. */
export function normalizeSseReadIdleTimeoutMs(
  value: number | undefined,
  fallbackMs: number,
): number {
  const raw = value !== undefined ? value : fallbackMs;
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/**
 * Parse an SSE-encoded event-stream `Response.body` into a stream of
 * `DaemonEvent`s.
 *
 * Field handling follows the EventSource spec subset the daemon emits
 * (`packages/cli/src/serve/server.ts` `formatSseFrame`):
 *   - Frames are separated by a blank line. Both `\n\n` and `\r\n\r\n`
 *     are accepted; CRLF can show up when an intermediary (corporate
 *     proxy, some Node http servers) normalizes line endings.
 *   - Comment lines (`: ...`) and the `retry:` directive are ignored.
 *   - The `data` field is parsed as JSON and yielded as the event payload;
 *     `id` and `event` fields are encoded redundantly inside the JSON
 *     data payload by the daemon, so we don't need to surface them
 *     separately.
 *   - Malformed frames (non-JSON `data`, missing `data`) are skipped
 *     silently so a single bad frame can't poison the iterator.
 *
 * The body stream is cancelled in `finally` so `for await … break` paths and
 * AbortSignal cancellation both clean up cleanly.
 */
/**
 * Hard cap on accumulated unread UTF-16 code units (`buf.length`)
 * before we abort the stream as malformed. SSE frames are typically a
 * few hundred bytes; even a heavily-batched provider rarely crosses
 * 64 KiB. A buffer that grows past 16 Mi code units is a strong
 * signal that the upstream is NOT SSE — e.g. a misconfigured proxy
 * returned a non-streaming body, or the server never emits the
 * `\n\n` separator. Without a cap, `buf` grows until the consumer
 * OOMs.
 *
 * The cap is **code units, not bytes** (BRker). JS strings are
 * stored as UTF-16 (sometimes Latin-1 under the hood, depending on
 * engine string representation), so `buf.length` is NOT a reliable
 * byte-count proxy — a mostly-ASCII payload uses ~1 byte per code
 * unit on V8's Latin-1 path, while supplementary code points (a
 * single user-perceived character like an emoji) cost 2 code units
 * per source byte after decode. We cap on what we can cheaply
 * measure (`buf.length`); the *intent* is "stop runaway non-SSE
 * bodies", not exact memory accounting. Operators that need a
 * tighter byte-precise bound should put a reverse proxy in front of
 * the daemon with a request-size limit. 16 Mi code units is generous
 * enough that legitimate SSE traffic won't hit it under any sane
 * encoding mix.
 */
const MAX_BUF_CHARS = 16 * 1024 * 1024;

export interface NamedSseFrame {
  event?: string;
  data: Record<string, unknown>;
}

async function* walkSseFrames<T>(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  parse: (raw: string) => T | undefined,
  label: string,
  options?: SseStreamOptions,
): AsyncGenerator<T> {
  const readIdleTimeoutMs = normalizeSseReadIdleTimeoutMs(
    options?.readIdleTimeoutMs,
    0,
  );
  const onActivity = options?.onActivity;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let streamDone = false;
  let cancelPromise: Promise<void> | undefined;
  let activeIdleTimer: ReturnType<typeof setTimeout> | undefined;
  let remainingIdleMs = readIdleTimeoutMs;

  const clearIdleTimer = () => {
    if (activeIdleTimer !== undefined) {
      clearTimeout(activeIdleTimer);
      activeIdleTimer = undefined;
    }
  };

  const cancelReader = (): Promise<void> => {
    if (!cancelPromise) {
      cancelPromise = Promise.resolve(reader.cancel()).catch(() => {
        /* already cancelled or detached */
      });
    }
    return cancelPromise;
  };

  // Wire abort to `reader.cancel()` so an idle/stalled upstream
  // doesn't trap the generator inside `await reader.read()`. Polling
  // `signal.aborted` between reads (the previous behavior) is fine
  // when frames are flowing, but if the stream sits silent and
  // somebody calls `controller.abort()`, the generator stays parked
  // on the pending `read()` until the upstream eventually closes —
  // contradicting this function's "AbortSignal cancellation cleans
  // up cleanly" contract. `reader.cancel()` is a no-op if already
  // cancelled, so racing the listener with the finally cleanup is
  // safe.
  let onAbort: (() => void) | undefined;
  if (signal) {
    onAbort = () => {
      clearIdleTimer();
      void cancelReader();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const readNext = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (readIdleTimeoutMs <= 0) {
      return await reader.read();
    }
    if (remainingIdleMs <= 0) {
      void cancelReader();
      throw new DaemonSseIdleTimeoutError(readIdleTimeoutMs);
    }
    const readPromise = reader.read();
    // Prevent an unhandled rejection if the watchdog rejects first and the
    // ensuing reader.cancel() causes readPromise to reject later.
    void readPromise.catch(() => {});
    try {
      return await new Promise<ReadableStreamReadResult<Uint8Array>>(
        (resolve, reject) => {
          const settle = (fn: () => void) => {
            clearIdleTimer();
            signal?.removeEventListener('abort', onSignalAbort);
            fn();
          };
          const onSignalAbort = () => {
            settle(() => resolve({ value: undefined, done: true }));
          };
          if (signal) {
            if (signal.aborted) {
              onSignalAbort();
              return;
            }
            signal.addEventListener('abort', onSignalAbort, { once: true });
          }
          activeIdleTimer = setTimeout(() => {
            activeIdleTimer = undefined;
            if (signal?.aborted) {
              settle(() => resolve({ value: undefined, done: true }));
              return;
            }
            void cancelReader();
            settle(() =>
              reject(new DaemonSseIdleTimeoutError(readIdleTimeoutMs)),
            );
          }, remainingIdleMs);
          if (
            typeof activeIdleTimer === 'object' &&
            activeIdleTimer !== null &&
            'unref' in activeIdleTimer &&
            typeof activeIdleTimer.unref === 'function'
          ) {
            activeIdleTimer.unref();
          }
          readPromise.then(
            (result) => settle(() => resolve(result)),
            (err) => settle(() => reject(err)),
          );
        },
      );
    } finally {
      clearIdleTimer();
    }
  };

  try {
    while (true) {
      // Pre-read fast-path check: if abort already fired, return
      // without entering `read()`. The listener-driven cancel above
      // covers the parked-read case; this covers the
      // already-aborted-when-loop-iterates case.
      if (signal?.aborted) {
        return;
      }
      // BlqF_: wrap `reader.read()` so an abort-driven body-stream
      // error doesn't bubble. `reader.cancel()` (fired by the abort
      // listener above) settles the reader cleanly on most paths,
      // but undici-on-abort can also reject the in-flight `read()`
      // with an AbortError / "BodyStreamBuffer was aborted". The
      // public contract says "abort cancels cleanly" — so if we
      // catch a rejection AFTER the signal already aborted, treat
      // it as clean completion. Re-throw for any other failure so
      // consumers still see real upstream errors (network drop,
      // unexpected close, etc.) on streams they didn't abort.
      let value: Uint8Array | undefined;
      let done: boolean;
      const readStartedAt = readIdleTimeoutMs > 0 ? Date.now() : 0;
      try {
        ({ value, done } = await readNext());
      } catch (err) {
        if (signal?.aborted) return;
        throw err;
      }
      if (signal?.aborted) return;
      if (done) {
        streamDone = true;
        // Flush any bytes the decoder is still holding for an incomplete
        // multi-byte UTF-8 sequence at the tail. Without this, the last
        // character of the last frame can be silently dropped.
        buf += decoder.decode();
        if (buf.length > 0) {
          // Use the same `consumeFrames` walker as the main loop
          // so a multi-byte split that completed multiple frame
          // separators in the trailing decode flush still yields
          // every frame instead of being merged into one parse.
          // The previous `splitFrames(buf)` returned `[buf]` (a
          // single-frame fallback) which silently dropped events.
          const consumed = consumeFrames(buf);
          for (const raw of consumed.frames) {
            const frame = parse(raw);
            if (frame) yield frame;
          }
          // Anything left over after the last separator is a
          // legitimate trailing fragment (no `\n\n` ever arrived);
          // try to parse it once as a final attempt.
          if (consumed.tail.length > 0) {
            const frame = parse(consumed.tail);
            if (frame) yield frame;
          }
        }
        return;
      }
      if (value && value.byteLength > 0) {
        if (readIdleTimeoutMs > 0) {
          remainingIdleMs = readIdleTimeoutMs;
        }
        onActivity?.();
      } else if (readIdleTimeoutMs > 0) {
        const elapsed = Math.max(0, Date.now() - readStartedAt);
        remainingIdleMs = Math.max(0, remainingIdleMs - elapsed);
        if (remainingIdleMs === 0) {
          void cancelReader();
          throw new DaemonSseIdleTimeoutError(readIdleTimeoutMs);
        }
      }
      buf += decoder.decode(value, { stream: true });
      // Unbounded buffer is a memory-pressure vector — see MAX_BUF_CHARS.
      if (buf.length > MAX_BUF_CHARS) {
        throw new SseFramingError(
          `${label}: unread buffer exceeded ${MAX_BUF_CHARS} ` +
            `UTF-16 code units without a frame separator — upstream likely not SSE`,
        );
      }
      const consumed = consumeFrames(buf);
      if (consumed.frames.length > 0) {
        for (const raw of consumed.frames) {
          if (signal?.aborted) return;
          const frame = parse(raw);
          if (frame) yield frame;
        }
      }
      buf = consumed.tail;
    }
  } finally {
    clearIdleTimer();
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    // `reader.cancel()` cancels the body stream and unblocks pending reads. Do
    // not await its settlement here: an unconsumed `Response.clone()` tee
    // branch pins `branch.cancel()` pending per the Streams spec, which would
    // block idle-timeout errors and caller aborts from reaching the outer
    // transport's `requestCtrl.abort()`. `cancelReader()` deduplicates the call
    // and swallows rejections.
    if (!streamDone) {
      void cancelReader();
    }
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}

export function parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: SseStreamOptions,
): AsyncGenerator<DaemonEvent> {
  return walkSseFrames(body, signal, parseFrame, 'parseSseStream', options);
}

/**
 * Parse an SSE stream whose event discriminator is carried on the `event:`
 * field rather than inside the JSON `data` payload (e.g.
 * `ArtifactLibraryStream` via `formatGenerationSse`). Shares the same frame
 * walker, 16 Mi buffer cap, and abort-driven reader cleanup as
 * `parseSseStream`.
 */
export function parseNamedSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: SseStreamOptions,
): AsyncGenerator<NamedSseFrame> {
  return walkSseFrames(
    body,
    signal,
    parseNamedFrame,
    'parseNamedSseStream',
    options,
  );
}

/**
 * Walk `buf` and pull off every complete frame (either `\n\n` or
 * `\r\n\r\n` separator). Returns the frames + the unconsumed tail.
 *
 * Exported so other SSE readers (e.g. the ACP transport's raw JSON-RPC frame
 * parser) reuse this CRLF-aware boundary scan instead of reimplementing it.
 */
export function consumeFrames(buf: string): {
  frames: string[];
  tail: string;
} {
  const frames: string[] = [];
  let cursor = 0;
  // BX9_a + BeFHR + BeFId: scan for `\n\n` first; on hit, look for
  // an earlier `\r\n\r\n` within the window `[cursor, lf)` ONLY by
  // slicing before scanning (Node's `String.indexOf` has no upper-
  // bound argument). On the LF-not-found path, fall back to a full
  // CRLF scan over the remainder. Net cost in the common LF-only
  // case is one full scan + one bounded scan over the matched
  // frame's bytes (small).
  while (cursor < buf.length) {
    const lf = buf.indexOf('\n\n', cursor);
    if (lf === -1) {
      // No LF separator left — try the CRLF fallback.
      const crlf = buf.indexOf('\r\n\r\n', cursor);
      if (crlf === -1) break;
      frames.push(buf.slice(cursor, crlf));
      cursor = crlf + 4;
      continue;
    }
    // An LF exists. Look for a CRLF that appears earlier
    // (mixed-encoding edge case) by searching ONLY the
    // pre-LF window so we don't pay for a full-remainder scan
    // every iteration.
    const window = buf.slice(cursor, lf);
    const crlfInWindow = window.indexOf('\r\n\r\n');
    if (crlfInWindow !== -1) {
      const crlf = cursor + crlfInWindow;
      frames.push(buf.slice(cursor, crlf));
      cursor = crlf + 4;
    } else {
      frames.push(buf.slice(cursor, lf));
      cursor = lf + 2;
    }
  }
  return { frames, tail: buf.slice(cursor) };
}

function extractFrameFields(raw: string):
  | {
      event?: string;
      dataText: string;
    }
  | undefined {
  if (!raw) return undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      const rest = line.slice(6);
      event = (rest.startsWith(' ') ? rest.slice(1) : rest).trim() || undefined;
    } else if (line.startsWith('data:')) {
      const rest = line.slice(5);
      // Strip ONE leading space if present (per spec); preserve subsequent
      // whitespace verbatim.
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
  }
  if (dataLines.length === 0) return undefined;
  return {
    ...(event !== undefined ? { event } : {}),
    dataText: dataLines.join('\n'),
  };
}

function parseFrame(raw: string): DaemonEvent | undefined {
  // Per the EventSource spec, comment lines (`:` prefix) and `retry:`
  // are line-level fields, not frame-level. A frame may legitimately
  // contain a leading comment / retry line AND `data:` lines (e.g. an
  // intermediary that prepends `: keep-alive` to every frame). The
  // line-level loop in `extractFrameFields` only collects `data:` lines, so a
  // pure-comment frame still returns undefined via the
  // `dataLines.length === 0` guard — without us dropping real events
  // whose first line happens to be a comment (BRgq-).
  // Split on either CRLF or LF (same forgiving stance as frame boundaries).
  const extracted = extractFrameFields(raw);
  if (!extracted) return undefined;
  try {
    const parsed = JSON.parse(extracted.dataText);
    // `JSON.parse('null')` / `JSON.parse('42')` / `JSON.parse('[1,2]')`
    // etc. parse cleanly but aren't `DaemonEvent`-shaped. Casting
    // them through would hand consumers a value that violates the
    // generator's `AsyncGenerator<DaemonEvent>` contract (e.g.
    // `null` where `ev.type` is supposed to be readable, or an
    // array where `ev.v` would be undefined). The daemon itself
    // never emits these — `formatSseFrame` always serializes a
    // populated object with `v === 1` and `type: string` — so the
    // guard is defense-in-depth against misbehaving proxies /
    // alternate daemon implementations. Per BREsR: also reject
    // arrays and require minimal shape (`v === 1`, `type` is a
    // string) before yielding so the generator's static type is a
    // genuine runtime guarantee.
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    if (Array.isArray(parsed)) return undefined;
    if (
      (parsed as { v?: unknown }).v !== 1 ||
      typeof (parsed as { type?: unknown }).type !== 'string'
    ) {
      return undefined;
    }
    // BSP1-: when `id` is present it must be a finite safe integer.
    // `DaemonEvent.id` is `number | undefined`; a string `id` from a
    // misbehaving proxy would survive the v+type guard above and
    // break Last-Event-ID resume logic on the consumer side (which
    // does numeric comparisons). Reject the frame entirely so the
    // consumer's id-monotonicity invariant holds.
    //
    // BX8Y1: also require `id >= 1`. The daemon's `Last-Event-ID`
    // parser only accepts decimal digits (positive integers ≥ 0)
    // and the EventBus emits monotonic ids starting at 1. A client
    // that persisted `id = -1` from a malformed frame would later
    // send `Last-Event-ID: -1`, which the daemon silently ignores
    // → replay diverges. Fail loud at parse time instead.
    const rawId = (parsed as { id?: unknown }).id;
    if (rawId !== undefined) {
      if (!Number.isSafeInteger(rawId)) return undefined;
      if ((rawId as number) < 1) return undefined;
    }
    return parsed as DaemonEvent;
  } catch {
    return undefined;
  }
}

function parseNamedFrame(raw: string): NamedSseFrame | undefined {
  const extracted = extractFrameFields(raw);
  if (!extracted) return undefined;
  try {
    const parsed = JSON.parse(extracted.dataText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return undefined;
    if ((parsed as { v?: unknown }).v !== 1) return undefined;
    return {
      ...(extracted.event !== undefined ? { event: extracted.event } : {}),
      data: parsed as Record<string, unknown>,
    };
  } catch {
    return undefined;
  }
}
