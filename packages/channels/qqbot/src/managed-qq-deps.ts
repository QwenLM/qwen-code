/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import WebSocket from 'ws';
import { acquireManagedChannelLock } from '@qwen-code/channel-base';
import { getApiBase, validateGatewayUrl } from './api.js';
import {
  QQ_API_TIMEOUT_MS,
  QQ_GROUP_AND_C2C_INTENT,
  QQ_INVALID_TOKEN_CODES,
  QQ_MESSAGE_CHUNK_LIMIT,
  QQ_OPENID_RE,
  QQ_RATE_LIMIT_CODES,
  QQ_TOKEN_URL,
  isDefinitiveQQHttpFailure,
  parseQQErrorCode,
  redactQQSecret,
  splitQQText,
} from './qq-protocol.js';
import { OpCode } from './types.js';
import type {
  ManagedQqAdapterDeps,
  ManagedQqStreamClient,
  ManagedQqStreamEvent,
  QqSendFailure,
  QqSendResult,
  QqSettings,
} from './managed-qq-adapter.js';

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const TOKEN_REFRESH_LEAD_SECONDS = 60;

function sendFailure(message: string, definitive: boolean): QqSendFailure {
  const err: QqSendFailure = new Error(message);
  err.definitive = definitive;
  return err;
}

class ManagedQqTokenManager {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly tokenUrl: string;
  private readonly now: () => number;
  private cache?: { token: string; expiresAt: number };

  constructor(options: {
    appId: string;
    appSecret: string;
    tokenUrl?: string;
    now?: () => number;
  }) {
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.tokenUrl = options.tokenUrl ?? QQ_TOKEN_URL;
    this.now = options.now ?? Date.now;
  }

  currentToken(): string | undefined {
    return this.cache?.token;
  }

  evict(): void {
    this.cache = undefined;
  }

  async getToken(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw sendFailure('QQ access token request aborted.', false);
    }
    if (this.cache && this.now() < this.cache.expiresAt) {
      return this.cache.token;
    }
    let resp: Response;
    try {
      const timeout = AbortSignal.timeout(QQ_API_TIMEOUT_MS);
      resp = await fetch(this.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: this.appId,
          clientSecret: this.appSecret,
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw sendFailure(
        redactQQSecret(`QQ access token request failed: ${msg}`, [
          this.appSecret,
          this.cache?.token,
        ]),
        false,
      );
    }

    const rawBody = await resp.text().catch(() => '');
    if (!resp.ok) {
      if (resp.status === 401) this.cache = undefined;
      const code = parseQQErrorCode(rawBody);
      if (code !== undefined && QQ_INVALID_TOKEN_CODES.has(code)) {
        this.cache = undefined;
      }
      throw sendFailure(
        `QQ access token request failed: HTTP ${resp.status}${code !== undefined ? ` code ${code}` : ''}`,
        false,
      );
    }

    let data: unknown;
    try {
      data = JSON.parse(rawBody);
    } catch {
      throw sendFailure(
        'QQ access token response returned an unreadable body',
        false,
      );
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw sendFailure(
        'QQ access token response returned a non-object body',
        false,
      );
    }
    const record = data as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (
      typeof record.access_token !== 'string' ||
      !record.access_token.trim()
    ) {
      throw sendFailure('QQ access token response missing access_token', false);
    }
    const rawExpires = Number(record.expires_in);
    const expiresInSec =
      Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 7200;
    const leadMs =
      Math.max(expiresInSec - TOKEN_REFRESH_LEAD_SECONDS, 0) * 1000;
    this.cache = {
      token: record.access_token,
      expiresAt: this.now() + leadMs,
    };
    return this.cache.token;
  }
}

export interface ManagedQqSenderOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly sandbox?: boolean;
  readonly apiBaseUrl?: string;
  readonly tokenUrl?: string;
  readonly chunkLimit?: number;
  readonly now?: () => number;
  /** @internal Shared token manager wired by createManagedQqDeps. */
  readonly tokenManager?: ManagedQqTokenManager;
}

/**
 * Production outbound sender for the managed QQ adapter: caches the bot access
 * token with automatic 60s lead refresh and 401/token-error eviction, splits
 * long replies without breaking UTF-16 surrogate pairs, increments `msg_seq`
 * per chunk, and applies conservative error classification so partial or
 * ambiguous failures stay `definitive: false` (`unknown`).
 */
export function createManagedQqSender(
  options: ManagedQqSenderOptions,
): (
  openId: string,
  text: string,
  messageId: string,
  replyMsgId?: string,
  msgSeq?: number,
  signal?: AbortSignal,
) => Promise<QqSendResult> {
  const apiBase = (
    options.apiBaseUrl ?? getApiBase(Boolean(options.sandbox))
  ).replace(/\/+$/, '');
  const chunkLimit = options.chunkLimit ?? QQ_MESSAGE_CHUNK_LIMIT;
  const tokenManager =
    options.tokenManager ??
    new ManagedQqTokenManager({
      appId: options.appId,
      appSecret: options.appSecret,
      tokenUrl: options.tokenUrl,
      now: options.now,
    });

  return async (
    openId: string,
    text: string,
    _messageId: string,
    replyMsgId?: string,
    msgSeq?: number,
    signal?: AbortSignal,
  ): Promise<QqSendResult> => {
    if (signal?.aborted) {
      throw sendFailure('QQ sendMessage aborted.', false);
    }
    if (!QQ_OPENID_RE.test(openId)) {
      throw sendFailure('QQ openId is invalid.', true);
    }
    const chunks = splitQQText(text, chunkLimit);
    if (chunks.length === 0) {
      throw sendFailure('QQ message text is empty.', true);
    }
    const baseSeq =
      msgSeq !== undefined && Number.isSafeInteger(msgSeq) && msgSeq >= 1
        ? msgSeq
        : 1;

    let firstProviderMessageId: string | undefined;
    for (let i = 0; i < chunks.length; i++) {
      if (signal?.aborted) {
        throw sendFailure('QQ sendMessage aborted.', false);
      }
      const token = await tokenManager.getToken(signal).catch((err) => {
        if (i > 0 && err instanceof Error) {
          throw sendFailure(err.message, false);
        }
        throw err;
      });
      if (signal?.aborted) {
        throw sendFailure('QQ sendMessage aborted.', false);
      }
      const payload: Record<string, unknown> = {
        content: chunks[i]!,
        msg_type: 0,
      };
      if (replyMsgId) {
        payload['msg_id'] = replyMsgId;
        payload['msg_seq'] = baseSeq + i;
      }

      let resp: Response;
      try {
        const timeout = AbortSignal.timeout(QQ_API_TIMEOUT_MS);
        resp = await fetch(
          `${apiBase}/v2/users/${encodeURIComponent(openId)}/messages`,
          {
            method: 'POST',
            headers: {
              Authorization: `QQBot ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          },
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw sendFailure(
          redactQQSecret(`QQ sendMessage request failed: ${msg}`, [
            options.appSecret,
            token,
          ]),
          false,
        );
      }

      const rawBody = await resp.text().catch(() => '');
      if (signal?.aborted) {
        throw sendFailure('QQ sendMessage aborted.', false);
      }
      if (!resp.ok) {
        const code = parseQQErrorCode(rawBody);
        if (
          resp.status === 401 ||
          (code !== undefined && QQ_INVALID_TOKEN_CODES.has(code))
        ) {
          tokenManager.evict();
          throw sendFailure(
            `QQ sendMessage token invalid: HTTP ${resp.status}${code !== undefined ? ` code ${code}` : ''}`,
            false,
          );
        }
        if (
          resp.status === 429 ||
          (code !== undefined && QQ_RATE_LIMIT_CODES.has(code))
        ) {
          throw sendFailure(
            `QQ sendMessage rate limited: HTTP ${resp.status}${code !== undefined ? ` code ${code}` : ''}`,
            false,
          );
        }
        // Only chunk 0 receiving a parseable permanent 4xx JSON error can
        // settle definitively rejected; chunk > 0 always degrades to unknown.
        const definitive =
          i === 0 && isDefinitiveQQHttpFailure(resp.status, code);
        throw sendFailure(
          `QQ sendMessage failed: HTTP ${resp.status}${code !== undefined ? ` code ${code}` : ''}`,
          definitive,
        );
      }

      // Require a parseable JSON object (with absent or zero `code`/`err_code`)
      // carrying a non-empty message `id` before marking the chunk accepted:
      // truncated 200, non-JSON proxy answers, or error-shaped objects without
      // a provider message id stay unknown rather than silently settling an
      // undelivered reply.
      let data: unknown;
      try {
        data = JSON.parse(rawBody);
      } catch {
        throw sendFailure(
          'QQ sendMessage returned an unreadable response body',
          false,
        );
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw sendFailure(
          'QQ sendMessage returned a non-object response body',
          false,
        );
      }
      const record = data as {
        id?: unknown;
        code?: unknown;
        err_code?: unknown;
      };
      const rawCode = record.code ?? record.err_code;
      if (rawCode !== undefined && rawCode !== 0) {
        const numericCode =
          typeof rawCode === 'number' && Number.isFinite(rawCode)
            ? rawCode
            : undefined;
        if (
          numericCode !== undefined &&
          QQ_INVALID_TOKEN_CODES.has(numericCode)
        ) {
          tokenManager.evict();
        }
        throw sendFailure(
          `QQ sendMessage refused: code ${String(rawCode)}`,
          false,
        );
      }
      const providerId = typeof record.id === 'string' ? record.id.trim() : '';
      if (!providerId) {
        throw sendFailure(
          'QQ sendMessage response missing a provider message id',
          false,
        );
      }
      if (i === 0) {
        firstProviderMessageId = providerId;
      }
    }

    return firstProviderMessageId
      ? { providerMessageId: firstProviderMessageId }
      : {};
  };
}

export interface ManagedQqStreamClientOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly sandbox?: boolean;
  readonly apiBaseUrl?: string;
  readonly tokenUrl?: string;
  /**
   * Explicit WebSocket URL override for local tests ONLY. When omitted
   * (production), the client fetches `/gateway` and enforces
   * `validateGatewayUrl` (`wss://*.qq.com`).
   */
  readonly gatewayUrl?: string;
  readonly readyTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** @internal Shared token manager wired by createManagedQqDeps. */
  readonly tokenManager?: ManagedQqTokenManager;
}

/**
 * Production WebSocket Gateway stream client for the managed QQ adapter:
 * resolves the gateway URL via `validateGatewayUrl` (unless explicitly
 * overridden in tests), completes Hello -> Identify/Resume -> Ready, sends
 * heartbeats, dispatches inbound message events, reconnects on drop, and cleans
 * up all timers and sockets on `disconnect()`.
 */
export function createManagedQqStreamClient(
  options: ManagedQqStreamClientOptions,
  onEvent: (event: ManagedQqStreamEvent) => void,
): ManagedQqStreamClient {
  const apiBase = (
    options.apiBaseUrl ?? getApiBase(Boolean(options.sandbox))
  ).replace(/\/+$/, '');
  const now = options.now ?? Date.now;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const reconnectBaseDelayMs =
    options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
  const tokenManager =
    options.tokenManager ??
    new ManagedQqTokenManager({
      appId: options.appId,
      appSecret: options.appSecret,
      tokenUrl: options.tokenUrl,
      now,
    });
  const log = (line: string) => {
    const safe = redactQQSecret(line, [
      options.appSecret,
      tokenManager.currentToken(),
    ]);
    if (options.log) options.log(safe);
    else process.stderr.write(`${safe}\n`);
  };

  let ws: WebSocket | undefined;
  let closed = false;
  let seq: number | null = null;
  let sessionId = '';
  let tryResume = false;
  let heartbeatIntervalMs = 45_000;
  let lastHeartbeatAck = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempts = 0;
  let activeToken = '';
  let abortPendingConnect: (() => void) | undefined;

  function clearHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function clearReadyTimer(): void {
    if (readyTimer) {
      clearTimeout(readyTimer);
      readyTimer = undefined;
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  }

  function startHeartbeat(socket: WebSocket): void {
    clearHeartbeat();
    lastHeartbeatAck = now();
    heartbeatTimer = setInterval(() => {
      if (closed || ws !== socket || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      const elapsed = now() - lastHeartbeatAck;
      if (elapsed > heartbeatIntervalMs * 2) {
        log(`Managed QQ heartbeat ACK timed out (${elapsed}ms); reconnecting.`);
        socket.close(4001);
        return;
      }
      socket.send(JSON.stringify({ op: OpCode.HEARTBEAT, d: seq }));
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  async function resolveGatewayEndpoint(token: string): Promise<string> {
    if (options.gatewayUrl !== undefined) {
      return options.gatewayUrl;
    }
    const resp = await fetch(`${apiBase}/gateway`, {
      headers: { Authorization: `QQBot ${token}` },
      signal: AbortSignal.timeout(QQ_API_TIMEOUT_MS),
    });
    const rawBody = await resp.text().catch(() => '');
    const errorCode = parseQQErrorCode(rawBody);
    if (
      resp.status === 401 ||
      (errorCode !== undefined && QQ_INVALID_TOKEN_CODES.has(errorCode))
    ) {
      tokenManager.evict();
    }
    if (!resp.ok) {
      throw new Error(`QQ Bot gateway request failed (HTTP ${resp.status})`);
    }
    let data: unknown;
    try {
      data = JSON.parse(rawBody);
    } catch {
      throw new Error('QQ Bot gateway response was not valid JSON');
    }
    const record =
      data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : undefined;
    const bodyCode = record?.['code'] ?? record?.['err_code'];
    if (
      typeof bodyCode === 'number' &&
      Number.isFinite(bodyCode) &&
      QQ_INVALID_TOKEN_CODES.has(bodyCode)
    ) {
      tokenManager.evict();
    }
    if (bodyCode !== undefined && bodyCode !== 0) {
      throw new Error(`QQ Bot gateway refused: code ${String(bodyCode)}`);
    }
    const url = record?.['url'];
    if (typeof url !== 'string' || !url.trim()) {
      throw new Error('QQ Bot gateway response missing WebSocket URL');
    }
    // Always enforce the strict wss://*.qq.com boundary on production URLs.
    return validateGatewayUrl(url);
  }

  function scheduleReconnect(): void {
    if (closed || reconnectTimer) return;
    const delayMs = Math.min(
      reconnectBaseDelayMs * 2 ** reconnectAttempts,
      MAX_RECONNECT_DELAY_MS,
    );
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (closed) return;
      void openSession().catch((err) => {
        if (closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        log(`Managed QQ gateway reconnect failed: ${msg}`);
        scheduleReconnect();
      });
    }, delayMs);
    reconnectTimer.unref?.();
  }

  async function openSession(): Promise<void> {
    if (closed) throw new Error('Managed QQ stream is disconnected.');
    const token = await tokenManager.getToken();
    if (closed) throw new Error('Managed QQ stream is disconnected.');
    const gatewayUrl = await resolveGatewayEndpoint(token);
    if (closed) throw new Error('Managed QQ stream is disconnected.');
    activeToken = token;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let ready = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        ready = true;
        abortPendingConnect = undefined;
        clearReadyTimer();
        resolve();
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        abortPendingConnect = undefined;
        clearReadyTimer();
        reject(err);
      };
      abortPendingConnect = () => {
        settleReject(new Error('Managed QQ stream is disconnected.'));
      };

      const socket = new WebSocket(gatewayUrl);
      ws = socket;

      clearReadyTimer();
      readyTimer = setTimeout(() => {
        if (ws !== socket) return;
        socket.close(4002, 'READY timeout');
        settleReject(
          new Error(
            `Managed QQ gateway READY timeout after ${readyTimeoutMs}ms`,
          ),
        );
      }, readyTimeoutMs);
      readyTimer.unref?.();

      const sendHandshake = () => {
        if (closed || ws !== socket || socket.readyState !== WebSocket.OPEN) {
          return;
        }
        if (tryResume && sessionId) {
          socket.send(
            JSON.stringify({
              op: OpCode.RESUME,
              d: {
                token: `QQBot ${activeToken}`,
                session_id: sessionId,
                seq,
              },
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            op: OpCode.IDENTIFY,
            d: {
              token: `QQBot ${activeToken}`,
              intents: QQ_GROUP_AND_C2C_INTENT,
              shard: [0, 1],
              properties: {},
            },
          }),
        );
      };

      socket.on('message', (raw: WebSocket.RawData) => {
        if (closed || ws !== socket) return;
        let msg: Record<string, unknown>;
        try {
          const parsed = JSON.parse(raw.toString()) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return;
          }
          msg = parsed as Record<string, unknown>;
        } catch {
          log('Managed QQ received malformed gateway JSON; ignored.');
          return;
        }

        const op = msg['op'];
        switch (op) {
          case OpCode.HELLO: {
            const interval = Number(
              (msg['d'] as Record<string, unknown> | undefined)?.[
                'heartbeat_interval'
              ],
            );
            heartbeatIntervalMs =
              Number.isFinite(interval) && interval >= 100 ? interval : 45_000;
            sendHandshake();
            break;
          }
          case OpCode.DISPATCH: {
            const s = msg['s'];
            if (typeof s === 'number' && Number.isSafeInteger(s)) {
              seq = s;
            }
            const t = typeof msg['t'] === 'string' ? msg['t'] : '';
            if (t === 'READY') {
              const sid = (msg['d'] as Record<string, unknown> | undefined)?.[
                'session_id'
              ];
              sessionId = typeof sid === 'string' ? sid : '';
              tryResume = Boolean(sessionId);
              reconnectAttempts = 0;
              startHeartbeat(socket);
              settleResolve();
            } else if (t === 'RESUMED') {
              reconnectAttempts = 0;
              startHeartbeat(socket);
              settleResolve();
            } else if (
              t === 'C2C_MESSAGE_CREATE' ||
              t === 'GROUP_AT_MESSAGE_CREATE' ||
              t === 'GROUP_MESSAGE_CREATE'
            ) {
              onEvent({ eventType: t, payload: msg['d'] });
            }
            break;
          }
          case OpCode.HEARTBEAT_ACK: {
            lastHeartbeatAck = now();
            break;
          }
          case OpCode.RECONNECT: {
            socket.close(4000, 'Server requested reconnect');
            break;
          }
          case OpCode.INVALID_SESSION: {
            tryResume = false;
            sessionId = '';
            tokenManager.evict();
            socket.close(4009, 'Invalid session');
            break;
          }
          default:
            break;
        }
      });

      socket.on('close', (code: number) => {
        if (ws === socket) {
          ws = undefined;
          clearHeartbeat();
          clearReadyTimer();
        }
        if (closed) {
          settleReject(new Error('Managed QQ stream is disconnected.'));
          return;
        }
        if (code !== 1000 && code !== 4000) {
          tryResume = false;
          sessionId = '';
          if (code === 4004 || code === 4009) {
            tokenManager.evict();
          }
        }
        if (!ready) {
          settleReject(
            new Error(
              `Managed QQ WebSocket closed before READY (code=${code})`,
            ),
          );
          return;
        }
        scheduleReconnect();
      });

      socket.on('error', (err: Error) => {
        if (ws !== socket) return;
        log(`Managed QQ WebSocket error: ${err.message}`);
        if (!settled) {
          settleReject(
            new Error(
              redactQQSecret(`Managed QQ WebSocket error: ${err.message}`, [
                options.appSecret,
                activeToken,
              ]),
            ),
          );
        }
      });
    });
  }

  return {
    async connect(): Promise<void> {
      closed = false;
      await openSession();
    },
    disconnect(): void {
      closed = true;
      clearReadyTimer();
      clearHeartbeat();
      clearReconnectTimer();
      const abortPending = abortPendingConnect;
      abortPendingConnect = undefined;
      const socket = ws;
      ws = undefined;
      if (socket) {
        try {
          if (abortPending || socket.readyState === WebSocket.CONNECTING) {
            socket.terminate();
          } else if (socket.readyState === WebSocket.OPEN) {
            socket.close(1000);
          }
        } catch {
          // Best-effort close on disconnect.
        }
      }
      abortPending?.();
    },
  };
}

export interface CreateManagedQqDepsOptions {
  readonly settings?: Pick<QqSettings, 'appId' | 'appSecret' | 'sandbox'>;
  readonly apiBaseUrl?: string;
  readonly tokenUrl?: string;
  readonly gatewayUrl?: string;
  readonly chunkLimit?: number;
  readonly readyTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export function createManagedQqDeps(
  options: CreateManagedQqDepsOptions = {},
): ManagedQqAdapterDeps {
  let tokenManager: ManagedQqTokenManager | undefined;
  let activeSender:
    | ((
        openId: string,
        text: string,
        messageId: string,
        replyMsgId?: string,
        msgSeq?: number,
        signal?: AbortSignal,
      ) => Promise<QqSendResult>)
    | undefined;

  const ensureWired = (
    settings: Pick<QqSettings, 'appId' | 'appSecret' | 'sandbox'>,
  ) => {
    tokenManager ??= new ManagedQqTokenManager({
      appId: settings.appId,
      appSecret: settings.appSecret,
      tokenUrl: options.tokenUrl,
      now: options.now,
    });
    activeSender ??= createManagedQqSender({
      appId: settings.appId,
      appSecret: settings.appSecret,
      sandbox: settings.sandbox,
      apiBaseUrl: options.apiBaseUrl,
      tokenUrl: options.tokenUrl,
      chunkLimit: options.chunkLimit,
      now: options.now,
      tokenManager,
    });
  };

  if (options.settings) {
    ensureWired(options.settings);
  }

  return {
    createStreamClient: (settings, onEvent) => {
      ensureWired(settings);
      return createManagedQqStreamClient(
        {
          appId: settings.appId,
          appSecret: settings.appSecret,
          sandbox: settings.sandbox,
          apiBaseUrl: options.apiBaseUrl,
          tokenUrl: options.tokenUrl,
          gatewayUrl: options.gatewayUrl,
          readyTimeoutMs: options.readyTimeoutMs,
          reconnectBaseDelayMs: options.reconnectBaseDelayMs,
          now: options.now,
          log: options.log,
          tokenManager,
        },
        onEvent,
      );
    },
    sendMessage: async (
      openId,
      text,
      messageId,
      replyMsgId,
      msgSeq,
      signal,
    ) => {
      if (!activeSender) {
        throw sendFailure('QQ sender is not initialized.', false);
      }
      return activeSender(openId, text, messageId, replyMsgId, msgSeq, signal);
    },
    lock: (directory, onCompromised) =>
      acquireManagedChannelLock(directory, onCompromised),
    ...(options.chunkLimit !== undefined
      ? { chunkLimit: options.chunkLimit }
      : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.log ? { log: options.log } : {}),
  };
}
