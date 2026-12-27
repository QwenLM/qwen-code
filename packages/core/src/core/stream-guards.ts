/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stream-safety guards shared by every streaming wire (OpenAI pipeline and
 * Anthropic generator). Both wires face the same hazards once a streaming
 * response has returned 200 — a stream that goes silent, and a drip-fed
 * stream that never completes (issue #8597) — so the watchdog mechanics and
 * their tuning knobs live here once instead of drifting per wire (issue
 * #9005 finding 4). The SDK `timeout` only bounds connect + first response,
 * which is why these guards exist at all.
 */

import type { ContentGeneratorConfig } from './contentGenerator.js';
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_MAX_LIFETIME_MS,
  MAX_STREAM_GUARD_TIMEOUT_MS,
  QWEN_STREAM_IDLE_TIMEOUT_MS_ENV,
  QWEN_STREAM_MAX_LIFETIME_MS_ENV,
  STREAM_PROGRESS_MIN_CHARS,
  STREAM_PROGRESS_WINDOW_MS,
} from './openaiContentGenerator/constants.js';

/**
 * Thrown when a streaming response goes silent past the inactivity timeout.
 * `code: 'ETIMEDOUT'` makes `classifyRetryError` treat it as a retryable
 * transport error, identical to a real socket read timeout.
 *
 * `openToolCallName` is undefined for a generic timeout and null when the
 * stream stalled inside tool arguments but the tool name is unsafe to display.
 */
export class StreamInactivityTimeoutError extends Error {
  readonly code = 'ETIMEDOUT' as const;
  readonly openToolCallName: string | null | undefined;

  constructor(
    readonly idleMs: number,
    readonly chunksReceived: number,
    readonly streamLifetimeMs: number,
    openToolCallName?: string,
  ) {
    const safeToolCallName =
      openToolCallName === undefined ||
      /^[A-Za-z0-9_-]{1,64}$/.test(openToolCallName)
        ? openToolCallName
        : null;
    const toolCallLabel = safeToolCallName
      ? `tool call "${safeToolCallName}"`
      : 'a tool call';
    super(
      `No stream activity for ${idleMs}ms after ${chunksReceived} chunks ` +
        `(stream lifetime: ${streamLifetimeMs}ms). ` +
        (safeToolCallName !== undefined
          ? `The stream went silent while the arguments of ${toolCallLabel} ` +
            `were still open. Some providers withhold ` +
            `tool-call arguments until they are complete, so the model was ` +
            `most likely still generating them; retrying the same request ` +
            `usually stalls the same way, and a longer idle timeout helps only ` +
            `if the arguments are legitimately that large. `
          : '') +
        `For provider-backed models, ` +
        `increase modelProviders[providerId][].generationConfig.streamIdleTimeoutMs; ` +
        `provider configuration takes precedence, so model.generationConfig is ` +
        `ignored for those models. For runtime models, increase ` +
        `model.generationConfig.streamIdleTimeoutMs. Built-in Qwen OAuth models ` +
        `cannot be overridden via settings. Use ${QWEN_STREAM_IDLE_TIMEOUT_MS_ENV} ` +
        `for them or whenever no explicit value is active. ` +
        `Set the active value to 0 to disable it.`,
    );
    this.name = 'StreamInactivityTimeoutError';
    this.openToolCallName = safeToolCallName;
  }
}

/**
 * Thrown when a streaming response exceeds its upstream-wait budget without
 * completing. The cap charges accumulated time blocked in `await it.next()`
 * (upstream latency), never the consumer's processing, so a buffered,
 * already-complete stream never trips it — the shape it catches is a
 * never-completing stream the inactivity watchdog cannot see: a drip-fed
 * gateway or a model crawling through an oversized response resets that
 * watchdog forever (issue #8597). Same retryable `ETIMEDOUT` code, so a
 * text-only generation resumes via the transport-continuation recovery; a
 * turn that already streamed a functionCall surfaces as a visible,
 * classified error instead.
 */
export class StreamLifetimeExceededError extends Error {
  readonly code = 'ETIMEDOUT' as const;

  /**
   * @param progressChars - Set when the progress window cut the stream: the
   *   characters of new content in the window that fell short.
   */
  constructor(
    readonly maxLifetimeMs: number,
    readonly chunksReceived: number,
    readonly streamLifetimeMs: number,
    readonly progressChars?: number,
  ) {
    super(
      progressChars === undefined
        ? `Stream exceeded its ${maxLifetimeMs}ms upstream-wait cap after ` +
            `${chunksReceived} chunks without completing (wall clock: ` +
            `${streamLifetimeMs}ms). Set ` +
            `${QWEN_STREAM_MAX_LIFETIME_MS_ENV} to increase this cap ` +
            `(or 0 to disable it).`
        : `Stream delivered only ${progressChars} characters of new content ` +
            `in its last ${STREAM_PROGRESS_WINDOW_MS}ms of upstream wait ` +
            `(at least ${STREAM_PROGRESS_MIN_CHARS} expected) after ` +
            `${chunksReceived} chunks (wall clock: ${streamLifetimeMs}ms), so ` +
            `it was treated as stalled. Set ${QWEN_STREAM_MAX_LIFETIME_MS_ENV}=0 ` +
            `to turn this check off; raising it does not change the window.`,
    );
    this.name = 'StreamLifetimeExceededError';
  }
}

/**
 * Resolve a stream-guard timeout (ms). Precedence, for both guards: explicit
 * `ContentGeneratorConfig` field (programmatic, wins — including `0` to
 * disable) > the env deployment knob > the built-in default. A malformed env
 * value is ignored (with a `console.warn`) rather than failing the request.
 */
function resolveStreamGuardMs(
  fromConfig: number | undefined,
  configLabel: string,
  envName: string,
  defaultMs: number,
): number {
  // 1. Explicit config field (programmatic) wins:
  //    - `<= 0` disables the watchdog (downstream `> 0` guards skip it).
  //    - Values above the JS timer ceiling are rejected: setTimeout silently
  //      compresses them to 1ms, which would fire near-immediately.
  //    - NaN/Infinity/non-integer are invalid.
  if (typeof fromConfig === 'number') {
    if (
      Number.isInteger(fromConfig) &&
      fromConfig <= MAX_STREAM_GUARD_TIMEOUT_MS
    ) {
      return fromConfig;
    }
    // eslint-disable-next-line no-console
    console.warn(
      `[qwen-code] Ignoring out-of-range ${configLabel}=${fromConfig} ` +
        `(expected an integer in (-∞, ${MAX_STREAM_GUARD_TIMEOUT_MS}]); ` +
        `falling back to ${envName}/default.`,
    );
  }
  // 2. Env deployment knob. Strict decimal integer only — reject hex/scientific
  //    notation/floats/signs so a typo can't silently become a surprising
  //    timeout. `0` disables; values above the timer ceiling are rejected.
  const raw = process.env[envName];
  const trimmed = raw?.trim();
  if (trimmed) {
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed <= MAX_STREAM_GUARD_TIMEOUT_MS) {
        return parsed;
      }
    }
    // eslint-disable-next-line no-console
    console.warn(
      `[qwen-code] Ignoring invalid ${envName}="${raw}" ` +
        `(expected an integer of milliseconds in [0, ${MAX_STREAM_GUARD_TIMEOUT_MS}]); ` +
        `using default ${defaultMs}ms.`,
    );
  }
  return defaultMs;
}

export function resolveStreamIdleTimeoutMs(
  config: ContentGeneratorConfig,
): number {
  return resolveStreamGuardMs(
    config.streamIdleTimeoutMs,
    'streamIdleTimeoutMs',
    QWEN_STREAM_IDLE_TIMEOUT_MS_ENV,
    DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  );
}

export function resolveStreamMaxLifetimeMs(
  config: ContentGeneratorConfig,
): number {
  return resolveStreamGuardMs(
    config.streamMaxLifetimeMs,
    'streamMaxLifetimeMs',
    QWEN_STREAM_MAX_LIFETIME_MS_ENV,
    DEFAULT_STREAM_MAX_LIFETIME_MS,
  );
}

/**
 * Wraps a streaming chunk source with two guards. The inactivity watchdog: if
 * no chunk arrives for `idleMs`, `abortRequest()` is invoked (to abort the
 * underlying request and free the socket) and the iterator throws — a user
 * `AbortError` when the parent signal was cancelled, otherwise a retryable
 * ETIMEDOUT. The idle timer resets on every chunk (including
 * thinking/reasoning deltas), so an actively streaming model is never
 * interrupted by it. The lifetime cap does NOT reset: once the stream has
 * accumulated `maxLifetimeMs` of upstream-wait time (the time spent blocked
 * on the source, never the consumer's time after a yield) without
 * completing, the iterator throws the same way — the bound a drip-fed
 * stream cannot reset (issue #8597). `<= 0` disables each guard
 * independently.
 *
 * With `contentChars` (the characters of new content a chunk carries) and the
 * lifetime cap on, every STREAM_PROGRESS_WINDOW_MS of upstream wait must also
 * bring STREAM_PROGRESS_MIN_CHARS of content, or the stream is cut the same
 * way as stalled. Without it only the cap applies.
 */
export async function* withStreamGuards<T>(
  source: AsyncIterable<T>,
  idleMs: number,
  maxLifetimeMs: number,
  abortRequest: () => void,
  parentSignal: AbortSignal | undefined,
  contentChars?: (chunk: T) => number,
): AsyncGenerator<T> {
  // Both guards off: pass the source through untouched. The caller's
  // `idleMs > 0 || maxLifetimeMs > 0` already prevents this, but the invariant
  // must live here too — with both `<= 0`, `wait` computes to `Infinity` and
  // Node clamps `setTimeout(Infinity)` to ~1ms, so every stream would die
  // instantly with a bogus lifetime error.
  if (idleMs <= 0 && maxLifetimeMs <= 0) {
    yield* source;
    return;
  }
  const it = source[Symbol.asyncIterator]();
  // Monotonic, never `Date.now()`: an NTP step must not kill a healthy
  // generation on the next iteration (a forward jump) nor silently disable
  // the cap until the clock catches up (a backward jump) — the hang this
  // guard exists to bound. The timer below checks its deadline against this
  // clock too.
  const streamStartedAt = performance.now();
  // The lifetime cap is on ACCUMULATED UPSTREAM-WAIT — the wall-clock time
  // this loop spends blocked in `await it.next()`. It is deliberately NOT
  // end-to-end delivery time: an upstream that finished and buffered its
  // chunks owes nothing, however slowly the consumer drains (a paused IDE
  // client, a big TUI render), and a stream whose terminal `done` resolves
  // at the boundary completes rather than becoming a retry. The cap only
  // bites while the consumer is actually waiting on the model — which is
  // exactly where #8597's drip-fed, never-completing stream spends its time.
  let upstreamMs = 0;
  let chunksReceived = 0;
  // Checked only when a chunk arrives, after its characters are added: a
  // stream that sends nothing is the idle watchdog's case, and an argument a
  // provider withheld through a long silence counts in the window it lands in.
  const progressWindow = contentChars !== undefined && maxLifetimeMs > 0;
  let windowStartMs = 0;
  let windowChars = 0;
  // One timer per stream instead of one per chunk: each wait only moves the
  // deadline, and the timer re-arms when it fires before it. The deadline
  // never moves earlier (the idle part restarts later, and the lifetime part
  // grows by the consumer's time), so the armed timer is never late.
  let deadline = 0;
  let lifetimeOwnsDeadline = false;
  let rejectWait: ((reason: Error) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onTimer = () => {
    timer = undefined;
    // Fired while the consumer holds a chunk: the next wait re-arms.
    if (rejectWait === undefined) return;
    const now = performance.now();
    if (now < deadline) {
      timer = setTimeout(onTimer, deadline - now);
      timer.unref?.();
      return;
    }
    if (parentSignal?.aborted) {
      // Plain Error (not DOMException) so error redaction's prototype
      // clone cannot corrupt it; name 'AbortError' satisfies isAbortError.
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      rejectWait(abortErr);
    } else if (lifetimeOwnsDeadline) {
      abortRequest();
      rejectWait(
        new StreamLifetimeExceededError(
          maxLifetimeMs,
          chunksReceived,
          now - streamStartedAt,
        ),
      );
    } else {
      abortRequest();
      rejectWait(
        new StreamInactivityTimeoutError(
          idleMs,
          chunksReceived,
          now - streamStartedAt,
        ),
      );
    }
  };
  try {
    while (true) {
      const remainingMs =
        maxLifetimeMs > 0
          ? maxLifetimeMs - upstreamMs
          : Number.POSITIVE_INFINITY;
      // The upstream-wait budget is already spent; a further wait can only
      // lose, so fail it here (the lifetime timer below normally wins first).
      if (remainingMs <= 0) {
        // Same precedence as the timer below: a user cancellation wins over
        // the cap's retryable ETIMEDOUT.
        if (parentSignal?.aborted) {
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        abortRequest();
        throw new StreamLifetimeExceededError(
          maxLifetimeMs,
          chunksReceived,
          performance.now() - streamStartedAt,
        );
      }
      const nextPromise = it.next();
      const awaitedAt = performance.now();
      // The caller wraps only when at least one guard is positive, so at
      // least one of these is finite.
      const idleIn = idleMs > 0 ? idleMs : Number.POSITIVE_INFINITY;
      const wait = Math.max(Math.min(idleIn, remainingMs), 0);
      deadline = awaitedAt + wait;
      lifetimeOwnsDeadline = remainingMs <= idleIn;
      if (timer === undefined) {
        timer = setTimeout(onTimer, wait);
        timer.unref?.();
      }
      let result: IteratorResult<T>;
      try {
        result = await new Promise<IteratorResult<T>>((resolve, reject) => {
          rejectWait = reject;
          // Also handles the orphaned next() rejecting once abortRequest()
          // aborts the request, so that is never an unhandled rejection.
          nextPromise.then(resolve, reject);
        });
      } finally {
        rejectWait = undefined;
      }
      if (result.done) return;
      // Charge only the time this chunk took to arrive — the upstream
      // latency — never the time the consumer spent after the previous yield.
      upstreamMs += performance.now() - awaitedAt;
      chunksReceived += 1;
      if (progressWindow) {
        // A window closes as soon as it holds enough content, so a stall is
        // caught one window after the last progress, not at a fixed boundary.
        windowChars += contentChars(result.value);
        if (windowChars >= STREAM_PROGRESS_MIN_CHARS) {
          windowStartMs = upstreamMs;
          windowChars = 0;
        } else if (upstreamMs - windowStartMs >= STREAM_PROGRESS_WINDOW_MS) {
          abortRequest();
          throw new StreamLifetimeExceededError(
            maxLifetimeMs,
            chunksReceived,
            performance.now() - streamStartedAt,
            windowChars,
          );
        }
      }
      yield result.value;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    abortRequest();
    try {
      await it.return?.();
    } catch {
      // The abort above is the cleanup that matters; ignore return failures.
    }
  }
}
