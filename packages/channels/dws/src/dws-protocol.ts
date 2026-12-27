/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { DwsCommandError, type DwsIdentity } from './dws-client.js';

/**
 * Shared DingTalk Workspace (DWS) constants, profile/text helpers, and error
 * classification with zero dependency on ChannelBase, shared by Legacy
 * DwsChannel and the managed DWS path.
 */

export const DWS_MAX_IM_DELIVERY_CONTENT_CHARS = 12_000;
export const DWS_EVENT_RESTART_DELAY_MS = 2_000;
export const DWS_EVENT_RESTART_MAX_DELAY_MS = 5 * 60_000;
export const DWS_EVENT_STABLE_RESET_MS = 60_000;
export const DWS_MAX_SELF_SENDER_IDS = 20;

export const DWS_DIRECT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'user_im_message_receive_o2o',
  'user_im_message_receive_o2o_all',
]);

export function isDwsDirectEventType(type: string): boolean {
  return DWS_DIRECT_EVENT_TYPES.has(type);
}

/**
 * Returns true if `value` contains any ASCII control character (0x00–0x1F or 0x7F).
 */
export function hasDwsControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripControlCharacters(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) out += value[i]!;
  }
  return out;
}

/**
 * Validate an optional DWS login profile: when provided, it must be a non-empty
 * string without commas or control characters.
 */
export function validateDwsProfile(profile: unknown): string | undefined {
  if (profile === undefined) return undefined;
  if (typeof profile !== 'string') {
    throw new Error('DWS profile must select exactly one login profile.');
  }
  const trimmed = profile.trim();
  if (!trimmed || trimmed.includes(',') || hasDwsControlCharacters(profile)) {
    throw new Error('DWS profile must select exactly one login profile.');
  }
  return trimmed;
}

/**
 * Derive a stable control-free accountId for control-plane registration,
 * preferring the authenticated identity profile, then the configured profile,
 * falling back to a stable default.
 */
export function deriveDwsAccountId(
  identity: DwsIdentity | undefined,
  configuredProfile: string | undefined,
): string {
  const candidates = [identity?.profile, configuredProfile];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const cleaned = stripControlCharacters(candidate).trim();
    if (cleaned.length > 0) return cleaned;
  }
  return 'default';
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

/**
 * Split outbound IM text into chunks of at most `limit` UTF-16 code units
 * without ever splitting a UTF-16 surrogate pair. Prefers newline boundaries
 * in the second half of a window when available.
 */
export function splitDwsImText(
  text: string,
  limit = DWS_MAX_IM_DELIVERY_CONTENT_CHARS,
): string[] {
  if (text.length === 0) return [];
  const maxLen = Number.isFinite(limit)
    ? Math.max(2, Math.floor(limit))
    : DWS_MAX_IM_DELIVERY_CONTENT_CHARS;
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + maxLen, text.length);
    if (end < text.length) {
      const minPreferred = offset + Math.floor(maxLen / 2);
      const newlineIdx = text.lastIndexOf('\n', end - 1);
      if (newlineIdx >= minPreferred) {
        end = newlineIdx + 1;
      }
      if (
        end > offset &&
        end < text.length &&
        isHighSurrogate(text.charCodeAt(end - 1))
      ) {
        end -= 1;
      }
      if (end === offset) {
        end = Math.min(offset + 2, text.length);
      }
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

/**
 * Derive a deterministic per-chunk UUIDv5 idempotency key from a segment's
 * messageId and chunk index so multi-chunk sends never collide on `--uuid`.
 */
export function deriveDwsChunkIdempotencyKey(
  messageId: string,
  chunkIndex: number,
): string {
  const hex = createHash('sha256')
    .update(`${messageId}\u0000chunk\u0000${chunkIndex}`)
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

/** Outbound send failure classified by the DWS managed deps. */
export interface DwsSendFailure extends Error {
  definitive?: boolean;
}

export function createDwsSendFailure(
  message: string,
  definitive: boolean,
): DwsSendFailure {
  const error: DwsSendFailure = new Error(message);
  error.definitive = definitive;
  return error;
}

/**
 * Conservative send-failure classifier for managed DWS:
 * - Any `DwsCommandError` (whether `outcome: 'not_sent'` from ENOENT/EACCES/
 *   ENOMEM spawn failures or `outcome: 'unknown'` from non-zero exit / timeout)
 *   is NEVER definitive so transient local/auth/network/rate-limit faults stay
 *   `unknown` rather than permanently rejecting the user's delivery.
 * - Only an explicit `definitive: true` client parameter/target refusal (for
 *   example invalid target or blank text before chunk 0 is sent) returns true.
 */
export function isDefinitiveDwsSendFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof DwsCommandError) return false;
  return (error as { definitive?: unknown }).definitive === true;
}
