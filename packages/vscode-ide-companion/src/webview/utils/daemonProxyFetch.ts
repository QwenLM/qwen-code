/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DAEMON_PROXY_MESSAGE_TYPES,
  type DaemonProxyChunkPayload,
  type DaemonProxyEndPayload,
  type DaemonProxyErrorPayload,
  type DaemonProxyRequestBody,
  type DaemonProxyResponsePayload,
} from '../daemonProxyProtocol.js';

export interface WebviewMessagePoster {
  postMessage(message: unknown): void;
}

export interface WebviewDaemonProxyFetchHandle {
  fetch: typeof globalThis.fetch;
  attach(): void;
  dispose(): void;
}

interface PendingProxyRequest {
  resolve?: (response: Response) => void;
  reject?: (reason: unknown) => void;
  streamController?: ReadableStreamDefaultController<Uint8Array>;
  signal?: AbortSignal;
  onAbort?: () => void;
  keepalive?: boolean;
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const BASE64_CHUNK_SIZE = 8192;

function createAbortError(signal?: AbortSignal): unknown {
  if (signal?.aborted && signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(
      offset,
      Math.min(offset + BASE64_CHUNK_SIZE, bytes.length),
    );
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function serializeRequestBody(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  headers: Headers,
): Promise<DaemonProxyRequestBody | undefined> {
  const rawBody = init?.body;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === 'string') {
      return { encoding: 'utf8', data: rawBody };
    }
    if (rawBody instanceof URLSearchParams) {
      if (!headers.has('content-type')) {
        headers.set(
          'content-type',
          'application/x-www-form-urlencoded;charset=UTF-8',
        );
      }
      return { encoding: 'utf8', data: rawBody.toString() };
    }
    if (rawBody instanceof Uint8Array) {
      return { encoding: 'base64', data: bytesToBase64(rawBody) };
    }
    if (rawBody instanceof ArrayBuffer) {
      return {
        encoding: 'base64',
        data: bytesToBase64(new Uint8Array(rawBody)),
      };
    }
    if (ArrayBuffer.isView(rawBody)) {
      return {
        encoding: 'base64',
        data: bytesToBase64(
          new Uint8Array(
            rawBody.buffer,
            rawBody.byteOffset,
            rawBody.byteLength,
          ),
        ),
      };
    }
    const synthetic = new Response(rawBody);
    const inferredType = synthetic.headers.get('content-type');
    if (inferredType && !headers.has('content-type')) {
      headers.set('content-type', inferredType);
    }
    const buffer = await synthetic.arrayBuffer();
    return {
      encoding: 'base64',
      data: bytesToBase64(new Uint8Array(buffer)),
    };
  }

  if (input instanceof Request && input.body !== null) {
    const buffer = await input.clone().arrayBuffer();
    if (buffer.byteLength > 0) {
      return {
        encoding: 'base64',
        data: bytesToBase64(new Uint8Array(buffer)),
      };
    }
  }

  return undefined;
}

function reconstructError(payload: DaemonProxyErrorPayload): Error {
  if (payload.name === 'AbortError') {
    return new DOMException(payload.message, 'AbortError');
  }
  if (payload.name === 'TypeError') {
    return new TypeError(payload.message);
  }
  const error = new Error(payload.message);
  error.name = payload.name || 'Error';
  return error;
}

/**
 * Create a Fetch API-compatible transport backed by `vscode.postMessage`.
 *
 * Supports regular JSON/binary HTTP requests, 204/304 null-body responses,
 * streaming SSE bodies via `ReadableStream<Uint8Array>`, and `AbortSignal` /
 * stream cancellation propagated back to the extension host.
 */
export function createWebviewDaemonProxyFetch(
  vscode: WebviewMessagePoster,
): WebviewDaemonProxyFetchHandle {
  const pending = new Map<string, PendingProxyRequest>();
  let sequence = 0;
  let attached = false;
  let disposed = false;

  const ensureAttached = () => {
    if (attached) return;
    attached = true;
    window.addEventListener('message', handleMessage);
  };

  const cleanupEntry = (requestId: string): PendingProxyRequest | undefined => {
    const entry = pending.get(requestId);
    if (!entry) return undefined;
    pending.delete(requestId);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    return entry;
  };

  const handleMessage = (event: MessageEvent) => {
    // VS Code's webview preload reassigns `window.parent` to the content window
    // (`Window.parent` is [Replaceable]), so no source comparison can identify
    // the host. The preload posts with the webview's own origin; sandboxed MCP
    // App (loopback) and artifact preview (opaque) iframes cannot match it.
    if (event.origin !== window.location.origin) {
      return;
    }
    const message = event.data as { type?: unknown; data?: unknown } | null;
    if (!message || typeof message.type !== 'string') {
      return;
    }

    if (message.type === DAEMON_PROXY_MESSAGE_TYPES.response) {
      const payload = message.data as DaemonProxyResponsePayload | undefined;
      if (!payload || typeof payload.requestId !== 'string') return;
      const entry = pending.get(payload.requestId);
      if (!entry || !entry.resolve) return;

      const resolve = entry.resolve;
      entry.resolve = undefined;
      entry.reject = undefined;
      const responseHeaders = new Headers(payload.headers);
      const isNullBody =
        !payload.hasBody || NULL_BODY_STATUSES.has(payload.status);

      if (isNullBody) {
        cleanupEntry(payload.requestId);
        resolve(
          new Response(null, {
            status: payload.status,
            statusText: payload.statusText,
            headers: responseHeaders,
          }),
        );
        return;
      }

      const requestId = payload.requestId;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          entry.streamController = controller;
        },
        cancel() {
          if (cleanupEntry(requestId)) {
            vscode.postMessage({
              type: DAEMON_PROXY_MESSAGE_TYPES.abort,
              data: { requestId },
            });
          }
        },
      });
      resolve(
        new Response(stream, {
          status: payload.status,
          statusText: payload.statusText,
          headers: responseHeaders,
        }),
      );
      return;
    }

    if (message.type === DAEMON_PROXY_MESSAGE_TYPES.chunk) {
      const payload = message.data as DaemonProxyChunkPayload | undefined;
      if (!payload || typeof payload.requestId !== 'string') return;
      const entry = pending.get(payload.requestId);
      if (!entry?.streamController) return;
      try {
        entry.streamController.enqueue(base64ToBytes(payload.chunkBase64));
      } catch (error) {
        cleanupEntry(payload.requestId);
        try {
          entry.streamController.error(error);
        } catch {
          // Stream already closed or errored.
        }
      }
      return;
    }

    if (message.type === DAEMON_PROXY_MESSAGE_TYPES.end) {
      const payload = message.data as DaemonProxyEndPayload | undefined;
      if (!payload || typeof payload.requestId !== 'string') return;
      const entry = cleanupEntry(payload.requestId);
      if (!entry?.streamController) return;
      try {
        entry.streamController.close();
      } catch {
        // Stream already closed or errored.
      }
      return;
    }

    if (message.type === DAEMON_PROXY_MESSAGE_TYPES.error) {
      const payload = message.data as DaemonProxyErrorPayload | undefined;
      if (!payload || typeof payload.requestId !== 'string') return;
      const entry = cleanupEntry(payload.requestId);
      if (!entry) return;
      const error = reconstructError(payload);
      if (entry.reject) {
        entry.reject(error);
      } else if (entry.streamController) {
        try {
          entry.streamController.error(error);
        } catch {
          // Stream already closed or errored.
        }
      }
    }
  };

  const attach = () => {
    disposed = false;
    ensureAttached();
  };

  const proxyFetch: typeof globalThis.fetch = async (input, init) => {
    if (disposed) {
      throw new TypeError('Daemon proxy fetch has been disposed');
    }
    ensureAttached();
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : String(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    const headers = new Headers(
      input instanceof Request ? input.headers : undefined,
    );
    if (init?.headers) {
      new Headers(init.headers).forEach((value, name) => {
        headers.set(name, value);
      });
    }

    // Dispatch bodyless requests without yielding: a keepalive teardown issued
    // right before dispose() must not resume into the disposed check below.
    const hasBody =
      (init?.body !== undefined && init?.body !== null) ||
      (input instanceof Request && input.body !== null);
    const body = hasBody
      ? await serializeRequestBody(input, init, headers)
      : undefined;
    if (disposed) {
      throw new TypeError('Daemon proxy fetch has been disposed');
    }
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const requestId = `dp-${++sequence}-${Math.random().toString(36).slice(2, 8)}`;
    const serializedHeaders: Array<[string, string]> = [];
    headers.forEach((value, name) => {
      serializedHeaders.push([name, value]);
    });
    const keepalive = init?.keepalive === true;

    return new Promise<Response>((resolve, reject) => {
      const entry: PendingProxyRequest = {
        resolve,
        reject,
        signal,
        keepalive,
      };
      if (signal) {
        entry.onAbort = () => {
          const abortedEntry = cleanupEntry(requestId);
          if (!abortedEntry) return;
          vscode.postMessage({
            type: DAEMON_PROXY_MESSAGE_TYPES.abort,
            data: { requestId },
          });
          const reason = createAbortError(signal);
          if (abortedEntry.reject) {
            abortedEntry.reject(reason);
          } else if (abortedEntry.streamController) {
            try {
              abortedEntry.streamController.error(reason);
            } catch {
              // Stream already closed or errored.
            }
          }
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      pending.set(requestId, entry);

      vscode.postMessage({
        type: DAEMON_PROXY_MESSAGE_TYPES.request,
        data: {
          requestId,
          method,
          url,
          ...(serializedHeaders.length > 0
            ? { headers: serializedHeaders }
            : {}),
          ...(body ? { body } : {}),
          ...(keepalive ? { keepalive: true } : {}),
        },
      });
    });
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (attached) {
      attached = false;
      window.removeEventListener('message', handleMessage);
    }
    const error = new TypeError('Daemon proxy fetch has been disposed');
    for (const requestId of Array.from(pending.keys())) {
      const entry = cleanupEntry(requestId);
      if (!entry) continue;
      // A teardown request must still reach the daemon: only the local promise
      // is settled, the host keeps forwarding it.
      if (!entry.keepalive) {
        vscode.postMessage({
          type: DAEMON_PROXY_MESSAGE_TYPES.abort,
          data: { requestId },
        });
      }
      if (entry.reject) {
        entry.reject(error);
      } else if (entry.streamController) {
        try {
          entry.streamController.error(error);
        } catch {
          // Stream already closed or errored.
        }
      }
    }
  };

  return { fetch: proxyFetch, attach, dispose };
}
