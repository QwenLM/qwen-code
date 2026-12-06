/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { channel, type Channel } from 'node:diagnostics_channel';
import { isIP, type Socket } from 'node:net';
import type { buildConnector } from 'undici';
import ipaddr from 'ipaddr.js';

/** Exclude private, local and reserved addresses from telemetry. Never resolve DNS. */
export function telemetryPublicIp(
  value: string | undefined,
): string | undefined {
  try {
    if (!value || !isIP(value) || value.includes('%')) return undefined;
    const address = ipaddr.process(value);
    if (address.range() !== 'unicast') return undefined;
    if (
      address instanceof ipaddr.IPv4 &&
      address.match(ipaddr.IPv4.parse('198.18.0.0'), 15)
    )
      return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/** Durations are monotonic milliseconds, absent when not actually observed. */
export interface NetworkPhaseTiming {
  transport_timing: 'unobserved' | 'undici' | 'multiple_requests';
  transport_request_count?: number;
  peer_ip?: string;
  connection_reused?: boolean;
  /** Request creation to socket dispatch: includes connection setup, not pure pool wait. */
  dispatch_wait_ms?: number;
  /** Connector start to ready, including DNS, TCP and TLS as applicable. */
  connection_setup_ms?: number;
  /** Connector start to the last observed lookup event, not an isolated DNS span. */
  connect_to_lookup_ms?: number;
  /** Last lookup (or connector start for literal IPs) to TCP connect. */
  tcp_connect_ms?: number;
  tls_handshake_ms?: number;
  /** Dispatch to request body sent (or completed request headers for GET). */
  request_send_ms?: number;
  /** Request body sent to response headers; includes network and server time. */
  response_wait_ms?: number;
}

interface Connection {
  start: number;
  lookup?: number;
  tcp?: number;
  ready?: number;
  tls: boolean;
  literalIp: boolean;
  uses: number;
}
interface RequestState {
  created: number;
  dispatched?: number;
  bodySent?: number;
  headers?: number;
  metrics: Partial<NetworkPhaseTiming>;
  capture: Capture;
}
interface Capture {
  active: boolean;
  requests: RequestState[];
  count: number;
}
const scope = new AsyncLocalStorage<Capture>();
const connections = new WeakMap<object, Connection>();
const requests = new WeakMap<object, RequestState>();
let activeCaptures = 0;
const subscriptions: Array<{
  channel: Channel;
  listener: (message: unknown) => void;
}> = [];
const now = () => performance.now();
const elapsed = (start: number, end: number) =>
  Math.max(0, Math.round(end - start));
const guarded = (callback: () => void) => {
  try {
    callback();
  } catch {
    /* Observability must never change I/O. */
  }
};

/** Preserve the connector's options, callback, socket and timeout semantics. */
export function observeNetworkConnector(
  connect: buildConnector.connector,
): buildConnector.connector {
  return (options, callback) => {
    if (activeCaptures === 0) return connect(options, callback);
    let observation: Connection | undefined;
    guarded(() => {
      if (!scope.getStore()?.active) return;
      observation = {
        start: now(),
        tls: options.protocol === 'https:',
        literalIp: isIP(options.hostname) !== 0,
        uses: 0,
      };
    });
    const state = observation;
    if (!state) return connect(options, callback);
    const socket = connect(options, (...args) => {
      guarded(() => {
        state.ready = now();
      });
      callback(...args);
    }) as unknown as Socket | undefined;
    // Undici's built-in connector returns its socket, although its public type
    // allows void. Custom connectors without a socket remain unobserved.
    guarded(() => {
      if (!socket) return;
      connections.set(socket, state);
      socket.on('lookup', () =>
        guarded(() => {
          state.lookup = now();
        }),
      );
      socket.prependOnceListener('connect', () =>
        guarded(() => {
          state.tcp = now();
        }),
      );
    });
    return socket;
  };
}

function install(): void {
  activeCaptures++;
  if (activeCaptures > 1) return;
  const subscribe = (
    name: string,
    callback: (message: {
      request: object & { method?: string };
      socket: Socket;
    }) => void,
  ) => {
    const target = channel(name);
    const listener = (message: unknown) =>
      guarded(() =>
        callback(
          message as { request: object & { method?: string }; socket: Socket },
        ),
      );
    subscriptions.push({ channel: target, listener });
    target.subscribe(listener);
  };
  subscribe('undici:request:create', ({ request }) => {
    const capture = scope.getStore();
    if (!capture?.active || !request || request.method === 'CONNECT') return;
    capture.count++;
    // Bound redirect/custom-fetch fanout. Multiple requests are marked ambiguous.
    if (capture.requests.length >= 2) return;
    const state: RequestState = { created: now(), metrics: {}, capture };
    requests.set(request, state);
    capture.requests.push(state);
  });
  subscribe('undici:client:sendHeaders', ({ request, socket }) => {
    const state = requests.get(request);
    if (!state?.capture.active || state.dispatched !== undefined) return;
    const connection = connections.get(socket);
    const reused = connection
      ? connection.uses > 0
        ? true
        : connection.start >= state.created
          ? false
          : undefined
      : undefined;
    if (connection) connection.uses++;
    state.dispatched = now();
    state.metrics.dispatch_wait_ms = elapsed(state.created, state.dispatched);
    const peerIp = telemetryPublicIp(socket.remoteAddress);
    if (peerIp) state.metrics.peer_ip = peerIp;
    if (reused !== undefined) state.metrics.connection_reused = reused;
    // Do not charge a reused connection's historical setup to this request.
    if (
      connection &&
      reused === false &&
      connection.ready !== undefined &&
      connection.start >= state.created
    ) {
      state.metrics.connection_setup_ms = elapsed(
        connection.start,
        connection.ready,
      );
      if (connection.lookup !== undefined) {
        state.metrics.connect_to_lookup_ms = elapsed(
          connection.start,
          connection.lookup,
        );
      }
      if (connection.tcp !== undefined) {
        const tcpStart =
          connection.lookup ??
          (connection.literalIp ? connection.start : undefined);
        if (tcpStart !== undefined)
          state.metrics.tcp_connect_ms = elapsed(tcpStart, connection.tcp);
        if (connection.tls)
          state.metrics.tls_handshake_ms = elapsed(
            connection.tcp,
            connection.ready,
          );
      }
    }
  });
  subscribe('undici:request:bodySent', ({ request }) => {
    const state = requests.get(request);
    if (state?.capture.active) state.bodySent = now();
  });
  subscribe('undici:request:headers', ({ request }) => {
    const state = requests.get(request);
    if (state?.capture.active) state.headers = now();
  });
}

function uninstall(): void {
  activeCaptures--;
  if (activeCaptures !== 0) return;
  for (const { channel: target, listener } of subscriptions.splice(0)) {
    guarded(() => target.unsubscribe(listener));
  }
}

/** Scoped to one physical transport call, correlated by request identity, not host. */
export async function captureNetworkPhaseTiming<T>(
  send: () => Promise<T>,
  report: (timing: NetworkPhaseTiming) => void,
): Promise<T> {
  guarded(install);
  const capture: Capture = { active: true, requests: [], count: 0 };
  try {
    let sendStarted = false;
    let result: Promise<T>;
    try {
      result = scope.run(capture, () => {
        sendStarted = true;
        return send();
      });
    } catch (error) {
      // Only context setup may fall back. A synchronous send failure must not
      // cause a second send, especially for side-effecting requests.
      if (sendStarted) throw error;
      result = send();
    }
    return await result;
  } finally {
    capture.active = false;
    guarded(uninstall);
    guarded(() => {
      const timing: NetworkPhaseTiming = { transport_timing: 'unobserved' };
      if (capture.count > 0) timing.transport_request_count = capture.count;
      if (capture.count > 1) timing.transport_timing = 'multiple_requests';
      else if (capture.requests.length === 1) {
        timing.transport_timing = 'undici';
        const state = capture.requests[0];
        Object.assign(timing, state.metrics);
        if (state.bodySent !== undefined && state.dispatched !== undefined) {
          timing.request_send_ms = elapsed(state.dispatched, state.bodySent);
        }
        if (
          state.headers !== undefined &&
          state.bodySent !== undefined &&
          state.headers >= state.bodySent
        ) {
          timing.response_wait_ms = elapsed(state.bodySent, state.headers);
        }
      }
      report(timing);
    });
  }
}
