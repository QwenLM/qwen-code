/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared WeChat iLink Bot protocol constants, codecs, and classifiers with zero
 * dependency on ChannelBase, shared by both Legacy WeixinChannel and the
 * managed Weixin path.
 */

import { MessageItemType, type BaseInfo, type WeixinMessage } from './types.js';

export const WEIXIN_ILINK_PROTOCOL_VERSION = '2.1.3';
export const WEIXIN_GET_UPDATES_PATH = '/ilink/bot/getupdates';
export const WEIXIN_SEND_MESSAGE_PATH = '/ilink/bot/sendmessage';
export const WEIXIN_TEXT_CHUNK_LIMIT = 2000;
/**
 * Default per-request HTTP timeout for the managed Weixin adapter.
 *
 * Unlike the Legacy daemon loop (which runs `startPollLoop` independently of
 * event-driven sends and therefore holds 40s+ long polls), the managed adapter
 * runs `pollInbound()` and `pullOutbox()` sequentially inside the shared
 * `ManagedChannelDriver` tick. Capping a single poll hold at 15s (overrideable
 * via `timeoutMs`) bounds worst-case outbound reply latency while keeping idle
 * polling around ~3.5 requests/min.
 */
export const WEIXIN_API_TIMEOUT_MS = 15_000;

/** iLink Bot API code returned in `errcode` or `ret` when the session has expired. */
export const WEIXIN_SESSION_EXPIRED_ERRCODE = -14;

/**
 * Non-enumerable marker attached to a locally synthesized empty `GetUpdatesResp`
 * produced after a client-side poll timeout so the adapter never mistakes a
 * local timeout for a server-confirmed healthy session.
 */
export const WEIXIN_POLL_TIMED_OUT = Symbol('weixinPollTimedOut');

/**
 * iLink Bot API error codes that are always transient or recoverable (session
 * expired, system busy, rate limit) and must never settle a delivery as
 * permanently rejected.
 */
export const WEIXIN_TRANSIENT_ERRCODES: ReadonlySet<number> = new Set([
  WEIXIN_SESSION_EXPIRED_ERRCODE,
  -1,
  45011,
]);

export function buildWeixinBaseInfo(): BaseInfo {
  return { channel_version: WEIXIN_ILINK_PROTOCOL_VERSION };
}

type JsonReviverWithContext = (
  this: unknown,
  key: string,
  value: unknown,
  context?: { source?: string },
) => unknown;

/**
 * Parse a Weixin iLink JSON payload while losslessly preserving uint64
 * `message_id` numbers beyond `Number.MAX_SAFE_INTEGER` as exact decimal
 * strings via Node 22's `JSON.parse` reviver `context.source`. Safe integers
 * stay numbers so Legacy callers see unchanged types.
 */
export function parseWeixinJsonObject(raw: string): unknown {
  const reviver: JsonReviverWithContext = (key, value, context) => {
    if (
      key === 'message_id' &&
      typeof value === 'number' &&
      !Number.isSafeInteger(value) &&
      typeof context?.source === 'string' &&
      /^[1-9]\d*$/.test(context.source)
    ) {
      return context.source;
    }
    return value;
  };
  return JSON.parse(raw, reviver as (key: string, value: unknown) => unknown);
}

/**
 * True when a Weixin API response or error indicates session expiry (-14),
 * whether carried on `errcode` or on `ret`.
 */
export function isWeixinSessionExpiredResponse(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { ret?: unknown; errcode?: unknown };
  return (
    candidate.errcode === WEIXIN_SESSION_EXPIRED_ERRCODE ||
    candidate.ret === WEIXIN_SESSION_EXPIRED_ERRCODE
  );
}

/**
 * Extract plain text items from an inbound Weixin message's `item_list`,
 * joining multiple text items with a newline (matching Legacy `monitor.ts`).
 * Returns an empty string for non-text or empty messages.
 */
export function extractWeixinInboundText(msg: WeixinMessage): string {
  if (!Array.isArray(msg.item_list)) return '';
  let textContent = '';
  for (const item of msg.item_list) {
    if (
      item &&
      item.type === MessageItemType.TEXT &&
      typeof item.text_item?.text === 'string' &&
      item.text_item.text.length > 0
    ) {
      textContent += (textContent ? '\n' : '') + item.text_item.text;
    }
  }
  return textContent;
}

/**
 * Split plain text into chunks of at most `limit` UTF-16 code units without
 * ever splitting inside a UTF-16 surrogate pair. Prefers paragraph and line
 * breaks in the second half of each window.
 */
export function splitWeixinText(
  text: string,
  limit: number = WEIXIN_TEXT_CHUNK_LIMIT,
): string[] {
  if (!text) return [];
  const maxLen =
    Number.isFinite(limit) && limit >= 2
      ? Math.floor(limit)
      : WEIXIN_TEXT_CHUNK_LIMIT;
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    if (text.length - offset <= maxLen) {
      chunks.push(text.slice(offset));
      break;
    }
    const windowEnd = offset + maxLen;
    const minSplit = offset + Math.floor(maxLen / 2);
    let splitAt = windowEnd;
    let skipDelim = 0;

    const paraBreak = text.lastIndexOf('\n\n', windowEnd);
    if (paraBreak >= minSplit) {
      splitAt = paraBreak;
      skipDelim = 2;
    } else {
      const lineBreak = text.lastIndexOf('\n', windowEnd);
      if (lineBreak >= minSplit) {
        splitAt = lineBreak;
        skipDelim = 1;
      }
    }

    if (splitAt > offset && splitAt < text.length) {
      const lastCode = text.charCodeAt(splitAt - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        splitAt -= 1;
        skipDelim = 0;
      }
    }

    const chunk = text.slice(offset, splitAt);
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    offset = splitAt + skipDelim;
  }
  return chunks;
}

/**
 * Resolve a stable, non-secret account identifier for the control plane and
 * on-disk state scoping. Never derives the identity from `token` (rotating a
 * credential must keep `accountId` and the ledger directory unchanged to avoid
 * `409 channel_identity_conflict`), and refuses values that contain control
 * characters or match the plaintext token.
 */
export function deriveWeixinAccountId(account: {
  userId?: string;
  token: string;
}): string | undefined {
  const token = account.token.trim();
  const userId =
    typeof account.userId === 'string' ? account.userId.trim() : '';
  if (!userId || /[\r\n\0]/.test(userId) || userId === token) {
    return undefined;
  }
  return userId;
}

/**
 * Validate a Weixin iLink API base URL: must be an http/https URL without
 * control characters or embedded credentials.
 */
export function isValidWeixinBaseUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value.trim());
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

/**
 * Classify whether a Weixin outbound send error is provably permanent
 * (`definitive: true`, settling the delivery rejected) rather than transient or
 * ambiguous (`unknown`).
 *
 * Conservative by design:
 * - Network/timeout errors (status 0), HTTP 401/407/408/429/5xx, and HTTP 200
 *   responses (including ambiguous non-zero ret/errcode or truncated JSON)
 *   always return `false`.
 * - Transient business codes (-14 session expired, -1 system busy, 45011 rate
 *   limit) always return `false`, even on HTTP 4xx.
 * - Code-less or truncated 4xx responses return `false`.
 * - Only HTTP 4xx (excluding 401/407/408/429) carrying a parsed, non-zero,
 *   non-transient numeric `errcode` or `ret` returns `true`.
 */
export function isDefinitiveWeixinSendFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as {
    status?: unknown;
    ret?: unknown;
    errcode?: unknown;
  };
  const status = candidate.status;
  const ret = typeof candidate.ret === 'number' ? candidate.ret : undefined;
  const errcode =
    typeof candidate.errcode === 'number' ? candidate.errcode : undefined;

  if (errcode !== undefined && WEIXIN_TRANSIENT_ERRCODES.has(errcode)) {
    return false;
  }
  if (ret !== undefined && WEIXIN_TRANSIENT_ERRCODES.has(ret)) {
    return false;
  }
  if (
    typeof status !== 'number' ||
    status < 400 ||
    status >= 500 ||
    status === 401 ||
    status === 407 ||
    status === 408 ||
    status === 429
  ) {
    return false;
  }
  if (errcode !== undefined) {
    return errcode !== 0;
  }
  if (ret !== undefined) {
    return ret !== 0;
  }
  return false;
}
