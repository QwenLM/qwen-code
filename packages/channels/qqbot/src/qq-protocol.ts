/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared QQ Bot OpenAPI constants, protocol helpers, and pure codecs with zero
 * dependency on ChannelBase, shared by Legacy QQChannel, api.ts, and the
 * managed QQ path.
 */

import { Intent, type QQMessageEvent } from './types.js';

export const QQ_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
export const QQ_API_HOST = 'https://api.sgroup.qq.com';
export const QQ_SANDBOX_HOST = 'https://sandbox.api.sgroup.qq.com';
export const QQ_API_TIMEOUT_MS = 15_000;

/** QQ Bot OPENID format: exactly 32 hex chars (bot and sender OPENIDs). */
export const QQ_OPENID_RE = /^[A-F0-9]{32}$/i;

/**
 * Outbound text chunk limit aligned with QQChannel's MAX_BUFFER_LENGTH so long
 * replies split cleanly without exceeding platform message bounds.
 */
export const QQ_MESSAGE_CHUNK_LIMIT = 4096;

/**
 * Gateway intents for the managed QQ private-chat path: covers both the C2C
 * intent bit and the v2 GROUP_AND_C2C event bit so private messages arrive on
 * both sandbox and production gateways.
 */
export const QQ_GROUP_AND_C2C_INTENT =
  Intent.C2C_MESSAGE | Intent.GROUP_AT_MESSAGE;

/**
 * QQ Bot error codes indicating expired, missing, or invalid access tokens.
 * Encountering any of these must evict the cached token and keep the delivery
 * unknown rather than settling it permanently rejected.
 */
export const QQ_INVALID_TOKEN_CODES: ReadonlySet<number> = new Set([
  11241, 11243, 11244, 11281, 50002,
]);

/**
 * QQ Bot rate-limit / throttling error codes that can be returned on HTTP 400
 * as well as HTTP 429; never definitive rejections.
 */
export const QQ_RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
  11253, 22009, 304023, 304024, 40054005,
]);

/**
 * QQ Bot transient server/storage error codes where retrying or reconciling is
 * safer than permanently rejecting a user reply.
 */
export const QQ_TRANSIENT_ERROR_CODES: ReadonlySet<number> = new Set([
  11254, 304080, 850027, 40034004, 40093001,
]);

export interface ExtractedQQPrivateTextEvent {
  readonly messageId: string;
  readonly senderId: string;
  readonly text: string;
}

/**
 * Extract the canonical private-chat text fields from a QQ `C2C_MESSAGE_CREATE`
 * payload. Returns undefined for bot messages, missing message ids, invalid
 * openids, or empty/whitespace-only content.
 */
export function extractQQPrivateTextEvent(
  event: QQMessageEvent | null | undefined,
): ExtractedQQPrivateTextEvent | undefined {
  if (!event || typeof event !== 'object') return undefined;
  if (!event.author || typeof event.author !== 'object' || event.author.bot) {
    return undefined;
  }
  const messageId = typeof event.id === 'string' ? event.id.trim() : '';
  const rawSender = event.author.user_openid || event.author.id;
  const senderId = typeof rawSender === 'string' ? rawSender.trim() : '';
  const text = typeof event.content === 'string' ? event.content.trim() : '';
  if (!messageId || !senderId || !QQ_OPENID_RE.test(senderId) || !text) {
    return undefined;
  }
  return { messageId, senderId, text };
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/**
 * Split text into chunks of at most `limit` UTF-16 code units without splitting
 * a UTF-16 surrogate pair. Returns an empty array for empty or whitespace-only
 * text so callers never send or fabricate acceptance for blank replies.
 */
export function splitQQText(
  text: string,
  limit: number = QQ_MESSAGE_CHUNK_LIMIT,
): string[] {
  if (!text.trim()) return [];
  const safeLimit = Math.max(1, Math.floor(limit));
  if (text.length <= safeLimit) return [text];

  const chunks: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const remaining = text.length - pos;
    if (remaining <= safeLimit) {
      const tail = text.slice(pos);
      if (tail.trim().length > 0) chunks.push(tail);
      break;
    }

    let hardEnd = pos + safeLimit;
    if (
      hardEnd < text.length &&
      isHighSurrogate(text.charCodeAt(hardEnd - 1)) &&
      isLowSurrogate(text.charCodeAt(hardEnd))
    ) {
      hardEnd =
        hardEnd - 1 > pos ? hardEnd - 1 : Math.min(text.length, pos + 2);
    }

    const minNatural = pos + Math.floor(safeLimit / 2);
    let cut = hardEnd;
    if (hardEnd - pos >= 2) {
      const paraBreak = text.lastIndexOf('\n\n', hardEnd - 2);
      if (paraBreak >= minNatural && paraBreak + 2 <= hardEnd) {
        cut = paraBreak + 2;
      } else {
        const lineBreak = text.lastIndexOf('\n', hardEnd - 1);
        if (lineBreak >= minNatural && lineBreak + 1 <= hardEnd) {
          cut = lineBreak + 1;
        }
      }
    }
    if (cut <= pos) {
      cut = hardEnd;
    }

    const chunk = text.slice(pos, cut);
    if (chunk.trim().length > 0) chunks.push(chunk);
    pos = cut;
  }
  return chunks;
}

/** The platform's numeric error code from a JSON error body, when present. */
export function parseQQErrorCode(text: string): number | undefined {
  try {
    const body = JSON.parse(text) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return undefined;
    }
    const record = body as { code?: unknown; err_code?: unknown };
    const code = record.code ?? record.err_code;
    return typeof code === 'number' && Number.isFinite(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Conservative outbound HTTP error classifier for QQ Bot OpenAPI.
 *
 * Returns true ONLY for 4xx responses outside 401/407/408/429 that carry a
 * parsed numeric QQ error code not belonging to the token-invalid, rate-limit,
 * or transient sets. Empty, HTML, or truncated 4xx bodies stay non-definitive
 * (`false` -> `unknown`).
 */
export function isDefinitiveQQHttpFailure(
  status: number,
  code: number | undefined,
): boolean {
  if (
    status < 400 ||
    status >= 500 ||
    status === 401 ||
    status === 407 ||
    status === 408 ||
    status === 429
  ) {
    return false;
  }
  if (code === undefined || code === 0) return false;
  if (
    QQ_INVALID_TOKEN_CODES.has(code) ||
    QQ_RATE_LIMIT_CODES.has(code) ||
    QQ_TRANSIENT_ERROR_CODES.has(code)
  ) {
    return false;
  }
  return true;
}

/**
 * Replace any non-empty secret values (appSecret, accessToken) in diagnostic
 * strings before logging or throwing.
 */
export function redactQQSecret(
  text: string,
  secrets: ReadonlyArray<string | undefined>,
): string {
  const candidates = new Set<string>();
  for (const s of secrets) {
    if (typeof s !== 'string') continue;
    if (s.length > 0 && s.trim().length > 0) {
      candidates.add(s);
      candidates.add(s.trim());
    }
  }
  const unique = Array.from(candidates).sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const secret of unique) {
    redacted = redacted.split(secret).join('[REDACTED]');
  }
  return redacted;
}
