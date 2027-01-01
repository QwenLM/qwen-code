/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import WebSocket from 'ws';
import { newChannelId } from './crypto-utils.js';
import {
  isStrictBase64,
  isValidConnectionId,
  parseReplyStatus,
} from './http-utils.js';
import type { RelayCoordinator } from './relay-coordinator.js';
import type { AuthenticatedWorkerNode, RelayedWorkerRequest } from './types.js';
import { DEFAULT_OFFLINE_GRACE_MS } from './worker-service.js';

export const TERMINAL_LOST_CLOSE_CODE = 4003;
export const CONNECTION_REPLACED_CLOSE_CODE = 4409;
export const TOKEN_REVOKED_CLOSE_CODE = 4401;

const MAX_OUTBOUND_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_TERMINAL_DATA_BYTES = 1024 * 1024;
const DEFAULT_MAX_TERMINAL_CHANNELS_PER_NODE = 32;
const DRAIN_BATCH_SIZE = 8;
const MAX_DRAIN_ITEMS_PER_PASS = 64;
const DEFAULT_HELLO_TIMEOUT_MS = 15_000;
const HELLO_TIMEOUT_CLOSE_CODE = 4408;

export interface TerminalChannelListener {
  onOpened(): void;
  onText(text: string): void;
  onBinary(bytes: Buffer): void;
  onClosed(code: number, reason: string): void;
}

export interface StreamWorkerAuthAdapter {
  isActiveTokenGeneration(
    tenantId: string,
    nodeId: string,
    tokenGeneration: number,
  ): boolean;
  recordHeartbeat(
    worker: AuthenticatedWorkerNode,
    command: {
      connectionId: string;
      agentBootId: string;
      hostBootId: string;
      protocolVersion: number;
      clientVersion: string;
      platform: string;
      capabilities: readonly string[];
      allowedRoots: readonly string[];
      resources?: unknown;
    },
  ): number;
  markConnectionOffline(
    tenantId: string,
    nodeId: string,
    connectionId: string,
  ): void;
}

interface ActiveStreamConnection {
  readonly worker: AuthenticatedWorkerNode;
  readonly connectionId: string;
  readonly ownerToken: symbol;
  readonly ws: WebSocket;
  lastHeartbeatAt: number;
  draining: boolean;
  pollPaused: boolean;
}

interface TerminalChannel {
  readonly channelId: string;
  readonly key: string;
  readonly ownerToken: symbol;
  readonly listener: TerminalChannelListener;
  opened: boolean;
}

export interface OpenTerminalParams {
  readonly tenantId: string;
  readonly nodeId: string;
  readonly runtimeInstanceId: string;
  readonly leaseToken: string;
  readonly leaseId: string;
  readonly leaseEpoch: number;
  readonly sessionId: string;
  readonly terminalId: string;
  readonly cwd?: string;
  readonly replay?: string;
  readonly listener: TerminalChannelListener;
}

function nodeKey(tenantId: string, nodeId: string): string {
  return `${tenantId}\0${nodeId}`;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

function asInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : fallback;
}

const ALLOWED_STANDARD_CLOSE_CODES = new Set([
  1000, 1001, 1002, 1003, 1007, 1008, 1009, 1011,
]);

function safeCloseWs(ws: WebSocket, code: number, reason: string): void {
  try {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      const normalized =
        ALLOWED_STANDARD_CLOSE_CODES.has(code) || (code >= 3000 && code <= 4999)
          ? code
          : TERMINAL_LOST_CLOSE_CODE;
      ws.close(normalized, reason.slice(0, 120));
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // Ignore close cleanup errors.
    }
  }
}

/**
 * Tracks active Personal NAT Worker outbound WebSocket streams, enforces
 * single active connection per node (`4409`) and credential revocation fencing
 * (`4401`), pushes queued relay requests immediately, and multiplexes live Web
 * Terminal channels over the same WSS stream.
 */
export class WorkerStreamRegistry {
  readonly #relay: RelayCoordinator;
  readonly #auth: StreamWorkerAuthAdapter;
  readonly #now: () => number;
  readonly #helloTimeoutMs: number;
  readonly #offlineGraceMs: number;
  readonly #maxTerminalChannelsPerNode: number;
  readonly #active = new Map<string, ActiveStreamConnection>();
  readonly #channels = new Map<string, TerminalChannel>();
  readonly #unsubNotify: () => void;

  constructor(
    relay: RelayCoordinator,
    auth: StreamWorkerAuthAdapter,
    options?: {
      now?: () => number;
      helloTimeoutMs?: number;
      offlineGraceMs?: number;
      maxTerminalChannelsPerNode?: number;
    },
  ) {
    this.#relay = relay;
    this.#auth = auth;
    this.#now = options?.now ?? (() => Date.now());
    this.#helloTimeoutMs = options?.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.#offlineGraceMs = options?.offlineGraceMs ?? DEFAULT_OFFLINE_GRACE_MS;
    this.#maxTerminalChannelsPerNode = Math.max(
      1,
      options?.maxTerminalChannelsPerNode ??
        DEFAULT_MAX_TERMINAL_CHANNELS_PER_NODE,
    );
    this.#unsubNotify = this.#relay.addStreamNotifier((tenantId, nodeId) => {
      this.scheduleDrain(tenantId, nodeId);
    });
  }

  close(): void {
    this.#unsubNotify();
    for (const [key, conn] of [...this.#active.entries()]) {
      this.#active.delete(key);
      safeCloseWs(conn.ws, 1001, 'gateway_shutdown');
      this.#closeTerminalChannelsFor(
        key,
        conn.ownerToken,
        TERMINAL_LOST_CLOSE_CODE,
        'gateway_shutdown',
      );
      this.#relay.failInFlightForConnection(
        conn.worker.tenantId,
        conn.worker.nodeId,
        conn.connectionId,
        'gateway_shutting_down',
        conn.ownerToken,
      );
    }
  }

  #hasFreshHeartbeat(conn: ActiveStreamConnection): boolean {
    return (
      conn.ws.readyState === WebSocket.OPEN &&
      this.#now() - conn.lastHeartbeatAt <= this.#offlineGraceMs
    );
  }

  #isLiveConnection(conn: ActiveStreamConnection): boolean {
    return !conn.pollPaused && this.#hasFreshHeartbeat(conn);
  }

  hasActiveStream(tenantId: string, nodeId: string): boolean {
    const conn = this.#active.get(nodeKey(tenantId, nodeId));
    return conn !== undefined && this.#isLiveConnection(conn);
  }

  scheduleDrain(tenantId: string, nodeId: string): void {
    const conn = this.#active.get(nodeKey(tenantId, nodeId));
    if (conn && this.#isLiveConnection(conn)) {
      this.#drainOnce(conn);
    }
  }

  evictRevoked(tenantId: string, nodeId: string): void {
    const key = nodeKey(tenantId, nodeId);
    const removed = this.#active.get(key);
    if (removed) {
      this.#active.delete(key);
      safeCloseWs(removed.ws, TOKEN_REVOKED_CLOSE_CODE, 'worker_token_revoked');
      this.#closeTerminalChannelsFor(
        key,
        removed.ownerToken,
        TERMINAL_LOST_CLOSE_CODE,
        'worker_revoked',
      );
      this.#relay.failInFlightForConnection(
        tenantId,
        nodeId,
        removed.connectionId,
        'worker_token_revoked',
        removed.ownerToken,
      );
    }
    this.#relay.failAllForNode(tenantId, nodeId, 'worker_token_revoked', 401);
  }

  evictStreamForPoll(
    tenantId: string,
    nodeId: string,
    connectionId: string,
  ): void {
    const key = nodeKey(tenantId, nodeId);
    const conn = this.#active.get(key);
    if (!conn) {
      return;
    }
    if (this.#hasFreshHeartbeat(conn) && conn.connectionId !== connectionId) {
      conn.pollPaused = true;
      return;
    }
    this.#active.delete(key);
    safeCloseWs(
      conn.ws,
      CONNECTION_REPLACED_CLOSE_CODE,
      'worker_connection_replaced',
    );
    this.#closeTerminalChannelsFor(
      key,
      conn.ownerToken,
      TERMINAL_LOST_CLOSE_CODE,
      'superseded',
    );
    this.#relay.failInFlightForConnection(
      conn.worker.tenantId,
      conn.worker.nodeId,
      conn.connectionId,
      'personal_worker_stream_replaced',
      conn.ownerToken,
    );
  }

  handleConnection(ws: WebSocket, worker: AuthenticatedWorkerNode): void {
    let registered: ActiveStreamConnection | null = null;
    let helloTimer: NodeJS.Timeout | null = setTimeout(() => {
      helloTimer = null;
      if (!registered) {
        safeCloseWs(ws, HELLO_TIMEOUT_CLOSE_CODE, 'hello_timeout');
      }
    }, this.#helloTimeoutMs);
    helloTimer.unref();

    const clearHelloTimer = () => {
      if (helloTimer) {
        clearTimeout(helloTimer);
        helloTimer = null;
      }
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        return;
      }
      const raw = typeof data === 'string' ? data : data.toString('utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_OUTBOUND_FRAME_BYTES) {
        safeCloseWs(ws, 1009, 'frame_too_large');
        return;
      }
      let frame: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return;
        }
        frame = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const type = asString(frame['type']);
      switch (type) {
        case 'hello':
        case 'heartbeat': {
          const rawConnectionId = asString(frame['connectionId']);
          const connectionId = rawConnectionId.trim();
          if (
            !isValidConnectionId(rawConnectionId) ||
            !isValidConnectionId(connectionId)
          ) {
            safeCloseWs(ws, 4400, 'invalid_connection_id');
            return;
          }
          if (registered && registered.connectionId !== connectionId) {
            safeCloseWs(ws, 4400, 'connection_id_mismatch');
            return;
          }
          if (
            registered &&
            this.#active.get(nodeKey(worker.tenantId, worker.nodeId)) !==
              registered
          ) {
            safeCloseWs(
              ws,
              CONNECTION_REPLACED_CLOSE_CODE,
              'worker_connection_replaced',
            );
            return;
          }
          let heartbeatNow: number;
          try {
            heartbeatNow = this.#auth.recordHeartbeat(worker, {
              connectionId,
              agentBootId: asString(frame['agentBootId']),
              hostBootId: asString(frame['hostBootId']),
              protocolVersion: asInt(frame['protocolVersion'], 1),
              clientVersion: asString(frame['clientVersion']),
              platform: asString(frame['platform']),
              capabilities: asStringArray(frame['capabilities']),
              allowedRoots: asStringArray(frame['allowedRoots']),
              resources: frame['resources'],
            });
          } catch (error) {
            const status =
              error instanceof Error &&
              'status' in error &&
              typeof (error as { status: unknown }).status === 'number'
                ? (error as { status: number }).status
                : 500;
            const closeCode =
              status === 401
                ? TOKEN_REVOKED_CLOSE_CODE
                : status === 426
                  ? 4426
                  : 4400;
            safeCloseWs(
              ws,
              closeCode,
              status === 401 ? 'worker_token_revoked' : 'hello_rejected',
            );
            return;
          }

          if (!registered) {
            registered = this.#register(worker, connectionId, ws, heartbeatNow);
            clearHelloTimer();
          } else {
            registered.lastHeartbeatAt = heartbeatNow;
            registered.pollPaused = false;
          }

          if (type === 'hello') {
            this.#sendJson(registered, {
              type: 'welcome',
              nodeId: worker.nodeId,
              connectionId,
              tokenGeneration: worker.tokenGeneration,
            });
          } else {
            this.#sendJson(registered, {
              type: 'heartbeat.ack',
              now: heartbeatNow,
            });
          }
          this.#drainOnce(registered);
          break;
        }
        case 'reply': {
          if (!registered) {
            return;
          }
          if (
            !this.#auth.isActiveTokenGeneration(
              worker.tenantId,
              worker.nodeId,
              worker.tokenGeneration,
            )
          ) {
            this.#evictIfCurrent(registered);
            return;
          }
          const requestId = asString(frame['requestId']).trim();
          if (!requestId) {
            return;
          }
          this.#relay.submitReply(
            worker.tenantId,
            worker.nodeId,
            requestId,
            registered.connectionId,
            {
              status: parseReplyStatus(frame['status']),
              headers: asStringRecord(frame['headers']),
              ...(typeof frame['body'] === 'string'
                ? { body: frame['body'] }
                : {}),
              ...(typeof frame['errorCode'] === 'string'
                ? { errorCode: frame['errorCode'] }
                : {}),
            },
            registered.ownerToken,
          );
          break;
        }
        case 'terminal.opened': {
          if (!registered) {
            return;
          }
          const channelId = asString(frame['channelId']);
          const channel = this.#verifyChannelOwner(registered, channelId);
          if (channel && !channel.opened) {
            channel.opened = true;
            channel.listener.onOpened();
          }
          break;
        }
        case 'terminal.data': {
          if (!registered) {
            return;
          }
          if (
            !this.#auth.isActiveTokenGeneration(
              worker.tenantId,
              worker.nodeId,
              worker.tokenGeneration,
            )
          ) {
            this.#evictIfCurrent(registered);
            return;
          }
          const channelId = asString(frame['channelId']);
          const channel = this.#verifyChannelOwner(registered, channelId);
          if (!channel || typeof frame['data'] !== 'string') {
            return;
          }
          const rawEncoding = frame['encoding'];
          const encoding =
            rawEncoding === undefined
              ? 'utf8'
              : typeof rawEncoding === 'string'
                ? rawEncoding.trim().toLowerCase()
                : '';
          if (encoding !== 'utf8' && encoding !== 'base64') {
            this.#abortTerminalChannel(
              registered,
              channelId,
              channel,
              'invalid_terminal_encoding',
            );
            return;
          }
          if (
            Buffer.byteLength(frame['data'], 'utf8') > MAX_TERMINAL_DATA_BYTES
          ) {
            this.#abortTerminalChannel(
              registered,
              channelId,
              channel,
              'terminal_frame_too_large',
            );
            return;
          }
          if (encoding === 'base64') {
            if (!isStrictBase64(frame['data'])) {
              this.#abortTerminalChannel(
                registered,
                channelId,
                channel,
                'invalid_base64',
              );
              return;
            }
            channel.listener.onBinary(Buffer.from(frame['data'], 'base64'));
          } else {
            channel.listener.onText(frame['data']);
          }
          break;
        }
        case 'terminal.closed': {
          if (!registered) {
            return;
          }
          const channelId = asString(frame['channelId']);
          const channel = this.#verifyChannelOwner(registered, channelId);
          if (channel && this.#channels.get(channelId) === channel) {
            this.#channels.delete(channelId);
            channel.listener.onClosed(
              asInt(frame['code'], TERMINAL_LOST_CLOSE_CODE),
              asString(frame['reason']),
            );
          }
          break;
        }
        default:
          // Ignore unknown frame types for forward compatibility.
          break;
      }
    });

    const cleanup = () => {
      clearHelloTimer();
      if (registered) {
        this.#unregister(registered);
        registered = null;
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  countTerminalChannels(tenantId: string, nodeId: string): number {
    const key = nodeKey(tenantId, nodeId);
    const conn = this.#active.get(key);
    if (!conn) {
      return 0;
    }
    let count = 0;
    for (const channel of this.#channels.values()) {
      if (channel.key === key && channel.ownerToken === conn.ownerToken) {
        count++;
      }
    }
    return count;
  }

  openTerminalChannel(params: OpenTerminalParams): string | null {
    const key = nodeKey(params.tenantId, params.nodeId);
    const conn = this.#active.get(key);
    if (!conn || !this.#isLiveConnection(conn)) {
      return null;
    }
    if (
      !this.#auth.isActiveTokenGeneration(
        conn.worker.tenantId,
        conn.worker.nodeId,
        conn.worker.tokenGeneration,
      )
    ) {
      this.#evictIfCurrent(conn);
      return null;
    }
    if (
      this.countTerminalChannels(params.tenantId, params.nodeId) >=
      this.#maxTerminalChannelsPerNode
    ) {
      return null;
    }

    const channelId = newChannelId();
    const channel: TerminalChannel = {
      channelId,
      key,
      ownerToken: conn.ownerToken,
      listener: params.listener,
      opened: false,
    };
    this.#channels.set(channelId, channel);

    const frame: Record<string, unknown> = {
      type: 'terminal.open',
      channelId,
      runtimeInstanceId: params.runtimeInstanceId,
      leaseToken: params.leaseToken,
      leaseId: params.leaseId,
      leaseEpoch: params.leaseEpoch,
      sessionId: params.sessionId,
      terminalId: params.terminalId,
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
      ...(params.replay !== undefined ? { replay: params.replay } : {}),
    };

    if (!this.#sendJson(conn, frame)) {
      this.#channels.delete(channelId);
      return null;
    }
    return channelId;
  }

  sendTerminalText(channelId: string, text: string): boolean {
    const channel = this.#channels.get(channelId);
    if (!channel) {
      return false;
    }
    const conn = this.#active.get(channel.key);
    if (!conn || conn.ownerToken !== channel.ownerToken) {
      return false;
    }
    if (conn.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      return false;
    }
    return this.#sendJson(conn, {
      type: 'terminal.data',
      channelId,
      encoding: 'utf8',
      data: text,
    });
  }

  sendTerminalBinary(channelId: string, bytes: Buffer): boolean {
    const channel = this.#channels.get(channelId);
    if (!channel) {
      return false;
    }
    const conn = this.#active.get(channel.key);
    if (!conn || conn.ownerToken !== channel.ownerToken) {
      return false;
    }
    if (conn.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      return false;
    }
    return this.#sendJson(conn, {
      type: 'terminal.data',
      channelId,
      encoding: 'base64',
      data: bytes.toString('base64'),
    });
  }

  closeTerminalChannel(channelId: string, code: number, reason: string): void {
    const channel = this.#channels.get(channelId);
    if (!channel) {
      return;
    }
    this.#channels.delete(channelId);
    const conn = this.#active.get(channel.key);
    if (conn && conn.ownerToken === channel.ownerToken) {
      this.#sendJson(conn, {
        type: 'terminal.close',
        channelId,
        code,
        reason,
      });
    }
  }

  #register(
    worker: AuthenticatedWorkerNode,
    connectionId: string,
    ws: WebSocket,
    lastHeartbeatAt: number,
  ): ActiveStreamConnection {
    const key = nodeKey(worker.tenantId, worker.nodeId);
    const conn: ActiveStreamConnection = {
      worker,
      connectionId,
      ownerToken: Symbol('stream'),
      ws,
      lastHeartbeatAt,
      draining: false,
      pollPaused: false,
    };
    const previous = this.#active.get(key);
    this.#active.set(key, conn);
    if (previous && previous.ws !== ws) {
      safeCloseWs(
        previous.ws,
        CONNECTION_REPLACED_CLOSE_CODE,
        'worker_connection_replaced',
      );
      this.#closeTerminalChannelsFor(
        key,
        previous.ownerToken,
        TERMINAL_LOST_CLOSE_CODE,
        'superseded',
      );
      this.#relay.failInFlightForConnection(
        previous.worker.tenantId,
        previous.worker.nodeId,
        previous.connectionId,
        'personal_worker_stream_replaced',
        previous.ownerToken,
      );
    }
    return conn;
  }

  #unregister(conn: ActiveStreamConnection): void {
    const key = nodeKey(conn.worker.tenantId, conn.worker.nodeId);
    if (this.#active.get(key) !== conn) {
      return;
    }
    this.#active.delete(key);
    this.#auth.markConnectionOffline(
      conn.worker.tenantId,
      conn.worker.nodeId,
      conn.connectionId,
    );
    this.#closeTerminalChannelsFor(
      key,
      conn.ownerToken,
      TERMINAL_LOST_CLOSE_CODE,
      'worker_stream_closed',
    );
    this.#relay.failInFlightForConnection(
      conn.worker.tenantId,
      conn.worker.nodeId,
      conn.connectionId,
      'personal_worker_stream_disconnected',
      conn.ownerToken,
    );
  }

  #evictIfCurrent(conn: ActiveStreamConnection): void {
    const key = nodeKey(conn.worker.tenantId, conn.worker.nodeId);
    if (this.#active.get(key) !== conn) {
      return;
    }
    this.#active.delete(key);
    safeCloseWs(conn.ws, TOKEN_REVOKED_CLOSE_CODE, 'worker_token_revoked');
    this.#closeTerminalChannelsFor(
      key,
      conn.ownerToken,
      TERMINAL_LOST_CLOSE_CODE,
      'worker_revoked',
    );
    this.#relay.failInFlightForConnection(
      conn.worker.tenantId,
      conn.worker.nodeId,
      conn.connectionId,
      'worker_token_revoked',
      conn.ownerToken,
    );
  }

  #drainOnce(conn: ActiveStreamConnection): void {
    if (!this.#isLiveConnection(conn) || conn.draining) {
      return;
    }
    conn.draining = true;
    try {
      let dispatched = 0;
      while (
        this.#isLiveConnection(conn) &&
        conn.ws.bufferedAmount <= MAX_WS_BUFFERED_BYTES &&
        dispatched < MAX_DRAIN_ITEMS_PER_PASS
      ) {
        if (
          !this.#auth.isActiveTokenGeneration(
            conn.worker.tenantId,
            conn.worker.nodeId,
            conn.worker.tokenGeneration,
          )
        ) {
          this.#evictIfCurrent(conn);
          return;
        }
        const claimed = this.#relay.claimQueued(
          conn.worker.tenantId,
          conn.worker.nodeId,
          conn.connectionId,
          DRAIN_BATCH_SIZE,
          conn.ownerToken,
        );
        if (claimed.length === 0) {
          break;
        }
        for (let i = 0; i < claimed.length; i++) {
          const req = claimed[i]!;
          if (
            !this.#sendJson(conn, { type: 'request', request: toWire(req) })
          ) {
            this.#relay.failInFlightForConnection(
              conn.worker.tenantId,
              conn.worker.nodeId,
              conn.connectionId,
              'personal_worker_stream_disconnected',
              conn.ownerToken,
            );
            return;
          }
          dispatched++;
        }
      }
    } finally {
      conn.draining = false;
    }
  }

  #verifyChannelOwner(
    conn: ActiveStreamConnection,
    channelId: string,
  ): TerminalChannel | null {
    if (!channelId) {
      return null;
    }
    const channel = this.#channels.get(channelId);
    if (!channel) {
      return null;
    }
    const key = nodeKey(conn.worker.tenantId, conn.worker.nodeId);
    if (channel.key !== key || channel.ownerToken !== conn.ownerToken) {
      return null;
    }
    return channel;
  }

  #closeTerminalChannelsFor(
    key: string,
    ownerToken: symbol,
    code: number,
    reason: string,
  ): void {
    for (const [channelId, channel] of [...this.#channels.entries()]) {
      if (channel.key === key && channel.ownerToken === ownerToken) {
        this.#channels.delete(channelId);
        try {
          channel.listener.onClosed(code, reason);
        } catch {
          // Best-effort close callback.
        }
      }
    }
  }

  #abortTerminalChannel(
    conn: ActiveStreamConnection,
    channelId: string,
    channel: TerminalChannel,
    reason: string,
  ): void {
    if (this.#channels.get(channelId) !== channel) {
      return;
    }
    this.#channels.delete(channelId);
    this.#sendJson(conn, {
      type: 'terminal.close',
      channelId,
      code: TERMINAL_LOST_CLOSE_CODE,
      reason,
    });
    channel.listener.onClosed(TERMINAL_LOST_CLOSE_CODE, reason);
  }

  #sendJson(
    conn: ActiveStreamConnection,
    payload: Record<string, unknown>,
  ): boolean {
    if (
      conn.ws.readyState !== WebSocket.OPEN ||
      conn.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES
    ) {
      return false;
    }
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text, 'utf8') > MAX_OUTBOUND_FRAME_BYTES) {
      return false;
    }
    try {
      conn.ws.send(text);
      return true;
    } catch {
      return false;
    }
  }
}

function toWire(req: RelayedWorkerRequest): Record<string, unknown> {
  return {
    requestId: req.requestId,
    kind: req.kind,
    method: req.method,
    path: req.path,
    headers: req.headers,
    ...(req.body !== undefined ? { body: req.body } : {}),
    expiresAt: req.expiresAt,
  };
}
