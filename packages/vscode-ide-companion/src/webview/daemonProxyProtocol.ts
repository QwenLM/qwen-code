/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Non-routable RFC 2606 sentinel origin used as the logical daemon base URL
 * when webview ↔ daemon traffic is proxied over `postMessage`.
 *
 * Keeping a synthetic origin guarantees two invariants:
 * 1. The webview CSP stays strictly loopback-only (`connect-src` never grants
 *    a public relay origin).
 * 2. Even if a consumer bypassed the custom `fetch`, requests to this origin
 *    cannot reach any host on the network or leak credentials.
 */
export const DAEMON_PROXY_BASE_URL = 'http://qwen-daemon.invalid';

export const DAEMON_PROXY_TRANSPORT = 'host-proxy' as const;

export type DaemonTransportMode = typeof DAEMON_PROXY_TRANSPORT;

export const DAEMON_PROXY_MESSAGE_TYPES = {
  request: 'daemonProxyRequest',
  abort: 'daemonProxyAbort',
  response: 'daemonProxyResponse',
  chunk: 'daemonProxyChunk',
  end: 'daemonProxyEnd',
  error: 'daemonProxyError',
} as const;

export interface DaemonProxyRequestBody {
  encoding: 'utf8' | 'base64';
  data: string;
}

export interface DaemonProxyRequestPayload {
  requestId: string;
  method: string;
  url: string;
  headers?: Array<[string, string]>;
  body?: DaemonProxyRequestBody;
  /**
   * Teardown request (session detach) that must reach the daemon even though
   * the webview is going away, mirroring the Fetch API's `keepalive`.
   */
  keepalive?: boolean;
}

export interface DaemonProxyAbortPayload {
  requestId: string;
}

export interface DaemonProxyResponsePayload {
  requestId: string;
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  hasBody: boolean;
}

export interface DaemonProxyChunkPayload {
  requestId: string;
  chunkBase64: string;
}

export interface DaemonProxyEndPayload {
  requestId: string;
}

export interface DaemonProxyErrorPayload {
  requestId: string;
  name: string;
  message: string;
}
