/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { acquireManagedChannelLock } from '@qwen-code/channel-base';
import { DEFAULT_BASE_URL } from './accounts.js';
import { WeixinApiError, getUpdatesOnce, sendMessageOnce } from './api.js';
import { markdownToPlainText } from './send.js';
import {
  MessageItemType,
  MessageState,
  MessageType,
  type GetUpdatesResp,
} from './types.js';
import {
  WEIXIN_API_TIMEOUT_MS,
  WEIXIN_TEXT_CHUNK_LIMIT,
  isDefinitiveWeixinSendFailure,
  isWeixinSessionExpiredResponse,
  splitWeixinText,
} from './weixin-protocol.js';
import type {
  ManagedWeixinAdapterDeps,
  WeixinSendFailure,
} from './managed-weixin-adapter.js';

function sendFailure(
  message: string,
  definitive: boolean,
  sessionExpired = false,
): WeixinSendFailure {
  const err: WeixinSendFailure = new Error(message);
  err.definitive = definitive;
  if (sessionExpired) {
    err.sessionExpired = true;
  }
  return err;
}

export interface ManagedWeixinClientOptions {
  readonly baseUrl?: string;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface ManagedWeixinClient {
  getUpdates(cursor: string, signal?: AbortSignal): Promise<GetUpdatesResp>;
}

/**
 * Single-shot (non-retrying) iLink Bot polling client for the managed Weixin
 * adapter. Supports custom `baseUrl` and responds immediately to AbortSignal
 * so adapter shutdown never hangs on an in-flight long poll.
 */
export function createManagedWeixinClient(
  options: ManagedWeixinClientOptions,
): ManagedWeixinClient {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? WEIXIN_API_TIMEOUT_MS;
  return {
    getUpdates: (cursor, signal) =>
      getUpdatesOnce(baseUrl, options.token, cursor, {
        timeoutMs,
        signal,
        fetchImpl: options.fetchImpl,
      }),
  };
}

export interface ManagedWeixinSenderOptions {
  readonly baseUrl?: string;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly chunkLimit?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Single-shot (non-retrying) outbound sender for the managed Weixin adapter:
 * strips Markdown to plain text, splits into surrogate-safe chunks, passes the
 * ledger `messageId` as `client_id` on single-chunk sends (distinct fresh
 * `client_id` per chunk on multi-chunk sends), and classifies errors
 * conservatively so partial deliveries or ambiguous/transient answers never
 * settle permanently rejected.
 */
export function createManagedWeixinSender(
  options: ManagedWeixinSenderOptions,
): (
  toUserId: string,
  text: string,
  messageId: string,
  contextToken: string,
) => Promise<void> {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? WEIXIN_API_TIMEOUT_MS;
  const chunkLimit = options.chunkLimit ?? WEIXIN_TEXT_CHUNK_LIMIT;

  return async (
    toUserId: string,
    text: string,
    messageId: string,
    contextToken: string,
  ): Promise<void> => {
    const trimmedTo = toUserId.trim();
    const trimmedContextToken = contextToken.trim();
    if (!trimmedTo || !trimmedContextToken) {
      throw sendFailure(
        'Weixin sendMessage requires non-empty toUserId and contextToken.',
        true,
      );
    }

    const plain = markdownToPlainText(text) || text.trim();
    if (!plain) {
      throw sendFailure('Weixin sendMessage requires non-empty text.', true);
    }
    const chunks = splitWeixinText(plain, chunkLimit);

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      try {
        await sendMessageOnce(
          baseUrl,
          options.token,
          {
            to_user_id: trimmedTo,
            from_user_id: '',
            client_id: chunks.length === 1 ? messageId : randomUUID(),
            message_type: MessageType.BOT,
            message_state: MessageState.FINISH,
            context_token: trimmedContextToken,
            item_list: [
              {
                type: MessageItemType.TEXT,
                text_item: { text: chunk },
              },
            ],
          },
          { timeoutMs, fetchImpl: options.fetchImpl },
        );
      } catch (err) {
        // Any failure after chunk 0 means partial delivery already happened on
        // Weixin, so force unknown (`definitive: false`).
        const sessionExpired =
          err instanceof WeixinApiError && isWeixinSessionExpiredResponse(err);
        const definitive = i === 0 && isDefinitiveWeixinSendFailure(err);
        const detail =
          err instanceof WeixinApiError
            ? `Weixin sendMessage failed (HTTP ${err.status}, ret=${String(err.ret)}, errcode=${String(err.errcode)})`
            : 'Weixin sendMessage failed';
        throw sendFailure(detail, definitive, sessionExpired);
      }
    }
  };
}

export interface ManagedWeixinDepsOptions
  extends ManagedWeixinClientOptions,
    ManagedWeixinSenderOptions {}

export function createManagedWeixinDeps(
  options: ManagedWeixinDepsOptions,
): ManagedWeixinAdapterDeps {
  const client = createManagedWeixinClient(options);
  const sendMessage = createManagedWeixinSender(options);
  return {
    getUpdates: (cursor, signal) => client.getUpdates(cursor, signal),
    sendMessage,
    lock: (directory, onCompromised) =>
      acquireManagedChannelLock(directory, onCompromised),
  };
}
