/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from './types.js';

// ---------------------------------------------------------------------------
// Transport abstraction layer
// ---------------------------------------------------------------------------

/**
 * Options for {@link DaemonTransport.fetch}. Mirrors the subset of
 * per-call tuning knobs that `DaemonClient.fetchWithTimeout` supports.
 */
export interface DaemonTransportFetchOptions {
  /** Per-call timeout in ms. `0` = no timeout. */
  timeout?: number;
}

export type DaemonSseConnectReason =
  | 'initial'
  | 'resume'
  | 'prompt_restart'
  | 'stream_end'
  | 'transport_error'
  | 'state_resync'
  | 'unknown';

/**
 * Options for {@link DaemonTransport.subscribeEvents}. Mirrors
 * `DaemonClient.SubscribeOptions` — the transport layer consumes
 * these to build the appropriate wire representation (SSE query
 * params, JSON-RPC params, etc.).
 */
export interface DaemonTransportSubscribeOptions {
  /**
   * Optional workspace cwd/selector for workspace-scoped sessions. Forwarded
   * on multiplexed SSE subscriptions so the daemon resolves the exact
   * workspace runtime without falling back to the primary runtime.
   */
  workspaceCwd?: string;
  /** Resume from after this event id (`Last-Event-ID` for REST/SSE). */
  lastEventId?: number;
  /**
   * Epoch token of the bus that produced {@link lastEventId}. Sent as the
   * `X-Qwen-Event-Epoch` request header alongside `Last-Event-ID`; a daemon
   * whose bus epoch differs forces a `state_resync_required` (reason
   * `epoch_reset`, detail `epoch_mismatch`) instead of resuming from a
   * stale cursor. Ignored when {@link lastEventId} is absent.
   */
  epoch?: string;
  /**
   * Invoked with the daemon's current epoch token when the transport learns
   * it from the `X-Qwen-Event-Epoch` response header. Callers persist it and
   * hand it back via {@link epoch} on reconnect.
   */
  onEpoch?: (epoch: string) => void;
  /** Per-subscriber backlog cap (SSE `?maxQueued=N`). */
  maxQueued?: number;
  /** Client identity used by REST/SSE. Ignored by ACP transports. */
  clientId?: string;
  /** Diagnostic-only REST/SSE connection reason. */
  sseConnectReason?: DaemonSseConnectReason;
  /** Diagnostic-only predecessor for the next REST/SSE stream. */
  previousSseStreamId?: string;
  /** Called after a REST/SSE handshake is accepted. */
  onSseStreamAccepted?: (streamId: string | undefined) => void;
  /** Called when the subscription is ready to receive session events. */
  onEventStreamReady?: () => void;
  /**
   * Stable identity of this subscriber across reconnects (the view that
   * owns the subscription, e.g. the main session view vs a split pane).
   * REST/SSE uses it to order same-session slot takeovers
   * deterministically (the lower id keeps the slot), so two views of one
   * session cannot trade the live stream on every reconnect. Ignored by
   * ACP transports.
   */
  subscriberId?: string;
  /**
   * Whether the request path to the daemon carries `Last-Event-ID`
   * end-to-end. Defaults to true. A host whose proxy cannot forward the
   * header (e.g. a cross-origin preflight that strips it) must pass
   * `false`: the daemon reads a cursorless replay request as a fresh
   * live-only subscription, so the REST transport skips the catch-up
   * parking and keeps the subscription continuous instead of losing
   * every event emitted between cycles. Ignored by ACP transports.
   */
  replayAvailable?: boolean;
  /** Aborts the subscription cleanly. */
  signal?: AbortSignal;
  /**
   * Time allowed to establish the session event stream. A waiter joining an
   * in-flight shared connection uses its own timer for that wait rather than
   * cancelling the shared connection. The long-lived event body is NOT timed.
   * `0` or `undefined` = no connect timeout.
   */
  connectTimeoutMs?: number;
  /**
   * Opt out of the REST/SSE live-stream budget. For temporary
   * SDK-internal subscriptions (the blocking turn await in
   * `DaemonClient.prompt`): they must never be parked in catch-up
   * cycles, because their consumer rejects the moment the stream
   * ends — a demotion would surface as a prompt failure while the
   * daemon is still generating. Ignored by ACP transports.
   */
  budgetExempt?: boolean;
  /**
   * Read-idle watchdog threshold in ms for SSE streams. When zero bytes
   * (including `: heartbeat` comments) arrive within this window, the
   * transport cancels the stalled reader and throws
   * `DaemonSseIdleTimeoutError`. Pass `0` to disable; omitted uses the
   * transport default (`DEFAULT_SSE_READ_IDLE_TIMEOUT_MS`, 45s).
   */
  sseReadIdleTimeoutMs?: number;
  /**
   * Invoked whenever non-empty bytes arrive on the underlying event stream
   * (including `: heartbeat` comments).
   */
  onActivity?: () => void;
  /**
   * Minimum wire-activity timestamp (epoch ms) required for a shared
   * multiplexed SSE connection to be reused. If the current physical mux
   * stream has not received bytes at or after this timestamp, the multiplexer
   * aborts it and opens one fresh shared stream for reconnecting subscribers.
   */
  minStreamActivityAt?: number;
}

/** Transport type discriminant. */
export type DaemonTransportType = 'rest' | 'acp-http' | 'acp-ws';

/**
 * Pluggable transport for the daemon SDK.
 *
 * The default transport (`RestSseTransport`) speaks the existing
 * `qwen serve` REST+SSE surface. ACP transports (`AcpHttpTransport`,
 * `AcpWsTransport`) map the same URL-shaped calls to JSON-RPC over
 * HTTP or WebSocket, synthesizing standard `Response` objects so
 * `DaemonClient` needs no control-flow changes.
 */
export interface DaemonTransport {
  /** Native HTTP fetch used by REST-only daemon endpoints. */
  readonly restFetch?: typeof globalThis.fetch;

  /**
   * Issue an HTTP-shaped request. REST transports delegate to the
   * underlying `fetch`; ACP transports translate the URL + body into
   * a JSON-RPC request and synthesize a `Response`.
   */
  fetch(
    url: string,
    init: RequestInit,
    opts?: DaemonTransportFetchOptions,
  ): Promise<Response>;

  /**
   * Open a session event stream. REST transports open an SSE
   * connection; ACP transports filter a shared notification stream
   * by session id.
   */
  subscribeEvents(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions,
  ): AsyncGenerator<DaemonEvent>;

  /** Transport family discriminant. */
  readonly type: DaemonTransportType;

  /**
   * Whether this transport supports `Last-Event-ID` replay. SSE
   * transports return `true`; WebSocket transports return `false`
   * (notifications are fire-and-forget on the WS).
   */
  readonly supportsReplay: boolean;

  /**
   * Whether the underlying connection is currently open. Stateless
   * transports (REST) always return `true`.
   */
  readonly connected: boolean;

  /**
   * Optional hook for transports that support capability-negotiated SSE
   * multiplexing (e.g. `RestSseTransport` and wrapper transports forwarding
   * to it). No-op or omitted on transports that do not use REST SSE mux.
   */
  setMultiplexEnabled?(enabled: boolean): void;

  /**
   * Release any underlying connection resources (WebSocket close,
   * SSE abort, etc.). Idempotent — safe to call multiple times.
   */
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Transport errors
// ---------------------------------------------------------------------------

/**
 * Thrown when an operation is attempted on a transport whose
 * connection has been closed (disposed, WS close, etc.).
 */
export class DaemonTransportClosedError extends Error {
  constructor(message?: string) {
    super(message ?? 'Transport connection closed');
    this.name = 'DaemonTransportClosedError';
  }
}
