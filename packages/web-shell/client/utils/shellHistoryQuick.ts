/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InputHistoryItem } from './inputHistoryTypes';

export const SHELL_HISTORY_QUICK_LIMIT = 5;

export function selectShellHistoryQuickCommands(
  items: readonly Pick<InputHistoryItem, 'text'>[],
  limit = SHELL_HISTORY_QUICK_LIMIT,
): string[] {
  const seen = new Set<string>();
  const commands: string[] = [];
  for (let i = items.length - 1; i >= 0 && commands.length < limit; i--) {
    const command = items[i]?.text.trim();
    if (!command || seen.has(command)) continue;
    seen.add(command);
    commands.push(command);
  }
  return commands;
}
