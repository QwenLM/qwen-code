/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { telegramFormat } from 'telegram-markdown-formatter';
import { acquireManagedChannelLock } from '@qwen-code/channel-base';
import {
  TELEGRAM_API_BASE_URL,
  TELEGRAM_API_TIMEOUT_MS,
  TELEGRAM_CHAT_ID_RE,
  filterNonEmptyTelegramChunks,
  isDefinitiveTelegramError,
  isTelegramHtmlParseError,
  redactTelegramToken,
  splitAttributedTelegramHtml,
  splitAttributedTelegramText,
  stripTelegramHtmlToPlainText,
  type TelegramApiResponse,
  type TelegramMessage,
  type TelegramUpdate,
  type TelegramUser,
} from './telegram-protocol.js';
import type {
  ManagedTelegramAdapterDeps,
  TelegramSendFailure,
  TelegramSendResult,
} from './managed-telegram-adapter.js';

const MAX_TELEGRAM_RESPONSE_BYTES = 10 * 1024 * 1024;

function sendFailure(
  message: string,
  definitive: boolean,
  token: string,
): TelegramSendFailure {
  const err: TelegramSendFailure = new Error(
    redactTelegramToken(message, token),
  );
  err.definitive = definitive;
  return err;
}

interface TelegramHttpResponse {
  status: number;
  rawBody: string;
}

/**
 * Issue one JSON POST against Telegram Bot API using Node's native http/https
 * modules so `HttpsProxyAgent` works reliably for HTTPS proxies (Node's
 * global `fetch` dispatcher only accepts undici agents) and local HTTP servers
 * can be targeted directly via `apiBaseUrl`.
 */
async function postTelegramJson(
  urlStr: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  proxyUrl: string | undefined,
  token: string,
): Promise<TelegramHttpResponse> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(urlStr);
  } catch {
    throw sendFailure('Telegram API URL is invalid.', false, token);
  }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw sendFailure(
      `Unsupported Telegram API protocol: ${targetUrl.protocol}`,
      false,
      token,
    );
  }

  let parsedProxy: URL | undefined;
  if (proxyUrl) {
    try {
      parsedProxy = new URL(proxyUrl);
    } catch {
      throw sendFailure('Telegram proxy URL is invalid.', false, token);
    }
    if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
      throw sendFailure(
        `Unsupported Telegram proxy protocol: ${parsedProxy.protocol}`,
        false,
        token,
      );
    }
  }

  const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const abortController = new AbortController();
  let agent: HttpsProxyAgent<string> | undefined;

  try {
    return await new Promise<TelegramHttpResponse>((resolve, reject) => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Content-Length': String(bodyBuf.length),
      };

      let req: http.ClientRequest;
      try {
        if (parsedProxy && targetUrl.protocol === 'https:') {
          // Pass the AbortSignal into HttpsProxyAgent so an unresponsive
          // proxy CONNECT handshake closes its underlying socket on timeout
          // instead of holding the request open indefinitely.
          agent = new HttpsProxyAgent<'http://'>(parsedProxy, {
            signal: abortController.signal,
          });
          req = https.request(targetUrl, {
            method: 'POST',
            agent,
            headers,
            signal: abortController.signal,
          });
        } else if (parsedProxy && targetUrl.protocol === 'http:') {
          headers['Host'] = targetUrl.host;
          if (parsedProxy.username || parsedProxy.password) {
            const auth = `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`;
            headers['Proxy-Authorization'] =
              `Basic ${Buffer.from(auth, 'utf8').toString('base64')}`;
          }
          const transport = parsedProxy.protocol === 'https:' ? https : http;
          req = transport.request({
            // URL.hostname keeps IPv6 brackets, which getaddrinfo rejects.
            hostname: parsedProxy.hostname.replace(/^\[|\]$/g, ''),
            port:
              parsedProxy.port ||
              (parsedProxy.protocol === 'https:' ? 443 : 80),
            method: 'POST',
            path: targetUrl.toString(),
            headers,
            signal: abortController.signal,
          });
        } else {
          const transport = targetUrl.protocol === 'https:' ? https : http;
          req = transport.request(targetUrl, {
            method: 'POST',
            headers,
            signal: abortController.signal,
          });
        }
      } catch (error) {
        reject(
          sendFailure(
            `Telegram API request setup failed: ${error instanceof Error ? error.message : String(error)}`,
            false,
            token,
          ),
        );
        return;
      }

      let settled = false;
      const done = (
        outcome:
          | { ok: true; value: TelegramHttpResponse }
          | { ok: false; error: TelegramSendFailure },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
      };
      const timer = setTimeout(() => {
        const timeoutError = sendFailure(
          `Telegram API request timed out after ${timeoutMs}ms`,
          false,
          token,
        );
        // Settle the promise with the timeout error before aborting so a
        // synchronous ABORT_ERR on an already-connected socket cannot mask the
        // timeout diagnostic, while still cancelling the proxy CONNECT
        // handshake and destroying the underlying socket immediately.
        done({ ok: false, error: timeoutError });
        abortController.abort(timeoutError);
        req.destroy(timeoutError);
        agent?.destroy();
      }, timeoutMs);

      req.on('error', (error) => {
        done({
          ok: false,
          error: sendFailure(
            `Telegram API request failed: ${error.message}`,
            false,
            token,
          ),
        });
      });

      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          totalBytes += buf.length;
          if (totalBytes > MAX_TELEGRAM_RESPONSE_BYTES) {
            req.destroy();
            done({
              ok: false,
              error: sendFailure(
                'Telegram API response exceeded maximum size.',
                false,
                token,
              ),
            });
            return;
          }
          chunks.push(buf);
        });

        res.on('error', (error) => {
          done({
            ok: false,
            error: sendFailure(
              `Telegram API response error: ${error.message}`,
              false,
              token,
            ),
          });
        });

        res.on('close', () => {
          if (!settled && !res.complete) {
            done({
              ok: false,
              error: sendFailure(
                'Telegram API connection closed before response completed.',
                false,
                token,
              ),
            });
          }
        });

        res.on('end', () => {
          if (!res.complete) {
            done({
              ok: false,
              error: sendFailure(
                'Telegram API response was truncated.',
                false,
                token,
              ),
            });
            return;
          }
          done({
            ok: true,
            value: {
              status: res.statusCode ?? 0,
              rawBody: Buffer.concat(chunks).toString('utf8'),
            },
          });
        });
      });

      req.write(bodyBuf);
      req.end();
    });
  } finally {
    agent?.destroy();
  }
}

function parseTelegramJson<T>(
  rawBody: string,
): TelegramApiResponse<T> | undefined {
  if (rawBody.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as TelegramApiResponse<T>;
  } catch {
    return undefined;
  }
}

export interface ManagedTelegramClientOptions {
  readonly token: string;
  readonly proxyUrl?: string;
  readonly apiBaseUrl?: string;
  readonly timeoutMs?: number;
}

export interface ManagedTelegramClient {
  getMe(): Promise<TelegramUser>;
  getUpdates(offset?: number): Promise<TelegramUpdate[]>;
  sendMessage(chatId: string, text: string): Promise<TelegramSendResult>;
}

/**
 * Production Telegram Bot API client for the managed Telegram adapter.
 *
 * Outbound classification discipline:
 * - HTML parse-entity refusals (400 `parse entities`) retry the failed chunk
 *   as plain text before settling anything.
 * - HTTP 200 requires parsed JSON with `ok === true` to settle accepted;
 *   truncated/non-JSON/`ok !== true` responses stay `definitive: false`.
 * - HTTP 401/407/408/429/5xx, Telegram `error_code === 429`, `retry_after`,
 *   empty/HTML/truncated 4xx bodies, and network/timeout errors stay
 *   `definitive: false` (`unknown`).
 * - Only chunk 0 with parsed JSON carrying a permanent client `error_code`
 *   (e.g. 400/403, excluding 401/407/408/429 and HTML parse errors) settles
 *   `definitive: true` (`rejected`). Any failure on chunk `i > 0` downgrades
 *   to `definitive: false` (`unknown`) because earlier chunks were delivered.
 */
export function createManagedTelegramClient(
  options: ManagedTelegramClientOptions,
): ManagedTelegramClient {
  const token = options.token.trim();
  const apiBase = (options.apiBaseUrl ?? TELEGRAM_API_BASE_URL).replace(
    /\/+$/,
    '',
  );
  const timeoutMs = options.timeoutMs ?? TELEGRAM_API_TIMEOUT_MS;
  const endpoint = (method: string) => `${apiBase}/bot${token}/${method}`;

  async function callReadMethod<T>(
    method: string,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const res = await postTelegramJson(
      endpoint(method),
      payload,
      timeoutMs,
      options.proxyUrl,
      token,
    );
    const data = parseTelegramJson<T>(res.rawBody);
    if (res.status !== 200 || !data || data.ok !== true) {
      const code =
        typeof data?.error_code === 'number' ? ` code ${data.error_code}` : '';
      const desc =
        typeof data?.description === 'string' && data.description
          ? ` (${data.description})`
          : '';
      throw sendFailure(
        `Telegram ${method} failed: HTTP ${res.status}${code}${desc}`,
        false,
        token,
      );
    }
    if (data.result === undefined) {
      throw sendFailure(
        `Telegram ${method} response missing result.`,
        false,
        token,
      );
    }
    return data.result;
  }

  async function sendOneChunk(
    chatId: string,
    chunkIndex: number,
    text: string,
    isHtml: boolean,
  ): Promise<string | undefined> {
    const payload: Record<string, unknown> = isHtml
      ? { chat_id: chatId, text, parse_mode: 'HTML' }
      : { chat_id: chatId, text };
    const res = await postTelegramJson(
      endpoint('sendMessage'),
      payload,
      timeoutMs,
      options.proxyUrl,
      token,
    );
    const data = parseTelegramJson<TelegramMessage>(res.rawBody);

    if (res.status === 200) {
      if (!data) {
        throw sendFailure(
          'Telegram sendMessage returned an unreadable response body.',
          false,
          token,
        );
      }
      if (data.ok === true) {
        const rawMsgId =
          data.result &&
          typeof data.result === 'object' &&
          !Array.isArray(data.result)
            ? (data.result as { message_id?: unknown }).message_id
            : undefined;
        return typeof rawMsgId === 'number' && Number.isSafeInteger(rawMsgId)
          ? String(rawMsgId)
          : undefined;
      }
      const errorCode =
        typeof data.error_code === 'number' &&
        Number.isSafeInteger(data.error_code)
          ? data.error_code
          : undefined;
      const description =
        typeof data.description === 'string' ? data.description : undefined;
      if (
        isHtml &&
        isTelegramHtmlParseError(res.status, errorCode, description)
      ) {
        return await sendOneChunk(
          chatId,
          chunkIndex,
          stripTelegramHtmlToPlainText(text),
          false,
        );
      }
      throw sendFailure(
        `Telegram sendMessage refused: HTTP 200 ok=${String(data.ok)}${errorCode !== undefined ? ` error_code ${errorCode}` : ''}`,
        false,
        token,
      );
    }

    const errorCode =
      typeof data?.error_code === 'number' &&
      Number.isSafeInteger(data.error_code)
        ? data.error_code
        : undefined;
    const description =
      typeof data?.description === 'string' ? data.description : undefined;
    const hasRetryAfter =
      data?.parameters !== undefined &&
      typeof data.parameters === 'object' &&
      data.parameters !== null &&
      typeof data.parameters.retry_after === 'number';

    if (
      isHtml &&
      isTelegramHtmlParseError(res.status, errorCode, description)
    ) {
      return await sendOneChunk(
        chatId,
        chunkIndex,
        stripTelegramHtmlToPlainText(text),
        false,
      );
    }

    const definitive =
      chunkIndex === 0 &&
      !hasRetryAfter &&
      isDefinitiveTelegramError(res.status, errorCode, description);
    throw sendFailure(
      `Telegram sendMessage failed: HTTP ${res.status}${errorCode !== undefined ? ` error_code ${errorCode}` : ''}${description ? ` (${description})` : ''}`,
      definitive,
      token,
    );
  }

  return {
    async getMe(): Promise<TelegramUser> {
      const result = await callReadMethod<TelegramUser>('getMe', {});
      if (
        !result ||
        typeof result !== 'object' ||
        Array.isArray(result) ||
        typeof result.id !== 'number' ||
        !Number.isSafeInteger(result.id) ||
        result.id <= 0
      ) {
        throw sendFailure(
          'Telegram getMe returned an invalid bot identity.',
          false,
          token,
        );
      }
      return result;
    },

    async getUpdates(offset?: number): Promise<TelegramUpdate[]> {
      const result = await callReadMethod<TelegramUpdate[]>('getUpdates', {
        ...(offset !== undefined ? { offset } : {}),
        timeout: 0,
        allowed_updates: ['message'],
      });
      if (!Array.isArray(result)) {
        throw sendFailure(
          'Telegram getUpdates returned a non-array result.',
          false,
          token,
        );
      }
      return result;
    },

    async sendMessage(
      chatId: string,
      text: string,
    ): Promise<TelegramSendResult> {
      if (!TELEGRAM_CHAT_ID_RE.test(chatId)) {
        throw sendFailure('Telegram chat_id is invalid.', true, token);
      }
      if (text.trim().length === 0) {
        throw sendFailure('Telegram message text is empty.', true, token);
      }
      const html = telegramFormat(text);
      const htmlChunks = filterNonEmptyTelegramChunks(
        splitAttributedTelegramHtml(html, undefined, undefined),
      );
      const toSend =
        htmlChunks.length > 0
          ? htmlChunks
          : filterNonEmptyTelegramChunks(
              splitAttributedTelegramText(text, undefined).map((part) => ({
                text: part,
                isHtml: false as const,
              })),
            );
      if (toSend.length === 0) {
        throw sendFailure('Telegram message text is empty.', true, token);
      }

      let firstMessageId: string | undefined;
      for (let i = 0; i < toSend.length; i++) {
        const chunk = toSend[i]!;
        const messageId = await sendOneChunk(
          chatId,
          i,
          chunk.text,
          chunk.isHtml,
        );
        if (firstMessageId === undefined && messageId !== undefined) {
          firstMessageId = messageId;
        }
      }
      return firstMessageId !== undefined ? { messageId: firstMessageId } : {};
    },
  };
}

export function createManagedTelegramDeps(
  options: ManagedTelegramClientOptions,
): ManagedTelegramAdapterDeps {
  const client = createManagedTelegramClient(options);
  return {
    getMe: () => client.getMe(),
    getUpdates: (offset) => client.getUpdates(offset),
    sendMessage: (chatId, text) => client.sendMessage(chatId, text),
    lock: (directory, onCompromised) =>
      acquireManagedChannelLock(directory, onCompromised),
  };
}
