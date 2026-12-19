/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isLoopbackHostname } from '../../services/daemonIdeConnection.js';
import {
  DAEMON_PROXY_BASE_URL,
  DAEMON_PROXY_MESSAGE_TYPES,
  type DaemonProxyAbortPayload,
  type DaemonProxyRequestPayload,
} from '../daemonProxyProtocol.js';

export interface ProxyWebviewTarget {
  postMessage(message: unknown): Thenable<boolean> | Promise<boolean> | void;
}

export interface DaemonProxyBindingTarget {
  baseUrl: string;
  token?: string;
}

interface InFlightProxyRequest {
  controller: AbortController;
  clientAborted: boolean;
  keepalive: boolean;
  graceTimer?: ReturnType<typeof setTimeout>;
}

interface WebviewProxyState {
  target: {
    baseUrl: string;
    token?: string;
  };
  inFlight: Map<string, InFlightProxyRequest>;
}

const MAX_CONCURRENT_REQUESTS = 128;
// A teardown request is in flight precisely because the webview is going away,
// so unbinding must not abort it; the grace period bounds how long a hung
// upstream may keep the host-side request alive afterwards.
const KEEPALIVE_TEARDOWN_GRACE_MS = 5_000;
const MAX_REQUEST_ID_LENGTH = 128;
// Keep each base64-encoded chunk well below reverse-proxy / WebSocket frame caps.
const MAX_CHUNK_BYTES = 256 * 1024;
const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~]{1,16}$/;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'cookie',
  'host',
  'keep-alive',
  'origin',
  'proxy-authorization',
  'proxy-connection',
  'referer',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'transfer-encoding',
]);

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 0x2f /* '/' */) {
    end--;
  }
  return end === url.length ? url : url.slice(0, end);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRequestPayload(data: unknown): DaemonProxyRequestPayload | null {
  if (!isRecord(data)) return null;
  const { requestId, method, url, headers, body, keepalive } = data;
  if (
    typeof requestId !== 'string' ||
    requestId.length === 0 ||
    requestId.length > MAX_REQUEST_ID_LENGTH
  ) {
    return null;
  }
  if (typeof method !== 'string' || !HTTP_METHOD_RE.test(method)) {
    return null;
  }
  if (typeof url !== 'string' || url.length === 0) {
    return null;
  }
  if (keepalive !== undefined && typeof keepalive !== 'boolean') {
    return null;
  }
  let parsedHeaders: Array<[string, string]> | undefined;
  if (headers !== undefined) {
    if (!Array.isArray(headers)) return null;
    parsedHeaders = [];
    for (const entry of headers) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string' ||
        typeof entry[1] !== 'string'
      ) {
        return null;
      }
      parsedHeaders.push([entry[0], entry[1]]);
    }
  }
  let parsedBody: DaemonProxyRequestPayload['body'];
  if (body !== undefined) {
    if (
      !isRecord(body) ||
      (body.encoding !== 'utf8' && body.encoding !== 'base64') ||
      typeof body.data !== 'string'
    ) {
      return null;
    }
    parsedBody = { encoding: body.encoding, data: body.data };
  }
  return {
    requestId,
    method,
    url,
    headers: parsedHeaders,
    body: parsedBody,
    keepalive: keepalive === true,
  };
}

function parseAbortPayload(data: unknown): DaemonProxyAbortPayload | null {
  if (!isRecord(data)) return null;
  if (
    typeof data.requestId !== 'string' ||
    data.requestId.length === 0 ||
    data.requestId.length > MAX_REQUEST_ID_LENGTH
  ) {
    return null;
  }
  return { requestId: data.requestId };
}

function resolveTargetUrl(rawUrl: string, targetBaseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TypeError('Invalid proxied daemon URL');
  }
  if (
    parsed.origin !== DAEMON_PROXY_BASE_URL ||
    !parsed.pathname.startsWith('/') ||
    parsed.pathname.startsWith('//')
  ) {
    throw new TypeError(
      'Proxied daemon requests must target the sentinel daemon origin',
    );
  }
  return `${targetBaseUrl}${parsed.pathname}${parsed.search}`;
}

async function safePostMessage(
  webview: ProxyWebviewTarget,
  message: unknown,
): Promise<boolean> {
  try {
    const result = await webview.postMessage(message);
    return result !== false;
  } catch {
    return false;
  }
}

/**
 * Extension-host HTTP/SSE relay for webviews that cannot reach the daemon's
 * loopback address directly (code-server, openvscode-server, browser
 * Codespaces, or IPv6-only port forwards).
 *
 * The daemon bearer token stays inside this host-side binding and is injected
 * only on outbound loopback requests to the bound daemon; it is never sent to
 * the webview.
 */
export class WebviewDaemonProxy {
  private readonly bindings = new Map<ProxyWebviewTarget, WebviewProxyState>();

  constructor(
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  ) {}

  bind(webview: ProxyWebviewTarget, target: DaemonProxyBindingTarget): void {
    const normalizedBaseUrl = stripTrailingSlashes(target.baseUrl);
    let hostname: string;
    try {
      hostname = new URL(normalizedBaseUrl).hostname;
    } catch {
      throw new Error(
        `Daemon proxy target must be a valid loopback URL: "${target.baseUrl}"`,
      );
    }
    if (!isLoopbackHostname(hostname)) {
      throw new Error(
        `Daemon proxy target must be a loopback address: "${target.baseUrl}"`,
      );
    }

    this.unbind(webview);
    this.bindings.set(webview, {
      target: {
        baseUrl: normalizedBaseUrl,
        token: target.token,
      },
      inFlight: new Map(),
    });
  }

  unbind(webview: ProxyWebviewTarget): void {
    const state = this.bindings.get(webview);
    if (!state) return;
    this.bindings.delete(webview);
    for (const entry of state.inFlight.values()) {
      if (entry.keepalive) {
        entry.graceTimer = setTimeout(() => {
          entry.controller.abort(new TypeError('Daemon proxy closed'));
        }, KEEPALIVE_TEARDOWN_GRACE_MS);
        continue;
      }
      entry.controller.abort(new TypeError('Daemon proxy closed'));
    }
    state.inFlight.clear();
  }

  unbindExcept(keep: ProxyWebviewTarget | null | undefined): void {
    for (const webview of Array.from(this.bindings.keys())) {
      if (webview !== keep) {
        this.unbind(webview);
      }
    }
  }

  unbindAll(): void {
    for (const webview of Array.from(this.bindings.keys())) {
      this.unbind(webview);
    }
  }

  handleMessage(
    message: { type: string; data?: unknown },
    webview: ProxyWebviewTarget,
  ): boolean {
    if (message.type === DAEMON_PROXY_MESSAGE_TYPES.abort) {
      const payload = parseAbortPayload(message.data);
      const state = payload ? this.bindings.get(webview) : undefined;
      const entry = payload && state?.inFlight.get(payload.requestId);
      if (entry) {
        entry.clientAborted = true;
        entry.controller.abort();
        state?.inFlight.delete(payload.requestId);
      }
      return true;
    }

    if (message.type !== DAEMON_PROXY_MESSAGE_TYPES.request) {
      return false;
    }

    const payload = parseRequestPayload(message.data);
    if (!payload) {
      const rawRequestId =
        isRecord(message.data) && typeof message.data.requestId === 'string'
          ? message.data.requestId
          : undefined;
      if (rawRequestId) {
        void safePostMessage(webview, {
          type: DAEMON_PROXY_MESSAGE_TYPES.error,
          data: {
            requestId: rawRequestId,
            name: 'TypeError',
            message: 'Malformed daemon proxy request',
          },
        });
      }
      return true;
    }

    const state = this.bindings.get(webview);
    if (!state) {
      void safePostMessage(webview, {
        type: DAEMON_PROXY_MESSAGE_TYPES.error,
        data: {
          requestId: payload.requestId,
          name: 'TypeError',
          message: 'Daemon proxy is not connected',
        },
      });
      return true;
    }

    if (
      state.inFlight.size >= MAX_CONCURRENT_REQUESTS ||
      state.inFlight.has(payload.requestId)
    ) {
      void safePostMessage(webview, {
        type: DAEMON_PROXY_MESSAGE_TYPES.error,
        data: {
          requestId: payload.requestId,
          name: 'TypeError',
          message: 'Too many concurrent proxied daemon requests',
        },
      });
      return true;
    }

    let targetUrl: string;
    try {
      targetUrl = resolveTargetUrl(payload.url, state.target.baseUrl);
    } catch (error) {
      void safePostMessage(webview, {
        type: DAEMON_PROXY_MESSAGE_TYPES.error,
        data: {
          requestId: payload.requestId,
          name: 'TypeError',
          message:
            error instanceof Error
              ? error.message
              : 'Invalid proxied daemon URL',
        },
      });
      return true;
    }

    const controller = new AbortController();
    const entry: InFlightProxyRequest = {
      controller,
      clientAborted: false,
      keepalive: payload.keepalive === true,
    };
    state.inFlight.set(payload.requestId, entry);

    void this.executeRequest(webview, state, payload, targetUrl, entry);
    return true;
  }

  private async executeRequest(
    webview: ProxyWebviewTarget,
    state: WebviewProxyState,
    payload: DaemonProxyRequestPayload,
    targetUrl: string,
    entry: InFlightProxyRequest,
  ): Promise<void> {
    const { requestId, method } = payload;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const headers = new Headers();
      if (payload.headers) {
        for (const [name, value] of payload.headers) {
          if (!STRIPPED_REQUEST_HEADERS.has(name.toLowerCase())) {
            headers.append(name, value);
          }
        }
      }
      if (state.target.token) {
        headers.set('Authorization', `Bearer ${state.target.token}`);
      }

      let requestBody: BodyInit | undefined;
      if (payload.body && method !== 'GET' && method !== 'HEAD') {
        requestBody =
          payload.body.encoding === 'base64'
            ? new Uint8Array(Buffer.from(payload.body.data, 'base64'))
            : payload.body.data;
      }

      const response = await this.fetchImpl(targetUrl, {
        method,
        headers,
        body: requestBody,
        signal: entry.controller.signal,
        redirect: 'manual',
      });

      const isAbortedOrUnbound = () =>
        entry.controller.signal.aborted || this.bindings.get(webview) !== state;
      const notifyHostCloseIfNeeded = async () => {
        if (!entry.clientAborted) {
          await safePostMessage(webview, {
            type: DAEMON_PROXY_MESSAGE_TYPES.error,
            data: {
              requestId,
              name: 'TypeError',
              message: 'Daemon proxy closed',
            },
          });
        }
      };

      if (isAbortedOrUnbound()) {
        await response.body?.cancel().catch(() => undefined);
        await notifyHostCloseIfNeeded();
        return;
      }

      const responseHeaders: Array<[string, string]> = [];
      response.headers.forEach((value, name) => {
        if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) {
          responseHeaders.push([name, value]);
        }
      });

      const hasBody =
        response.body !== null &&
        method !== 'HEAD' &&
        !NULL_BODY_STATUSES.has(response.status);

      const postedHeaders = await safePostMessage(webview, {
        type: DAEMON_PROXY_MESSAGE_TYPES.response,
        data: {
          requestId,
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
          hasBody,
        },
      });
      if (!postedHeaders || !hasBody || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }

      reader = response.body.getReader();
      while (true) {
        if (isAbortedOrUnbound()) {
          await reader.cancel().catch(() => undefined);
          await notifyHostCloseIfNeeded();
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          await safePostMessage(webview, {
            type: DAEMON_PROXY_MESSAGE_TYPES.end,
            data: { requestId },
          });
          return;
        }
        if (value && value.byteLength > 0) {
          for (
            let offset = 0;
            offset < value.byteLength;
            offset += MAX_CHUNK_BYTES
          ) {
            if (isAbortedOrUnbound()) {
              await reader.cancel().catch(() => undefined);
              await notifyHostCloseIfNeeded();
              return;
            }
            const slice =
              offset === 0 && value.byteLength <= MAX_CHUNK_BYTES
                ? value
                : value.subarray(
                    offset,
                    Math.min(offset + MAX_CHUNK_BYTES, value.byteLength),
                  );
            const postedChunk = await safePostMessage(webview, {
              type: DAEMON_PROXY_MESSAGE_TYPES.chunk,
              data: {
                requestId,
                chunkBase64: Buffer.from(
                  slice.buffer,
                  slice.byteOffset,
                  slice.byteLength,
                ).toString('base64'),
              },
            });
            if (!postedChunk) {
              await reader.cancel().catch(() => undefined);
              return;
            }
          }
        }
      }
    } catch (error) {
      if (entry.clientAborted) {
        return;
      }
      const isHostClose =
        entry.controller.signal.aborted || this.bindings.get(webview) !== state;
      const name = isHostClose
        ? 'TypeError'
        : error instanceof Error && error.name
          ? error.name
          : 'TypeError';
      const message = isHostClose
        ? 'Daemon proxy closed'
        : error instanceof Error
          ? error.message
          : String(error);
      await safePostMessage(webview, {
        type: DAEMON_PROXY_MESSAGE_TYPES.error,
        data: { requestId, name, message },
      });
    } finally {
      if (entry.graceTimer) {
        clearTimeout(entry.graceTimer);
      }
      if (reader) {
        try {
          reader.releaseLock();
        } catch {
          // Reader lock already released or cancelled.
        }
      }
      if (state.inFlight.get(requestId) === entry) {
        state.inFlight.delete(requestId);
      }
    }
  }
}
