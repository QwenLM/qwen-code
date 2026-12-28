/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Abort/turn/prompt helpers shared by DaemonClient and DaemonSessionClient.
 * Extracted verbatim from DaemonClient.ts so the client file stays under its
 * size ratchet; DaemonClient re-exports the public ones, so existing
 * `import { … } from './DaemonClient.js'` sites keep working.
 */

import { DaemonHttpError } from './DaemonHttpError.js';
import type {
  DaemonEvent,
  DaemonSessionAttachmentData,
  DaemonSessionAttachmentReference,
  PromptResult,
} from './types.js';
import type { NonBlockingPromptAccepted } from './DaemonClient.js';

/** Release an unread response without masking the caller's result or error. */
export async function discardResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Best effort, including when the transport has already closed the body.
  }
}

/**
 * `AbortSignal.timeout` is in every Node version this package supports
 * (`engines.node >=22.0.0` ships it natively). The feature-detect below
 * is defensive against non-Node runtimes — browsers / edge workers /
 * stripped-down V8 hosts that may consume the SDK and ship an
 * incomplete `AbortSignal` shape.
 */
// Production callers go through DaemonClient's fetchWithTimeout.
// The polyfill branch only fires on
// runtimes where `AbortSignal.timeout` isn't natively available
// (non-Node hosts), which can't easily be exercised from the public
// API surface in unit tests.
export function abortTimeout(ms: number): AbortSignal {
  const tFn = (
    AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }
  ).timeout;
  if (typeof tFn === 'function') return tFn.call(AbortSignal, ms);
  const ctrl = new AbortController();
  // `.unref()` so a fast-resolving fetch doesn't keep the event loop
  // alive waiting for this timer to fire (the call is `await`-ed so
  // a long-lived event loop is the caller's problem, not ours).
  // Also clear the timer when the controller aborts via another path
  // (the composed callerSignal aborts first) so we don't accumulate
  // pending timers across many fast calls in the polyfill path.
  // Native `AbortSignal.timeout()` aborts with a DOMException whose
  // `name === 'TimeoutError'` (per WHATWG). Constructor signature is
  // `new DOMException(message, name)` — calling `new DOMException(
  // 'TimeoutError')` would set the *message* to "TimeoutError" and
  // leave `name` at its default ("Error"), so callers doing
  // `if (err.name === 'TimeoutError')` would see the polyfill
  // differently from the native runtime.
  const handle = setTimeout(
    () => ctrl.abort(new DOMException('timeout', 'TimeoutError')),
    ms,
  );
  if (typeof handle === 'object' && handle && 'unref' in handle) {
    (handle as { unref: () => void }).unref();
  }
  ctrl.signal.addEventListener(
    'abort',
    () => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
    { once: true },
  );
  return ctrl.signal;
}

/**
 * `AbortSignal.any` is available natively in every Node version this
 * package supports (`engines.node >=22.0.0` ships it). The polyfill
 * branch below is defensive against non-Node runtimes (browsers /
 * edge workers / stripped-down V8 hosts) that may consume the SDK
 * and lack `AbortSignal.any` — without it those callers would throw
 * `TypeError: AbortSignal.any is not a function` on every
 * non-streaming method.
 *
 * The polyfill creates a fresh controller and forwards the first abort
 * from any input signal, including any that are already aborted at call
 * time. It does NOT support every native edge-case (cleanup of remaining
 * listeners after the first fire is best-effort), but for `fetch`-style
 * single-shot use the difference is invisible.
 */
// Exported solely for direct unit testing — see note on `abortTimeout`.
export function composeAbortSignals(signals: AbortSignal[]): AbortSignal {
  const anyFn = (
    AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }
  ).any;
  if (typeof anyFn === 'function') return anyFn.call(AbortSignal, signals);
  const ctrl = new AbortController();
  // Track per-input listener so we can detach them all on the FIRST
  // abort (whichever input fires). Without this, callers who reuse a
  // long-lived AbortSignal (e.g. a session-scope cancel signal that
  // never fires for the lifetime of the SDK client) accumulate one
  // listener per SDK call — slow leak that retains the closure +
  // controller of every prior call.
  const cleanups: Array<() => void> = [];
  const detachAll = () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        /* swallow */
      }
    }
  };
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      detachAll();
      return ctrl.signal;
    }
    const onAbort = () => {
      ctrl.abort(s.reason);
      detachAll();
    };
    s.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => s.removeEventListener('abort', onAbort));
  }
  // Also detach if our composed controller aborts via some other path
  // (e.g. its consumer aborted independently — defense-in-depth).
  ctrl.signal.addEventListener('abort', detachAll, { once: true });
  return ctrl.signal;
}

/**
 * Check whether a daemon SSE event is a `turn_complete` or
 * `turn_error` matching `promptId`. Returns `PromptResult` on
 * `turn_complete`, throws `DaemonHttpError` on `turn_error`,
 * returns `undefined` for non-matching / unrelated events.
 *
 * Extracted so both `DaemonClient._awaitTurnComplete` (temporary SSE
 * fallback) and `DaemonSessionClient.prompt` (existing subscription
 * path) share the same matching logic.
 */
export function matchTurnEvent(
  event: DaemonEvent,
  promptId: string,
): PromptResult | undefined {
  if (event.type === 'turn_complete') {
    const data = event.data as {
      promptId?: string;
      stopReason?: string;
      branchPoint?: {
        assistantRecordUuid?: unknown;
        checkpointUuid?: unknown;
      };
    };
    if (data.promptId === promptId) {
      const stopReason = data.stopReason ?? 'end_turn';
      const candidate = data.branchPoint;
      const recordUuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const branchPoint =
        stopReason === 'end_turn' &&
        typeof candidate?.assistantRecordUuid === 'string' &&
        recordUuidPattern.test(candidate.assistantRecordUuid) &&
        typeof candidate.checkpointUuid === 'string' &&
        recordUuidPattern.test(candidate.checkpointUuid)
          ? {
              assistantRecordUuid: candidate.assistantRecordUuid,
              checkpointUuid: candidate.checkpointUuid,
            }
          : undefined;
      return {
        stopReason,
        ...(branchPoint ? { branchPoint } : {}),
      };
    }
  }
  if (event.type === 'turn_error') {
    const data = event.data as {
      promptId?: string;
      message?: string;
      code?: string;
    };
    if (data.promptId === promptId) {
      throw Object.assign(
        new DaemonHttpError(
          500,
          data.code ?? 'turn_error',
          data.message ?? 'Prompt failed',
        ),
        { _daemonTurnError: true as const },
      );
    }
  }
  return undefined;
}

export function isNonBlockingAccepted(
  result: NonBlockingPromptAccepted | PromptResult,
): result is NonBlockingPromptAccepted {
  return 'promptId' in result && 'lastEventId' in result;
}

export function parseAttachmentListResponse(
  body: unknown,
): DaemonSessionAttachmentReference[] {
  const attachments = (body as { attachments?: unknown } | null)?.attachments;
  return Array.isArray(attachments)
    ? (attachments as DaemonSessionAttachmentReference[])
    : [];
}

export async function decodeAttachmentResponse(
  res: Response,
): Promise<DaemonSessionAttachmentData> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  // This package also targets browsers, where Node's Buffer is absent.
  // Chunking keeps the spread call below the engine's argument limit.
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return {
    data: btoa(binary),
    mimeType: res.headers.get('content-type') ?? 'application/octet-stream',
  };
}

export function waitForAttachmentRequest<T>(
  request: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return request;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    request
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) {
      signal.removeEventListener('abort', onAbort);
      onAbort();
    }
  });
}
