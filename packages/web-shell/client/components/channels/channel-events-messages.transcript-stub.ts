/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type ChannelEventsMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const CHANNEL_EVENTS_MESSAGES_EN: Record<string, ChannelEventsMessage> =
  {};
export const CHANNEL_EVENTS_MESSAGES_ZH: Record<string, ChannelEventsMessage> =
  {};
export const CHANNEL_EVENTS_MESSAGES_RU: Record<string, ChannelEventsMessage> =
  {};
export const CHANNEL_EVENTS_MESSAGES_JA: Record<string, ChannelEventsMessage> =
  {};
