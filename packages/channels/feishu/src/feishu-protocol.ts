/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared Feishu (Lark) OpenAPI constants, event wire types, and codecs with
 * zero dependency on ChannelBase, shared by both Legacy FeishuChannel and the
 * managed Feishu path.
 */

export const FEISHU_API_BASE_URL = 'https://open.feishu.cn/open-apis';

/** Validate Feishu ID format to prevent SSRF path traversal in URL interpolation. */
export const FEISHU_ID_RE = /^[a-zA-Z0-9_.:-]+$/;

export const FEISHU_API_TIMEOUT_MS = 15_000;

/** Feishu `im.message.receive_v1` event payload shape. */
export interface FeishuMessageEvent {
  message: {
    message_id: string;
    chat_id: string;
    chat_type: string; // 'p2p' | 'group'
    message_type: string; // 'text' | 'post' | 'image' | 'file' | 'audio' | 'media' | 'interactive'
    content: string; // JSON string
    mentions?: Array<{
      key: string; // @_user_1
      id: { union_id?: string; user_id?: string; open_id?: string };
      name: string;
      tenant_key?: string;
    }>;
    parent_id?: string; // for thread/reply
    root_id?: string;
  };
  sender: {
    sender_id?: {
      union_id?: string;
      user_id?: string;
      open_id?: string;
    };
    sender_type: string; // 'user' | 'app'
    tenant_key?: string;
  };
}

/**
 * Resolve the canonical sender ID from a Feishu event sender block, preferring
 * `open_id`, then `user_id`, then `union_id`.
 */
export function extractFeishuSenderId(
  sender: FeishuMessageEvent['sender'] | undefined,
): string {
  const id = sender?.sender_id;
  const candidate = id?.open_id || id?.user_id || id?.union_id || '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

/**
 * Extract trimmed text content from a Feishu `message_type === 'text'` JSON
 * payload (`{"text":"..."}`). Returns undefined for non-text message types,
 * malformed JSON, or empty text.
 */
export function extractFeishuTextContent(
  messageType: string,
  contentJson: string,
): string | undefined {
  if (messageType !== 'text') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const text = (parsed as Record<string, unknown>)['text'];
  return typeof text === 'string' && text.trim() ? text.trim() : undefined;
}

/**
 * Whether a non-2xx HTTP status from Feishu OpenAPI represents a permanent /
 * definitive client refusal (4xx except 408 timeout and 429 rate limit).
 */
export function isDefinitiveFeishuHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Feishu tenant_access_token business error codes indicating expired/invalid
 * cached tokens that should evict the cache (returned on either HTTP 200 or
 * HTTP 400/401).
 */
export const FEISHU_INVALID_TOKEN_CODES: ReadonlySet<number> = new Set([
  99991663, 99991664, 99991668,
]);

/**
 * Feishu business error codes representing rate-limit / throttling answers
 * that Feishu can return on HTTP 400 as well as HTTP 429; never definitive.
 */
export const FEISHU_RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
  99991400, 99991403,
]);

/**
 * Feishu tenant_access_token business error codes that retry cannot heal
 * (invalid app_id / app_secret).
 */
export const FEISHU_PERMANENT_AUTH_CODES: ReadonlySet<number> = new Set([
  10003, 10014, 20001, 20003,
]);
