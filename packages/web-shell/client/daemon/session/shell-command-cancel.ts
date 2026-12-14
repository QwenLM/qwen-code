/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ActivePrompt } from './types.js';

/**
 * Key under which a shell command tracks its prompt in the active-prompt map.
 * Shell commands run as their own prompt alongside a conversation turn, so they
 * cannot share the plain session key.
 */
export function getShellPromptKey(sessionId: string): string {
  return `${sessionId}:shell`;
}

export function cancelActiveShellCommand(
  activePrompts: ReadonlyMap<string, ActivePrompt>,
  sessionId: string | undefined,
  command?: string,
): void {
  if (!sessionId) return;
  const active = activePrompts.get(getShellPromptKey(sessionId));
  if (!active) return;
  if (
    command !== undefined &&
    active.command !== undefined &&
    active.command !== command
  ) {
    return;
  }
  active.controller.abort();
}
