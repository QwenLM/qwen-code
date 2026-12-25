/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

const EMPTY: Record<string, MessageEntry> = {};

export const SWARM_PANEL_MESSAGES_EN = EMPTY;
export const SWARM_PANEL_MESSAGES_ZH = EMPTY;
export const SWARM_PANEL_MESSAGES_ZH_TW = EMPTY;
export const SWARM_PANEL_MESSAGES_JA = EMPTY;
export const SWARM_PANEL_MESSAGES_RU = EMPTY;
export const SWARM_PANEL_MESSAGES_AR = EMPTY;
