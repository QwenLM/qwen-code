/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const EVENT_INBOX_MESSAGES_EN: Record<string, MessageEntry> = {};
export const EVENT_INBOX_MESSAGES_ZH: Record<string, MessageEntry> = {};
export const EVENT_INBOX_MESSAGES_ZH_TW: Record<string, MessageEntry> = {};
export const EVENT_INBOX_MESSAGES_RU: Record<string, MessageEntry> = {};
export const EVENT_INBOX_MESSAGES_AR: Record<string, MessageEntry> = {};
export const EVENT_INBOX_MESSAGES_JA: Record<string, MessageEntry> = {};
