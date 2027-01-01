/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';

export function swarmActivationId() {
  return undefined;
}

export function collectSwarmTurns() {
  return { swarmTurns: new Map<string, string>(), latestSwarmTurn: undefined };
}

export function wrapSwarmUserRow(row: ReactNode) {
  return row;
}

export function SwarmChatActions() {
  return null;
}

export function SwarmOpenInlineButton() {
  return null;
}

export function SwarmOpenActionRow() {
  return null;
}
