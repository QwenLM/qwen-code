/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sanitizeLogText } from '@qwen-code/channel-base';
import { splitMarkdown } from '@qwen-code/channel-base/markdown-chunks';

/** Shared WeCom intelligent-bot protocol constants, codecs, and outbound helpers. */
export const WECOM_AUTHENTICATION_TIMEOUT_MS = 30_000;
// The Legacy channel's per-message markdown budgets. A managed ledger segment can
// exceed them, so the managed deps split it with the same structure-aware splitter
// and one receipt still covers the whole segment.
export const WECOM_MARKDOWN_CHUNK_BYTES = 3800;
export const WECOM_MARKDOWN_MAX_CHUNK_BYTES = 20_000;

export interface WeComSdkLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface WeComMarkdownSender {
  sendMessage(chatId: string, message: unknown): Promise<unknown>;
}

export function isSecureWeComWsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'wss:';
  } catch {
    return false;
  }
}

export function createWeComSdkLogger(prefix: string): WeComSdkLogger {
  const write = (level: 'warn' | 'error', message: string): void => {
    process.stderr.write(
      `${prefix} SDK ${level}: ${sanitizeLogText(message, 200)}\n`,
    );
  };
  return {
    debug: () => {},
    info: () => {},
    warn: (message: string) => write('warn', message),
    error: (message: string) => write('error', message),
  };
}

// A send failure after some chunks were delivered stays unknown (partially
// delivered, not never sent); the managed adapter's all-unknown classification
// already guarantees that, so this helper only orders the chunks.
export function splitWeComMarkdown(text: string, prefix = ''): string[] {
  if (!text) return [];
  const overhead = Buffer.byteLength(prefix, 'utf8');
  const maxLength = WECOM_MARKDOWN_MAX_CHUNK_BYTES - overhead;
  const contentLimit = WECOM_MARKDOWN_CHUNK_BYTES - overhead;
  if (contentLimit <= 0) {
    throw new Error('WeCom source label exceeds the markdown message limit.');
  }
  const chunks = splitMarkdown(text, {
    targetLength: contentLimit,
    ...(overhead > 0 ? { reservedLength: overhead } : {}),
    maxLength,
    unit: 'utf8',
  });
  return prefix ? chunks.map((chunk) => prefix + chunk) : chunks;
}

export async function sendWeComMarkdownChunks(
  client: WeComMarkdownSender,
  chatId: string,
  chunks: readonly string[],
): Promise<void> {
  for (const chunk of chunks) {
    await client.sendMessage(chatId, {
      msgtype: 'markdown',
      markdown: { content: chunk },
    });
  }
}

export function extractWeComRecord(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const entry = value[key];
  return entry && typeof entry === 'object' && !Array.isArray(entry)
    ? (entry as Record<string, unknown>)
    : undefined;
}

export function extractWeComString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export interface WeComInboundIdentity {
  readonly senderId: string;
  readonly senderName: string;
  readonly chattype: string | undefined;
  readonly isGroup: boolean;
  readonly chatId: string;
}

/**
 * Extract normalized sender/chat routing fields from a WeCom bot frame body.
 * Single-chat frames may omit `chatid`, in which case WeCom addresses the
 * conversation by `from.userid` — the SDK's send contract and the Legacy channel
 * both do this.
 *
 * `trim` selects the caller's pre-existing string semantics rather than
 * normalizing them: the managed path trimmed these fields, while the Legacy
 * `getString` returned them verbatim, so each call site keeps the behavior its
 * own tests pin.
 */
export function extractWeComInboundIdentity(
  body: Record<string, unknown>,
  options: { trim: boolean },
): WeComInboundIdentity {
  const read = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    if (options.trim) return value.trim() ? value.trim() : undefined;
    return value.length > 0 ? value : undefined;
  };
  const from = extractWeComRecord(body, 'from');
  const senderId = read(from?.['userid']) ?? '';
  const senderName = read(from?.['name']) ?? (senderId || 'Unknown');
  const chattype = read(body['chattype']);
  const isGroup = chattype === 'group';
  const rawChatId = read(body['chatid']);
  const chatId = isGroup ? (rawChatId ?? '') : (rawChatId ?? senderId);
  return { senderId, senderName, chattype, isGroup, chatId };
}

export function extractWeComTextFrameContent(
  body: Record<string, unknown>,
): string | undefined {
  const msgtype = extractWeComString(body['msgtype']);
  if (msgtype && msgtype !== 'text') return undefined;
  const text = extractWeComRecord(body, 'text');
  return text ? extractWeComString(text['content']) : undefined;
}
