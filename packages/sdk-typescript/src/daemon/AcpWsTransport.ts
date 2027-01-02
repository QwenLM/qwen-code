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
import { DaemonTransportClosedError } from './DaemonTransport.js';
import {
  allocateSyntheticEventId,
  denormalizeAcpNotification,
  permissionRequestToEvent,
  type JsonRpcNotification,
} from './AcpEventDenormalizer.js';
import {
  matchRoute,
  synthesizeResponse,
  jsonRpcErrorToHttpStatusWithData,
  isRecord,
} from './acpTransportUtils.js';
import { normalizeCapabilityFeatures } from './capabilities-cache.js';

// ---------------------------------------------------------------------------
// JSON-RPC message types
// ---------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: JsonRpcResponse) => void;
  reject: (reason: Error) => void;
  signal?: AbortSignal;
  sessionId?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum queued events per generator before drop-oldest. */
const MAX_GENERATOR_QUEUE_SIZE = 256;

/** Default timeout for the initialize handshake (ms). */
const INIT_TIMEOUT_MS = 30_000;

/** Options for {@link AcpWsTransport}. */
export interface AcpWsTransportOptions {
  /**
   * Optional WebSocket subprotocol provider invoked before every connect
   * attempt (for example, minting a single-use Managed Agent `/acp` ticket and
   * returning `['qwen-ws', 'qwen-bearer.<ticket>']`).
   */
  getProtocols?: () => readonly string[] | Promise<readonly string[]>;
  /**
   * Optional handler for non-JSON-RPC Client-MCP frames (`mcp_registered`,
   * `mcp_unregistered`, `mcp_message`, `mcp_error`) multiplexed on `/acp`.
   */
  onMcpFrame?: (frame: Record<string, unknown>) => void;
}

// ---------------------------------------------------------------------------
// AcpWsTransport
// ---------------------------------------------------------------------------

/**
 * WebSocket-based ACP transport. Multiplexes all requests over a
 * single WS connection using JSON-RPC 2.0 framing.
 *
 * Lazy-init: the WebSocket connection is established on the first
 * `fetch()` call. An `initialize` JSON-RPC request is sent on connect. Daemon
 * capabilities use REST discovery, with the initialize result retained only
 * as a fallback for ACP-only deployments.
 *
 * **Browser authentication**: Because browser `WebSocket` cannot attach custom
 * headers, callers in browser contexts can supply `options.getProtocols` (e.g.
 * single-use Managed Agent ticket subprotocols `['qwen-ws', 'qwen-bearer.<ticket>']`
 * or Daemon bearer subprotocols). Without it, browser connections omit auth headers.
 */
export class AcpWsTransport implements DaemonTransport {
  private readonly wsUrl: string;
  private readonly token: string | undefined;
  private readonly options: AcpWsTransportOptions | undefined;

  private ws: WebSocket | null = null;
  private _connected = false;
  private _disposed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  /**
   * Shared notification stream. Every JSON-RPC notification that
   * arrives on the WS is denormalized into a `DaemonEvent` and
   * pushed into this array of listeners. `subscribeEvents` registers
   * a per-session filter.
   */
  private readonly notificationListeners = new Set<
    (event: DaemonEvent) => void
  >();

  /**
   * Active async generators. Aborted when the WS closes so parked
   * generators throw `DaemonTransportClosedError` instead of hanging.
   */
  private readonly _activeGenerators = new Set<AbortController>();

  /** Cached `initialize` result for `GET /capabilities`. */
  private initResult: unknown = undefined;
  private initPromise: Promise<void> | undefined = undefined;

  readonly type = 'acp-ws' as const;
  readonly supportsReplay = false;
  readonly restFetch: typeof globalThis.fetch;

  constructor(
    wsUrl: string,
    token?: string,
    restFetch?: typeof globalThis.fetch,
    options?: AcpWsTransportOptions,
  ) {
    this.wsUrl = wsUrl;
    this.token = token;
    this.options = options;
    // Resolve globalThis.fetch lazily so the transport still constructs in
    // environments where fetch only exists later (or is injected per call).
    this.restFetch =
      restFetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  get connected(): boolean {
    return this._connected && !this._disposed;
  }

  /**
   * Send a non-JSON-RPC Client-MCP frame (`mcp_register`, `mcp_unregister`,
   * `mcp_message`) over the active WebSocket connection.
   */
  sendMcpFrame(frame: Record<string, unknown>): boolean {
    if (this._disposed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  async fetch(
    url: string,
    init: RequestInit,
    _opts?: DaemonTransportFetchOptions,
  ): Promise<Response> {
    if (this._disposed) throw new DaemonTransportClosedError();

    // Ensure WS is connected and initialized.
    await this.ensureConnected();

    // Parse the URL to extract the path relative to the base.
    const parsedUrl = new URL(url);
    const path = parsedUrl.pathname;

    // Parse the body if present.
    let body: unknown;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }

    const httpMethod = (init.method ?? 'GET').toUpperCase();

    // Match against the route table.
    const match = matchRoute(path, httpMethod);
    if (!match) {
      // Unrecognized route — fall through with an error response.
      return synthesizeResponse(404, {
        error: `No ACP mapping for ${httpMethod} ${path}`,
      });
    }

    const { mapping, segments } = match;

    // The ACP initialize result has a different schema from the daemon
    // capabilities envelope. Prefer the REST discovery response when this
    // transport was constructed with a REST fetch (as negotiateTransport
    // does), and retain the initialize result only as an ACP-only fallback.
    // The envelope must actually carry a `features` array: a reverse proxy
    // or SPA can answer 200 with HTML for unknown paths, and accepting that
    // body would resurface the very `caps.features` TypeError this path
    // exists to avoid.
    if (mapping.method === '_capabilities') {
      try {
        const response = await this.restFetch(url, init);
        if (!response.ok) {
          if (response.status !== 404) return response;
        } else {
          const envelope: unknown = await response.clone().json();
          if (
            isRecord(envelope) &&
            normalizeCapabilityFeatures(envelope['features']) !== undefined
          ) {
            return response;
          }
        }
      } catch {
        // ACP-only deployments can still use the initialize fallback.
      }
      return synthesizeResponse(200, {
        ...(isRecord(this.initResult) ? this.initResult : {}),
        v: 1,
        features: [],
      });
    }

    // For notifications, send and return 204 immediately.
    if (mapping.notification) {
      const params = mapping.extractParams(
        segments,
        body,
        httpMethod,
        parsedUrl.searchParams,
      );
      const notifMeta = extractHeaderMeta(init.headers);
      if (notifMeta) {
        params['_meta'] = {
          ...(isRecord(params['_meta']) ? params['_meta'] : {}),
          ...notifMeta,
        };
      }
      this.sendNotification(mapping.method, params);
      return synthesizeResponse(204, null);
    }

    // Normal request-response.
    const params = mapping.extractParams(
      segments,
      body,
      httpMethod,
      parsedUrl.searchParams,
    );

    // Forward per-request headers as JSON-RPC _meta so the server can
    // see X-Qwen-Client-Id and similar metadata that HTTP transports
    // carry natively.
    const headerMeta = extractHeaderMeta(init.headers);
    if (headerMeta) {
      params['_meta'] = {
        ...(isRecord(params['_meta']) ? params['_meta'] : {}),
        ...headerMeta,
      };
    }

    const response = await this.sendRequest(
      mapping.method,
      params,
      init.signal ?? undefined,
      // Extract sessionId for abort→cancel forwarding.
      typeof (params as { sessionId?: unknown }).sessionId === 'string'
        ? (params as { sessionId: string }).sessionId
        : undefined,
    );

    if (response.error) {
      const errorData = response.error.data;
      const status =
        isRecord(errorData) && typeof errorData['httpStatus'] === 'number'
          ? errorData['httpStatus']
          : jsonRpcErrorToHttpStatusWithData(
              response.error.code,
              response.error.data,
            );
      return synthesizeResponse(status, {
        error: response.error.message,
        ...(response.error.data != null ? { data: response.error.data } : {}),
      });
    }

    const status = mapping.responseStatus ?? 200;
    return synthesizeResponse(status, status === 204 ? null : response.result);
  }

  async *subscribeEvents(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    if (this._disposed) throw new DaemonTransportClosedError();

    // NOTE: `opts.epoch` / `opts.onEpoch` do NOT apply to this transport.
    // The WS stream has no `Last-Event-ID` resume mechanism (it filters a
    // live shared notification stream, never replays), so there is no
    // stale-cursor problem for the epoch token to solve and no HTTP
    // response headers to learn the epoch from. Intentionally ignored
    // rather than silently mis-applied — same policy as `maxQueued` and the
    // REST SSE lifecycle fields (`clientId`, `sseConnectReason`,
    // `previousSseStreamId`, `onSseStreamAccepted`), which are likewise
    // REST-only and unused here.

    await this.ensureConnected();

    // Track this generator so we can abort it when the WS closes.
    const genAbort = new AbortController();
    this._activeGenerators.add(genAbort);

    // Create a queue that the notification listener pushes into.
    // Capped at MAX_GENERATOR_QUEUE_SIZE with drop-oldest to prevent
    // unbounded memory growth if the consumer is slow.
    const queue: DaemonEvent[] = [];
    let resolve: (() => void) | null = null;
    let done = false;

    const listener = (event: DaemonEvent) => {
      // Filter by session: if the event has a sessionId, only yield
      // if it matches. Workspace-scoped events (no sessionId) pass.
      const data = event.data;
      if (isRecord(data)) {
        const evtSessionId = data['sessionId'];
        if (
          typeof evtSessionId === 'string' &&
          evtSessionId.length > 0 &&
          evtSessionId !== sessionId
        ) {
          return;
        }
      }
      // Drop oldest if queue is full.
      if (queue.length >= MAX_GENERATOR_QUEUE_SIZE) {
        queue.shift();
      }
      queue.push(event);
      if (resolve) {
        resolve();
        resolve = null;
      }
    };

    this.notificationListeners.add(listener);

    // Wire abort to cleanup.
    const onAbort = () => {
      done = true;
      this.notificationListeners.delete(listener);
      if (resolve) {
        resolve();
        resolve = null;
      }
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        this._activeGenerators.delete(genAbort);
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    // Also wire the generator-level abort (fired on WS close).
    genAbort.signal.addEventListener('abort', onAbort, { once: true });

    try {
      opts.onEventStreamReady?.();
      while (!done && !this._disposed) {
        // Check if the generator was aborted (WS close).
        if (genAbort.signal.aborted) {
          throw new DaemonTransportClosedError(
            'WebSocket closed while generator was active',
          );
        }
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        // Wait for the next event.
        await new Promise<void>((r) => {
          resolve = r;
        });
        // Re-check abort after waking up.
        if (genAbort.signal.aborted) {
          throw new DaemonTransportClosedError(
            'WebSocket closed while generator was active',
          );
        }
      }
    } finally {
      this._activeGenerators.delete(genAbort);
      this.notificationListeners.delete(listener);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      genAbort.signal.removeEventListener('abort', onAbort);
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._connected = false;

    // Reject all pending requests.
    for (const [, pending] of this.pending) {
      pending.reject(new DaemonTransportClosedError());
    }
    this.pending.clear();

    // Abort all active generators.
    for (const ac of this._activeGenerators) {
      ac.abort();
    }

    // Close the WebSocket.
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close(1000, 'transport disposed');
      } catch {
        /* already closed */
      }
    }
  }

  // -- Internal ----------------------------------------------------------

  private async ensureConnected(): Promise<void> {
    if (this._connected) return;
    if (this.initPromise) {
      await this.initPromise;
      return;
    }

    // Reset on failure so the next call retries instead of parking
    // on a permanently rejected promise.
    this.initPromise = this.connect().catch((err) => {
      this.initPromise = undefined;
      throw err;
    });
    await this.initPromise;
  }

  private async connect(): Promise<void> {
    let customProtocols: readonly string[] | undefined;
    if (this.options?.getProtocols) {
      let protocolTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        customProtocols = await Promise.race([
          Promise.resolve(this.options.getProtocols()),
          new Promise<never>((_resolve, reject) => {
            protocolTimer = setTimeout(() => {
              reject(
                new DaemonTransportClosedError(
                  `WebSocket protocol resolution timed out after ${INIT_TIMEOUT_MS}ms`,
                ),
              );
            }, INIT_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (protocolTimer !== undefined) {
          clearTimeout(protocolTimer);
        }
      }
    }
    if (this._disposed) {
      throw new DaemonTransportClosedError();
    }

    return new Promise<void>((resolveConnect, rejectConnect) => {
      // Subprotocol auth works identically in browsers and Node (e.g. Managed
      // Agent single-use tickets `['qwen-ws', 'qwen-bearer.<ticket>']`).
      // Otherwise in Node >=22 we pass `Authorization: Bearer <token>` on the
      // upgrade request; in browsers without `getProtocols`, connect without
      // custom headers.
      const isBrowser =
        typeof globalThis.window !== 'undefined' &&
        typeof globalThis.window.document !== 'undefined';
      let ws: WebSocket;
      if (customProtocols && customProtocols.length > 0) {
        ws = new WebSocket(this.wsUrl, [...customProtocols]);
      } else if (isBrowser || !this.token) {
        ws = new WebSocket(this.wsUrl);
      } else {
        // Node: cast through unknown because DOM typings only declare
        // (url, protocols?) — Node accepts an options bag.
        ws = new (WebSocket as unknown as new (
          url: string,
          opts?: { headers?: Record<string, string> },
        ) => WebSocket)(this.wsUrl, {
          headers: { Authorization: `Bearer ${this.token}` },
        });
      }
      this.ws = ws;
      let initId: number | undefined;
      const detachSocket = (reason: string) => {
        if (initId !== undefined) {
          this.pending.delete(initId);
          initId = undefined;
        }
        if (this.ws === ws) {
          this._connected = false;
          this.ws = null;
        }
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close(1000, reason);
        } catch {
          /* already closed */
        }
      };

      // Timeout for the initialize handshake.
      const initTimeout = setTimeout(() => {
        if (this.ws !== ws) return;
        detachSocket('Initialize timeout');
        rejectConnect(
          new DaemonTransportClosedError(
            `WebSocket initialize timed out after ${INIT_TIMEOUT_MS}ms`,
          ),
        );
      }, INIT_TIMEOUT_MS);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this._connected = true;
        // Send initialize request.
        initId = this.nextId++;
        const initReq: JsonRpcRequest = {
          jsonrpc: '2.0',
          id: initId,
          method: 'initialize',
          params: {
            clientInfo: { name: 'qwen-code-sdk', version: '1.0.0' },
          },
        };
        this.pending.set(initId, {
          resolve: (response) => {
            clearTimeout(initTimeout);
            initId = undefined;
            if (this.ws !== ws) return;
            if (response.error) {
              detachSocket('Initialize failed');
              rejectConnect(
                new DaemonTransportClosedError(
                  `WebSocket initialize failed: ${response.error.message}`,
                ),
              );
              return;
            }
            this.initResult = response.result;
            resolveConnect();
          },
          reject: (err) => {
            clearTimeout(initTimeout);
            initId = undefined;
            rejectConnect(err);
          },
        });
        ws.send(JSON.stringify(initReq));
      };

      ws.onmessage = (event) => {
        if (this.ws !== ws) return;
        let msg: unknown;
        try {
          msg = JSON.parse(
            typeof event.data === 'string' ? event.data : String(event.data),
          );
        } catch {
          return; // ignore non-JSON messages
        }

        if (!isRecord(msg)) return;

        // Non-JSON-RPC Client-MCP frames multiplexed over `/acp` WebSocket.
        if (
          !('jsonrpc' in msg) &&
          typeof msg['type'] === 'string' &&
          msg['type'].startsWith('mcp_')
        ) {
          if (this.options?.onMcpFrame) {
            try {
              this.options.onMcpFrame(msg);
            } catch {
              /* swallow listener errors */
            }
          }
          return;
        }

        // JSON-RPC response (has numeric `id` field and no `method`).
        if (
          'id' in msg &&
          typeof msg['id'] === 'number' &&
          typeof msg['method'] !== 'string'
        ) {
          const pending = this.pending.get(msg['id'] as number);
          if (pending) {
            this.pending.delete(msg['id'] as number);
            pending.resolve(msg as unknown as JsonRpcResponse);
          }
          return;
        }

        // Agent→client permission request (has `method: 'session/request_permission'`).
        if (
          msg['method'] === 'session/request_permission' &&
          msg['jsonrpc'] === '2.0'
        ) {
          const daemonEvent = permissionRequestToEvent(
            msg,
            allocateSyntheticEventId(),
          );
          if (daemonEvent) {
            for (const listener of this.notificationListeners) {
              try {
                listener(daemonEvent);
              } catch {
                /* swallow listener errors */
              }
            }
          }
          return;
        }

        // JSON-RPC notification (no `id` field, has `method`).
        if (
          !('id' in msg) &&
          'method' in msg &&
          typeof msg['method'] === 'string' &&
          msg['jsonrpc'] === '2.0'
        ) {
          const notification = msg as unknown as JsonRpcNotification;
          const daemonEvent = denormalizeAcpNotification(notification);
          if (daemonEvent) {
            for (const listener of this.notificationListeners) {
              try {
                listener(daemonEvent);
              } catch {
                /* swallow listener errors */
              }
            }
          }
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        // Node WebSocket may only fire 'error' without 'close' on
        // connection refused / unreachable. Reject the connect
        // promise so the caller doesn't hang forever.
        if (!this._connected) {
          clearTimeout(initTimeout);
          detachSocket('Connection failed');
          rejectConnect(
            new DaemonTransportClosedError('WebSocket connection failed'),
          );
        }
      };

      ws.onclose = (event) => {
        clearTimeout(initTimeout);
        if (this.ws !== ws) return;
        this._connected = false;
        this.ws = null;
        this.initPromise = undefined;

        const closeError = new DaemonTransportClosedError(
          `WebSocket closed: ${event.code} ${event.reason}`,
        );

        // Reject all pending requests.
        for (const [, pending] of this.pending) {
          pending.reject(closeError);
        }
        this.pending.clear();

        // Abort all active generators so they throw instead of parking.
        for (const ac of this._activeGenerators) {
          ac.abort();
        }

        // If we never connected, reject the connect promise.
        if (!this._disposed) {
          rejectConnect(closeError);
        }
      };
    });
  }

  private sendNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const msg: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params,
    };
    this.ws.send(JSON.stringify(msg));
  }

  private async sendRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<JsonRpcResponse> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new DaemonTransportClosedError();
    }

    const id = this.nextId++;
    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      // Wire abort signal: if the caller aborts a prompt request,
      // send a cancel notification.
      let onAbort: (() => void) | undefined;
      if (signal) {
        onAbort = () => {
          this.pending.delete(id);
          if (sessionId && method === 'session/prompt') {
            this.sendNotification('session/cancel', {
              sessionId,
              _meta: {
                'qwen.cancelReason': 'interrupted',
              },
            });
          }
          reject(new DOMException('The operation was aborted', 'AbortError'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (response) => {
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
          resolve(response);
        },
        reject: (err) => {
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
          reject(err);
        },
      });

      this.ws!.send(JSON.stringify(req));
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Headers forwarded from per-request `init.headers` into JSON-RPC `_meta`. */
const FORWARDED_HEADERS = ['x-qwen-client-id'] as const;

/**
 * Extract metadata-relevant headers from `RequestInit.headers` and
 * return them as a plain object suitable for merging into `_meta`.
 * Returns `undefined` when no relevant headers are present.
 */
function extractHeaderMeta(
  headers: HeadersInit | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;

  const meta: Record<string, string> = {};

  const get = (key: string): string | undefined => {
    if (headers instanceof Headers) return headers.get(key) ?? undefined;
    if (Array.isArray(headers)) {
      const pair = headers.find(([k]) => k.toLowerCase() === key.toLowerCase());
      return pair ? pair[1] : undefined;
    }
    // Plain object
    const h = headers as Record<string, string>;
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() === key.toLowerCase()) return h[k];
    }
    return undefined;
  };

  for (const hdr of FORWARDED_HEADERS) {
    const value = get(hdr);
    if (value !== undefined) {
      // Normalize header name to a camelCase _meta key.
      // 'x-qwen-client-id' → 'clientId'
      if (hdr === 'x-qwen-client-id') {
        meta['clientId'] = value;
      }
    }
  }

  return Object.keys(meta).length > 0 ? meta : undefined;
}
