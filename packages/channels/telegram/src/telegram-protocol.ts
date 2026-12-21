/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { splitHtmlForTelegram } from 'telegram-markdown-formatter';

/**
 * Shared Telegram Bot API constants, wire types, error classifiers, and HTML
 * formatting/splitting helpers with zero dependency on ChannelBase, shared by
 * both Legacy TelegramChannel and the managed Telegram path.
 */

export const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
export const TELEGRAM_API_TIMEOUT_MS = 15_000;
export const TELEGRAM_MESSAGE_LIMIT = 4096;
export const TELEGRAM_CHAT_ID_RE = /^-?\d+$/;
/**
 * Telegram Bot API resets `update_id` to a random value after at least a week
 * with no new updates, so persisted update cursors expire after 7 days of
 * inactivity instead of permanently blocking smaller post-idle IDs.
 */
export const TELEGRAM_UPDATE_CURSOR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Telegram keeps unconfirmed pending updates for at most 24 hours, so a
 * server-dated update may be up to this much older than the local poll time.
 */
export const TELEGRAM_PENDING_UPDATE_RETENTION_MS = 24 * 60 * 60 * 1000;

const NON_DEFINITIVE_TELEGRAM_CODES: ReadonlySet<number> = new Set([
  401, 407, 408, 429,
]);

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date?: number;
  text?: string;
  message_thread_id?: number;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
    migrate_to_chat_id?: number;
  };
}

/**
 * Extract the numeric bot ID prefix from a Telegram Bot API token formatted as
 * `<digits>:<secret>`. Returns undefined when the token does not match.
 */
export function extractTelegramBotIdFromToken(
  token: string,
): string | undefined {
  const match = /^(\d+):.+$/.exec(token.trim());
  return match?.[1];
}

/**
 * Derive a stable non-secret identity key for state directory scoping without
 * ever persisting or logging the plaintext bot token.
 */
export function deriveTelegramBotIdentityKey(token: string): string {
  const botId = extractTelegramBotIdFromToken(token);
  if (botId) return botId;
  return createHash('sha256').update(token.trim()).digest('hex').slice(0, 16);
}

/**
 * Scrub any literal or URL-encoded copy of the bot token before surfacing an
 * error message to logs or callers.
 */
export function redactTelegramToken(message: string, token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return message;
  let redacted = message.replaceAll(trimmed, '[REDACTED]');
  const encoded = encodeURIComponent(trimmed);
  if (encoded !== trimmed) {
    redacted = redacted.replaceAll(encoded, '[REDACTED]');
  }
  return redacted;
}

/**
 * Whether a Telegram Bot API error indicates an HTML entity parsing failure
 * that should be retried as plain text before classifying the send.
 */
export function isTelegramHtmlParseError(
  status: number,
  errorCode: number | undefined,
  description?: string,
): boolean {
  const effectiveCode = errorCode ?? status;
  return (
    effectiveCode === 400 &&
    typeof description === 'string' &&
    /parse entities/i.test(description)
  );
}

/**
 * Whether a Telegram Bot API error is a definitive permanent client refusal
 * (e.g. 400/403 with parsed numeric error_code, excluding 401/407/408/429 and
 * fallback-recoverable HTML parse-entity refusals).
 */
export function isDefinitiveTelegramError(
  status: number,
  errorCode: number | undefined,
  description?: string,
): boolean {
  if (
    status < 400 ||
    status >= 500 ||
    NON_DEFINITIVE_TELEGRAM_CODES.has(status)
  ) {
    return false;
  }
  if (
    typeof errorCode !== 'number' ||
    !Number.isSafeInteger(errorCode) ||
    errorCode < 400 ||
    errorCode >= 500 ||
    NON_DEFINITIVE_TELEGRAM_CODES.has(errorCode)
  ) {
    return false;
  }
  if (isTelegramHtmlParseError(status, errorCode, description)) {
    return false;
  }
  if (
    typeof description === 'string' &&
    /too many requests/i.test(description)
  ) {
    return false;
  }
  return true;
}

export function escapeTelegramHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function extractTelegramHtmlVisibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

export function stripTelegramHtmlToPlainText(html: string): string {
  const stripped = extractTelegramHtmlVisibleText(html);
  return stripped.trim().length > 0 ? stripped : html;
}

/**
 * Remove chunks that carry no visible text (such as whitespace-only separator
 * chunks or whitespace-only HTML code blocks), because TDLib rejects empty or
 * whitespace-only messages with HTTP 400.
 */
export function filterNonEmptyTelegramChunks(
  chunks: ReadonlyArray<{ text: string; isHtml: boolean }>,
): Array<{ text: string; isHtml: boolean }> {
  return chunks.filter((chunk) => {
    const visible = chunk.isHtml
      ? extractTelegramHtmlVisibleText(chunk.text)
      : chunk.text;
    return visible.trim().length > 0;
  });
}

export function splitAttributedTelegramHtml(
  html: string,
  prefix: string | undefined,
  sourceLabel: string | undefined,
): Array<{ text: string; isHtml: boolean }> {
  const chunks = splitHtmlForTelegram(html);
  const contentLimit = TELEGRAM_MESSAGE_LIMIT - (prefix?.length ?? 0);
  if (contentLimit <= 0) {
    throw new Error('Telegram source label exceeds the message limit.');
  }

  const attributed: Array<{ text: string; isHtml: boolean }> = [];
  for (const chunk of chunks) {
    const split = splitTelegramHtmlAtLimit(chunk, contentLimit);
    if (split) {
      attributed.push(
        ...split.map((part) => ({
          text: `${prefix ?? ''}${part}`,
          isHtml: true,
        })),
      );
      continue;
    }
    attributed.push(
      ...splitAttributedTelegramText(
        extractTelegramHtmlVisibleText(chunk),
        sourceLabel,
      ).map((text) => ({ text, isHtml: false })),
    );
  }
  return attributed;
}

export function splitTelegramHtmlAtLimit(
  html: string,
  limit: number,
): string[] | undefined {
  const tokens = html.match(
    /<[^>]+>|&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);|[\s\S]/giu,
  );
  if (!tokens) return [];

  const chunks: string[] = [];
  const openTags: Array<{ name: string; html: string }> = [];
  let current = '';
  let currentLength = 0;
  let hasContent = false;
  // Tag suffixes are cached and rebuilt only when the tag stack changes,
  // keeping per-token work O(1) instead of O(token × open-tag depth).
  let closingTags = '';
  let reopenedTags = '';
  const refreshTagSuffixes = () => {
    closingTags = [...openTags]
      .reverse()
      .map(({ name }) => `</${name}>`)
      .join('');
    reopenedTags = openTags.map(({ html: tagHtml }) => tagHtml).join('');
  };
  const flush = () => {
    if (!hasContent) return false;
    chunks.push(`${current}${closingTags}`);
    current = reopenedTags;
    currentLength = reopenedTags.length;
    hasContent = false;
    return true;
  };

  for (const token of tokens) {
    const closingMatch = token.match(/^<\/([a-z\d]+)/iu);
    if (closingMatch) {
      const index = openTags.findLastIndex(
        ({ name }) => name === closingMatch[1]?.toLowerCase(),
      );
      if (index !== -1) {
        current += token;
        currentLength += token.length;
        openTags.splice(index, 1);
        refreshTagSuffixes();
        continue;
      }
      // An unmatched closing tag reserves no suffix space from the open tag
      // stack, so it needs the same limit check as ordinary text.
      if (
        currentLength + token.length + closingTags.length > limit &&
        !flush()
      ) {
        return undefined;
      }
      if (currentLength + token.length + closingTags.length > limit) {
        return undefined;
      }
      current += token;
      currentLength += token.length;
      continue;
    }

    const openingMatch = token.match(/^<([a-z\d]+)/iu);
    const isSelfClosing = /^<br\b|\/>$/iu.test(token);
    if (openingMatch && !isSelfClosing) {
      const tag = { name: openingMatch[1].toLowerCase(), html: token };
      const closingForTagLength = tag.name.length + 3;
      const requiredLength = () =>
        currentLength + token.length + closingForTagLength + closingTags.length;
      if (requiredLength() > limit && !flush()) return undefined;
      if (requiredLength() > limit) return undefined;
      current += token;
      currentLength += token.length;
      openTags.push(tag);
      refreshTagSuffixes();
      continue;
    }

    if (currentLength + token.length + closingTags.length > limit && !flush()) {
      return undefined;
    }
    if (currentLength + token.length + closingTags.length > limit) {
      return undefined;
    }
    current += token;
    currentLength += token.length;
    hasContent = true;
  }

  if (hasContent) chunks.push(`${current}${closingTags}`);
  return chunks;
}

export function splitAttributedTelegramText(
  text: string,
  sourceLabel: string | undefined,
): string[] {
  if (text.length === 0) return [];
  const prefix = sourceLabel ? `${sourceLabel} ` : '';
  const contentLimit = TELEGRAM_MESSAGE_LIMIT - prefix.length;
  if (contentLimit <= 0) {
    throw new Error('Telegram source label exceeds the message limit.');
  }

  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(offset + contentLimit, text.length);
    if (
      end < text.length &&
      end - 1 > offset &&
      /[\uD800-\uDBFF]/u.test(text[end - 1] ?? '') &&
      /[\uDC00-\uDFFF]/u.test(text[end] ?? '')
    ) {
      end--;
    }
    chunks.push(`${prefix}${text.slice(offset, end)}`);
    offset = end;
  }
  return chunks;
}
