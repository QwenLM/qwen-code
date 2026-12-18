/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Shared DingTalk protocol constants and frame codecs (no ChannelBase dependency). */
export const TOKEN_API = 'https://oapi.dingtalk.com/gettoken';

export const ROBOT_MESSAGE_HOSTS: ReadonlySet<string> = new Set([
  'api.dingtalk.com',
  'oapi.dingtalk.com',
]);

/**
 * gettoken business errors a retry cannot fix: an invalid appkey/secret or a
 * missing app. Any other errcode (-1 system busy, 88 throttled, ...) is
 * treated as transient so card recovery keeps retrying through it.
 */
export const PERMANENT_TOKEN_ERROR_CODES: ReadonlySet<number> = new Set([
  40001, 40013, 40089, 40096, 90002, 90003,
]);

export function extractDingtalkString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function extractDingtalkTextContent(
  parsed: Record<string, unknown>,
): string | undefined {
  const msgtype = extractDingtalkString(parsed['msgtype']);
  if (msgtype && msgtype !== 'text') return undefined;
  const text = parsed['text'];
  if (text && typeof text === 'object') {
    const content = (text as Record<string, unknown>)['content'];
    if (typeof content === 'string' && content.trim()) return content.trim();
  }
  return undefined;
}
