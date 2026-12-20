/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as lark from '@larksuiteoapi/node-sdk';
import { acquireManagedChannelLock } from '@qwen-code/channel-base';
import {
  FEISHU_API_BASE_URL,
  FEISHU_API_TIMEOUT_MS,
  FEISHU_ID_RE,
  FEISHU_INVALID_TOKEN_CODES,
  FEISHU_PERMANENT_AUTH_CODES,
  FEISHU_RATE_LIMIT_CODES,
  isDefinitiveFeishuHttpStatus,
  type FeishuMessageEvent,
} from './feishu-protocol.js';
import {
  buildCardContent,
  extractTitle,
  FEISHU_CHUNK_LIMIT,
  splitChunks,
} from './markdown.js';
import type {
  FeishuSendFailure,
  FeishuSettings,
  ManagedFeishuAdapterDeps,
  ManagedFeishuStreamClient,
} from './managed-feishu-adapter.js';

// One proxy dispatcher per call, destroyed afterwards, mirroring the managed
// DingTalk deps. In the esbuild-bundled CLI a dynamic import of the CJS undici
// package is default-only, so a named import would fail at runtime.
async function withProxyDispatcher<T>(
  proxy: string | undefined,
  fn: (dispatcher: import('undici').Dispatcher | undefined) => Promise<T>,
): Promise<T> {
  let dispatcher: import('undici').Dispatcher | undefined;
  try {
    if (proxy) {
      const { default: undici } = await import('undici');
      dispatcher = new undici.EnvHttpProxyAgent({
        httpProxy: proxy,
        httpsProxy: proxy,
      });
    }
    return await fn(dispatcher);
  } finally {
    await dispatcher?.destroy().catch(() => undefined);
  }
}

function sendFailure(message: string, definitive: boolean): FeishuSendFailure {
  const err: FeishuSendFailure = new Error(message);
  err.definitive = definitive;
  return err;
}

export interface ManagedFeishuSenderOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly proxyUrl?: string;
  readonly apiBaseUrl?: string;
  readonly now?: () => number;
}

/**
 * Production outbound sender for the managed Feishu adapter: caches
 * `tenant_access_token` with automatic 401/expired-code eviction, chunks long
 * segments with the shared `markdown.ts` helpers, and sends each chunk as a
 * Feishu interactive markdown card.
 *
 * Classification discipline: a failure is `definitive: true` (rejected) ONLY
 * when chunk 0 fails before any chunk was delivered with a provably permanent
 * client/auth refusal. A failure on chunk > 0 (partial delivery) or any
 * 408/429/5xx/network failure stays `definitive: false` (unknown) so a
 * partially delivered reply is never misclassified as never sent.
 */
export function createManagedFeishuSender(
  options: ManagedFeishuSenderOptions,
): (chatId: string, text: string, messageId: string) => Promise<void> {
  const apiBase = (options.apiBaseUrl ?? FEISHU_API_BASE_URL).replace(
    /\/+$/,
    '',
  );
  const now = options.now ?? Date.now;
  let tokenCache: { token: string; expiresAt: number } | undefined;

  async function fetchToken(
    dispatcher: import('undici').Dispatcher | undefined,
  ): Promise<string> {
    if (tokenCache && now() < tokenCache.expiresAt) {
      return tokenCache.token;
    }
    const init: RequestInit & { dispatcher?: import('undici').Dispatcher } = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: options.appId,
        app_secret: options.appSecret,
      }),
      signal: AbortSignal.timeout(FEISHU_API_TIMEOUT_MS),
    };
    if (dispatcher) init.dispatcher = dispatcher;
    const resp = await fetch(
      `${apiBase}/auth/v3/tenant_access_token/internal`,
      init,
    );
    if (!resp.ok) {
      if (resp.status === 401) tokenCache = undefined;
      const errData = (await resp.json().catch(() => undefined)) as
        | { code?: unknown }
        | undefined;
      const code = typeof errData?.code === 'number' ? errData.code : undefined;
      // Never infer permanent credential refusal from a code-less / truncated
      // 4xx body (e.g. HTTP 401 with an empty/HTML proxy body): require a
      // parsed Feishu permanent auth business code before settling rejected.
      const definitive =
        code !== undefined && FEISHU_PERMANENT_AUTH_CODES.has(code);
      throw sendFailure(
        `Feishu tenant_access_token failed: HTTP ${resp.status}`,
        definitive,
      );
    }
    const data = (await resp.json()) as {
      code?: number;
      tenant_access_token?: string;
      expire?: number;
    };
    if (data.code && data.code !== 0) {
      throw sendFailure(
        `Feishu tenant_access_token refused: code ${String(data.code)}`,
        FEISHU_PERMANENT_AUTH_CODES.has(data.code),
      );
    }
    if (!data.tenant_access_token) {
      throw sendFailure(
        'Feishu tenant_access_token missing in response',
        false,
      );
    }
    const expirySeconds = Math.max(Number(data.expire ?? 300), 300);
    tokenCache = {
      token: data.tenant_access_token,
      expiresAt: now() + (expirySeconds - 60) * 1000,
    };
    return tokenCache.token;
  }

  return async (
    chatId: string,
    text: string,
    messageId: string,
  ): Promise<void> => {
    if (!FEISHU_ID_RE.test(chatId)) {
      throw sendFailure('Feishu chat_id is invalid.', true);
    }
    const chunks = splitChunks(text, FEISHU_CHUNK_LIMIT);
    const titleBase = extractTitle(text);

    await withProxyDispatcher(options.proxyUrl, async (dispatcher) => {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        const token = await fetchToken(dispatcher).catch((err) => {
          // A token refusal on chunk > 0 happens after earlier chunks already
          // landed on Feishu, so downgrade to unknown rather than rejected.
          if (i > 0 && err instanceof Error) {
            throw sendFailure(err.message, false);
          }
          throw err;
        });
        const title = i === 0 ? titleBase : `${titleBase} (cont.)`;
        const card = buildCardContent(chunk, { title });
        const payload: Record<string, unknown> = {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
          // Feishu supports a 50-char request uuid for API-side dedupe.
          ...(chunks.length === 1 ? { uuid: messageId.slice(0, 50) } : {}),
        };
        const init: RequestInit & {
          dispatcher?: import('undici').Dispatcher;
        } = {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(FEISHU_API_TIMEOUT_MS),
        };
        if (dispatcher) init.dispatcher = dispatcher;

        const resp = await fetch(
          `${apiBase}/im/v1/messages?receive_id_type=chat_id`,
          init,
        );
        if (!resp.ok) {
          const errData = (await resp.json().catch(() => undefined)) as
            | { code?: unknown }
            | undefined;
          const code =
            typeof errData?.code === 'number' ? errData.code : undefined;
          // Feishu returns HTTP 400 (as well as 401) for expired/invalid
          // tenant_access_token codes (99991663/99991664/99991668), and HTTP
          // 400 for frequency-limit codes (99991400/99991403). Evict the cache
          // on token errors and keep both recoverable rather than settling the
          // user's delivery permanently rejected.
          if (
            resp.status === 401 ||
            (code !== undefined && FEISHU_INVALID_TOKEN_CODES.has(code))
          ) {
            tokenCache = undefined;
            throw sendFailure(
              `Feishu sendMessage token invalid: HTTP ${resp.status} code ${String(code ?? '')}`,
              false,
            );
          }
          if (code !== undefined && FEISHU_RATE_LIMIT_CODES.has(code)) {
            throw sendFailure(
              `Feishu sendMessage rate limited: HTTP ${resp.status} code ${code}`,
              false,
            );
          }
          // Require a parsed numeric Feishu business code before classifying
          // permanent: an empty/HTML/truncated 4xx body (such as a cut-off
          // rate-limit payload on HTTP 400 or a proxy 407) stays unknown.
          throw sendFailure(
            `Feishu sendMessage failed: HTTP ${resp.status}`,
            i === 0 &&
              code !== undefined &&
              resp.status !== 407 &&
              isDefinitiveFeishuHttpStatus(resp.status),
          );
        }
        // Require an affirmative JSON `code === 0` before marking the chunk
        // accepted: a truncated 200 body or non-JSON middlebox response must
        // stay unknown rather than silently settling an undelivered reply.
        let data: { code?: unknown };
        try {
          data = (await resp.json()) as { code?: unknown };
        } catch {
          throw sendFailure(
            'Feishu sendMessage returned an unreadable response body',
            false,
          );
        }
        if (!data || typeof data !== 'object' || data.code !== 0) {
          const code = typeof data?.code === 'number' ? data.code : undefined;
          if (code !== undefined && FEISHU_INVALID_TOKEN_CODES.has(code)) {
            tokenCache = undefined;
            throw sendFailure(
              `Feishu sendMessage token invalid: code ${code}`,
              false,
            );
          }
          // Feishu returns HTTP 200 with a non-zero business code for both
          // transient throttling and permanent target errors; keep ambiguous
          // business errors unknown unless provably an invalid-chat refusal.
          throw sendFailure(
            `Feishu sendMessage refused: code ${String(code ?? 'missing')}`,
            false,
          );
        }
      }
    });
  };
}

export function createManagedFeishuDeps(
  proxyUrl?: string,
  credentials?: { readonly clientId: string; readonly clientSecret: string },
): ManagedFeishuAdapterDeps {
  let activeSender:
    | ((chatId: string, text: string, messageId: string) => Promise<void>)
    | undefined = credentials
    ? createManagedFeishuSender({
        appId: credentials.clientId,
        appSecret: credentials.clientSecret,
        proxyUrl,
      })
    : undefined;

  return {
    createStreamClient: (
      settings: FeishuSettings,
      onMessage: (event: FeishuMessageEvent) => void,
    ): ManagedFeishuStreamClient => {
      activeSender ??= createManagedFeishuSender({
        appId: settings.clientId,
        appSecret: settings.clientSecret,
        proxyUrl,
      });
      let wsClient: lark.WSClient | undefined;
      return {
        async connect(): Promise<void> {
          const dispatcher = new lark.EventDispatcher({});
          dispatcher.register({
            'im.message.receive_v1': (data: unknown) => {
              onMessage(data as FeishuMessageEvent);
              return {};
            },
          });
          wsClient = new lark.WSClient({
            appId: settings.clientId,
            appSecret: settings.clientSecret,
            loggerLevel: lark.LoggerLevel.warn,
          });
          await wsClient.start({ eventDispatcher: dispatcher });
        },
        disconnect(): void {
          wsClient?.close();
          wsClient = undefined;
        },
      };
    },
    sendMessage: async (chatId, text, messageId) => {
      if (!activeSender) {
        throw sendFailure('Feishu sender is not initialized.', false);
      }
      await activeSender(chatId, text, messageId);
    },
    lock: (directory, onCompromised) =>
      acquireManagedChannelLock(directory, onCompromised),
  };
}
