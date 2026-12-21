/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import WebSocket, { type RawData } from 'ws';
import {
  PERSONAL_WORKER_PROTOCOL_VERSION,
  PersonalWorkerHttpError,
  type RelayedWorkerReply,
  type RelayedWorkerRequest,
} from './personal-worker-agent.js';
import type { PersonalWorkerConfig } from './personal-worker-policy.js';

const WS_SUBPROTOCOL = 'qwen-ws';
const HEARTBEAT_INTERVAL_MS = 15_000;
const WELCOME_TIMEOUT_MS = 10_000;
const TERMINAL_LOST_CLOSE_CODE = 4003;
const CONNECTION_REPLACED_CLOSE_CODE = 4409;
const MAX_WS_PAYLOAD_BYTES = 8 * 1024 * 1024;
const MAX_OUTBOUND_TERMINAL_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_PREOPEN_FRAMES = 64;
const MAX_PREOPEN_BYTES = 256 * 1024;

interface LocalTerminalBridge {
  ws: WebSocket;
  pending: Array<string | Buffer>;
  pendingBytes: number;
  closeAfterOpen: boolean;
  closedSent: boolean;
}

export interface RuntimeTerminalEndpoint {
  url: string;
  allowShell: boolean;
  denied?: boolean;
}

type PendingTerminalFrame =
  | { type: 'data'; payload: string | Buffer }
  | { type: 'close' };

interface PendingTerminalOpen {
  frames: PendingTerminalFrame[];
  bytes: number;
}

export interface StreamSessionOptions {
  config: PersonalWorkerConfig;
  connectionId: string;
  agentBootId: string;
  clientVersion: string;
  capabilities: string[];
  handleRequest: (req: RelayedWorkerRequest) => Promise<RelayedWorkerReply>;
  getRuntimeEndpoint: (
    runtimeInstanceId: string,
  ) =>
    | RuntimeTerminalEndpoint
    | undefined
    | Promise<RuntimeTerminalEndpoint | undefined>;
  onLog: (message: string) => void;
  signal?: AbortSignal;
  welcomeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
}

export interface StreamSessionOutcome {
  outcome: 'closed' | 'fallback' | 'replaced';
  reason: string;
  welcomed: boolean;
}

export function buildWorkerStreamUrl(serverUrl: string): string {
  const parsed = new URL(serverUrl);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = `${basePath}/v1/worker/v1/stream`;
  return parsed.toString();
}

export async function runPersonalWorkerStreamSession(
  options: StreamSessionOptions,
): Promise<StreamSessionOutcome> {
  const wsUrl = buildWorkerStreamUrl(options.config.serverUrl);
  return new Promise<StreamSessionOutcome>((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({ outcome: 'closed', reason: 'aborted', welcomed: false });
      return;
    }

    let settled = false;
    let welcomed = false;
    let awaitingPong = false;
    let welcomeTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    const localTerminals = new Map<string, LocalTerminalBridge>();
    const pendingTerminalOpens = new Map<string, PendingTerminalOpen>();

    const ws = new WebSocket(wsUrl, WS_SUBPROTOCOL, {
      headers: {
        Authorization: `Bearer ${options.config.deviceToken}`,
      },
      handshakeTimeout: 10_000,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    });

    const cleanup = () => {
      if (welcomeTimer) {
        clearTimeout(welcomeTimer);
        welcomeTimer = undefined;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      options.signal?.removeEventListener('abort', onAbort);
      for (const bridge of localTerminals.values()) {
        try {
          bridge.ws.close();
        } catch {
          // Ignore close errors during teardown.
        }
      }
      localTerminals.clear();
      pendingTerminalOpens.clear();
    };

    const finish = (result: StreamSessionOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const failFatal = (error: PersonalWorkerHttpError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const sendFrame = (payload: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    const sendTerminalClosed = (channelId: string, reason: string) => {
      sendFrame({
        type: 'terminal.closed',
        channelId,
        code: TERMINAL_LOST_CLOSE_CODE,
        reason,
      });
    };

    const forwardTerminalData = (
      channelId: string,
      payload: string | Buffer,
    ) => {
      const bridge = localTerminals.get(channelId);
      if (!bridge) {
        return;
      }
      if (bridge.ws.readyState === WebSocket.OPEN) {
        bridge.ws.send(payload);
      } else if (bridge.ws.readyState === WebSocket.CONNECTING) {
        const byteLen =
          typeof payload === 'string'
            ? Buffer.byteLength(payload, 'utf8')
            : payload.byteLength;
        if (
          bridge.pending.length >= MAX_PREOPEN_FRAMES ||
          bridge.pendingBytes + byteLen > MAX_PREOPEN_BYTES
        ) {
          if (localTerminals.get(channelId) === bridge) {
            localTerminals.delete(channelId);
          }
          bridge.closedSent = true;
          try {
            bridge.ws.close();
          } catch {
            // Ignore.
          }
          sendTerminalClosed(channelId, 'terminal_buffer_overflow');
          return;
        }
        bridge.pending.push(payload);
        bridge.pendingBytes += byteLen;
      }
    };

    const forwardTerminalClose = (channelId: string) => {
      const bridge = localTerminals.get(channelId);
      if (!bridge) {
        return;
      }
      if (
        bridge.ws.readyState === WebSocket.CONNECTING &&
        bridge.pending.length > 0
      ) {
        bridge.closeAfterOpen = true;
        return;
      }
      if (localTerminals.get(channelId) === bridge) {
        localTerminals.delete(channelId);
      }
      try {
        bridge.ws.close();
      } catch {
        // Ignore.
      }
    };

    const queuePendingTerminalFrame = (
      channelId: string,
      pendingFrame: PendingTerminalFrame,
      byteLen: number,
    ): void => {
      const pending = pendingTerminalOpens.get(channelId);
      if (!pending) {
        return;
      }
      if (pendingFrame.type === 'close' && pending.frames.length === 0) {
        // Peer closed before any data arrived while endpoint resolution is still
        // pending; cancel the open so no orphan local PTY is started.
        pendingTerminalOpens.delete(channelId);
        return;
      }
      if (
        pending.frames.length >= MAX_PREOPEN_FRAMES ||
        pending.bytes + byteLen > MAX_PREOPEN_BYTES
      ) {
        pendingTerminalOpens.delete(channelId);
        sendTerminalClosed(channelId, 'terminal_buffer_overflow');
        return;
      }
      pending.frames.push(pendingFrame);
      pending.bytes += byteLen;
    };

    const openTerminal = async (
      frame: Record<string, unknown>,
    ): Promise<void> => {
      const channelId =
        typeof frame['channelId'] === 'string' ? frame['channelId'] : '';
      if (!channelId) return;
      if (!options.config.allowShell) {
        pendingTerminalOpens.delete(channelId);
        sendTerminalClosed(channelId, 'local_policy_denied');
        return;
      }
      const runtimeInstanceId =
        typeof frame['runtimeInstanceId'] === 'string'
          ? frame['runtimeInstanceId']
          : '';
      let maybeEndpoint:
        | RuntimeTerminalEndpoint
        | undefined
        | Promise<RuntimeTerminalEndpoint | undefined>;
      try {
        maybeEndpoint = options.getRuntimeEndpoint(runtimeInstanceId);
      } catch {
        pendingTerminalOpens.delete(channelId);
        sendTerminalClosed(channelId, 'local_terminal_error');
        return;
      }
      let endpoint: RuntimeTerminalEndpoint | undefined;
      let pending: PendingTerminalOpen | undefined;
      if (maybeEndpoint instanceof Promise) {
        const pendingOpen: PendingTerminalOpen = { frames: [], bytes: 0 };
        pendingTerminalOpens.set(channelId, pendingOpen);
        try {
          endpoint = await maybeEndpoint;
        } catch {
          if (pendingTerminalOpens.get(channelId) === pendingOpen) {
            pendingTerminalOpens.delete(channelId);
            sendTerminalClosed(channelId, 'runtime_not_found');
          }
          return;
        }
        if (pendingTerminalOpens.get(channelId) !== pendingOpen) {
          return;
        }
        pendingTerminalOpens.delete(channelId);
        pending = pendingOpen;
      } else {
        endpoint = maybeEndpoint;
      }
      if (settled) {
        return;
      }
      if (!endpoint) {
        sendTerminalClosed(channelId, 'runtime_not_found');
        return;
      }
      if (endpoint.denied || !endpoint.allowShell) {
        sendTerminalClosed(channelId, 'local_policy_denied');
        return;
      }
      try {
        attachTerminalBridge(
          frame,
          endpoint.url,
          ws,
          localTerminals,
          sendFrame,
        );
      } catch {
        sendTerminalClosed(channelId, 'local_terminal_error');
        return;
      }
      if (pending) {
        for (const pendingFrame of pending.frames) {
          if (pendingFrame.type === 'data') {
            forwardTerminalData(channelId, pendingFrame.payload);
          } else {
            forwardTerminalClose(channelId);
          }
        }
      }
    };

    const buildPresencePayload = (type: 'hello' | 'heartbeat') => ({
      type,
      connectionId: options.connectionId,
      agentBootId: options.agentBootId,
      hostBootId: `${os.hostname()}:${os.platform()}`,
      protocolVersion: PERSONAL_WORKER_PROTOCOL_VERSION,
      clientVersion: options.clientVersion,
      platform: process.platform,
      capabilities: options.capabilities,
      allowedRoots: options.config.allowedRoots,
    });

    const onAbort = () => {
      try {
        ws.close(1000, 'shutdown');
      } catch {
        // Ignore.
      }
      finish({ outcome: 'closed', reason: 'aborted', welcomed });
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 502;
      res.resume();
      res.destroy();
      if (status === 401) {
        failFatal(
          new PersonalWorkerHttpError(
            401,
            'worker_token_invalid',
            'Worker credential rejected on WebSocket upgrade.',
          ),
        );
        return;
      }
      if (status === 426) {
        failFatal(
          new PersonalWorkerHttpError(
            426,
            'upgrade_required',
            'Worker version rejected on WebSocket upgrade.',
          ),
        );
        return;
      }
      finish({
        outcome: 'fallback',
        reason: `ws_upgrade_http_${status}`,
        welcomed: false,
      });
    });

    ws.on('pong', () => {
      awaitingPong = false;
    });

    ws.on('open', () => {
      sendFrame(buildPresencePayload('hello'));
      const welcomeMs = options.welcomeTimeoutMs ?? WELCOME_TIMEOUT_MS;
      welcomeTimer = setTimeout(() => {
        if (!welcomed && !settled) {
          try {
            ws.terminate();
          } catch {
            // Ignore.
          }
          finish({
            outcome: 'fallback',
            reason: 'ws_welcome_timeout',
            welcomed: false,
          });
        }
      }, welcomeMs);
      const heartbeatMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
      heartbeatTimer = setInterval(() => {
        if (awaitingPong) {
          try {
            ws.terminate();
          } catch {
            // Ignore.
          }
          finish({
            outcome: welcomed ? 'closed' : 'fallback',
            reason: 'ws_ping_timeout',
            welcomed,
          });
          return;
        }
        sendFrame(buildPresencePayload('heartbeat'));
        if (ws.readyState === WebSocket.OPEN) {
          awaitingPong = true;
          try {
            ws.ping();
          } catch {
            // Ignore; close/error handler will clean up.
          }
        }
      }, heartbeatMs);
    });

    ws.on('message', (raw: RawData) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      const frame = parsed as Record<string, unknown>;
      const type = typeof frame['type'] === 'string' ? frame['type'] : '';
      if (type === 'welcome') {
        welcomed = true;
        if (welcomeTimer) {
          clearTimeout(welcomeTimer);
          welcomeTimer = undefined;
        }
        options.onLog(
          `Personal worker WSS stream established (${options.connectionId})`,
        );
        return;
      }
      if (
        type === 'request' &&
        frame['request'] &&
        typeof frame['request'] === 'object' &&
        !Array.isArray(frame['request'])
      ) {
        const req = frame['request'] as RelayedWorkerRequest;
        void options
          .handleRequest(req)
          .then((reply) => {
            sendFrame({
              type: 'reply',
              requestId: req.requestId,
              connectionId: reply.connectionId,
              status: reply.status,
              headers: reply.headers,
              body: reply.body,
              errorCode: reply.errorCode,
            });
          })
          .catch((error) => {
            sendFrame({
              type: 'reply',
              requestId: req.requestId,
              connectionId: options.connectionId,
              status: 500,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
              }),
              errorCode: 'personal_worker_internal_error',
            });
          });
        return;
      }
      if (type === 'terminal.open') {
        void openTerminal(frame);
        return;
      }
      if (type === 'terminal.data') {
        const channelId =
          typeof frame['channelId'] === 'string' ? frame['channelId'] : '';
        const encoding =
          typeof frame['encoding'] === 'string' ? frame['encoding'] : 'utf8';
        const data = typeof frame['data'] === 'string' ? frame['data'] : '';
        const payload: string | Buffer =
          encoding === 'base64' ? Buffer.from(data, 'base64') : data;
        if (!localTerminals.has(channelId)) {
          const byteLen =
            typeof payload === 'string'
              ? Buffer.byteLength(payload, 'utf8')
              : payload.byteLength;
          queuePendingTerminalFrame(
            channelId,
            { type: 'data', payload },
            byteLen,
          );
          return;
        }
        forwardTerminalData(channelId, payload);
        return;
      }
      if (type === 'terminal.close') {
        const channelId =
          typeof frame['channelId'] === 'string' ? frame['channelId'] : '';
        if (localTerminals.has(channelId)) {
          forwardTerminalClose(channelId);
        } else {
          queuePendingTerminalFrame(channelId, { type: 'close' }, 0);
        }
      }
    });

    ws.on('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString('utf8') || `ws_close_${code}`;
      if (code === CONNECTION_REPLACED_CLOSE_CODE) {
        finish({ outcome: 'replaced', reason, welcomed });
        return;
      }
      if (code === 4401) {
        failFatal(
          new PersonalWorkerHttpError(
            401,
            'worker_token_revoked',
            'Worker credential is no longer active.',
          ),
        );
        return;
      }
      if (code === 4426) {
        failFatal(new PersonalWorkerHttpError(426, 'upgrade_required', reason));
        return;
      }
      finish({
        outcome: welcomed ? 'closed' : 'fallback',
        reason,
        welcomed,
      });
    });

    ws.on('error', (error) => {
      if (!welcomed) {
        finish({ outcome: 'fallback', reason: error.message, welcomed: false });
      } else {
        finish({ outcome: 'closed', reason: error.message, welcomed: true });
      }
    });
  });
}

function attachTerminalBridge(
  frame: Record<string, unknown>,
  endpoint: string,
  cloudWs: WebSocket,
  localTerminals: Map<string, LocalTerminalBridge>,
  sendFrame: (payload: Record<string, unknown>) => void,
): void {
  const channelId =
    typeof frame['channelId'] === 'string' ? frame['channelId'] : '';
  if (!channelId) return;

  const previous = localTerminals.get(channelId);
  if (previous) {
    localTerminals.delete(channelId);
    previous.closedSent = true;
    try {
      previous.ws.close();
    } catch {
      // Ignore close errors when replacing a duplicate channelId.
    }
  }

  const sessionId =
    typeof frame['sessionId'] === 'string' ? frame['sessionId'] : '';
  const terminalId =
    typeof frame['terminalId'] === 'string' ? frame['terminalId'] : '';
  const leaseToken =
    typeof frame['leaseToken'] === 'string' ? frame['leaseToken'] : '';
  const leaseId = typeof frame['leaseId'] === 'string' ? frame['leaseId'] : '';
  const leaseEpoch =
    typeof frame['leaseEpoch'] === 'number' ? String(frame['leaseEpoch']) : '1';

  const localUrl = new URL('/internal/managed-runtime/v3/terminal', endpoint);
  localUrl.protocol = localUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  localUrl.searchParams.set('terminalId', terminalId);
  localUrl.searchParams.set('cwd', sessionId);
  localUrl.searchParams.set('replay', '1');

  const localWs = new WebSocket(localUrl.toString(), {
    headers: {
      Authorization: `Bearer ${leaseToken}`,
      'Cache-Control': 'no-store',
      'X-Qwen-Managed-Lease-Id': leaseId,
      'X-Qwen-Managed-Lease-Epoch': leaseEpoch,
    },
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  const bridge: LocalTerminalBridge = {
    ws: localWs,
    pending: [],
    pendingBytes: 0,
    closeAfterOpen: false,
    closedSent: false,
  };
  localTerminals.set(channelId, bridge);

  const emitClosedOnce = (code: number, reason: string): void => {
    if (localTerminals.get(channelId) === bridge) {
      localTerminals.delete(channelId);
    }
    if (bridge.closedSent) {
      return;
    }
    bridge.closedSent = true;
    sendFrame({
      type: 'terminal.closed',
      channelId,
      code,
      reason,
    });
  };

  localWs.on('open', () => {
    if (localTerminals.get(channelId) !== bridge) {
      try {
        localWs.close();
      } catch {
        // Ignore.
      }
      return;
    }
    sendFrame({ type: 'terminal.opened', channelId });
    for (const queued of bridge.pending.splice(0)) {
      if (localWs.readyState === WebSocket.OPEN) {
        localWs.send(queued);
      }
    }
    bridge.pendingBytes = 0;
    if (bridge.closeAfterOpen) {
      if (localTerminals.get(channelId) === bridge) {
        localTerminals.delete(channelId);
      }
      try {
        localWs.close();
      } catch {
        // Ignore.
      }
    }
  });

  localWs.on('message', (data: RawData, isBinary: boolean) => {
    if (localTerminals.get(channelId) !== bridge) {
      return;
    }
    if (cloudWs.bufferedAmount > MAX_OUTBOUND_TERMINAL_BUFFER_BYTES) {
      emitClosedOnce(TERMINAL_LOST_CLOSE_CODE, 'terminal_backpressure');
      try {
        localWs.close();
      } catch {
        // Ignore.
      }
      return;
    }
    if (isBinary) {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      sendFrame({
        type: 'terminal.data',
        channelId,
        encoding: 'base64',
        data: buf.toString('base64'),
      });
    } else {
      sendFrame({
        type: 'terminal.data',
        channelId,
        encoding: 'utf8',
        data: typeof data === 'string' ? data : data.toString('utf8'),
      });
    }
  });

  localWs.on('close', (code, reasonBuf) => {
    emitClosedOnce(code, reasonBuf.toString('utf8'));
  });

  localWs.on('error', () => {
    emitClosedOnce(TERMINAL_LOST_CLOSE_CODE, 'local_terminal_error');
  });
}
