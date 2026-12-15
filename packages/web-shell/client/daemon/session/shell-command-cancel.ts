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

let shellPromptSlot = 0;

export function getNextShellPromptKey(sessionId: string): string {
  shellPromptSlot += 1;
  return `${getShellPromptKey(sessionId)}:${shellPromptSlot}`;
}

export function hasActiveShellPrompt(
  activePrompts: ReadonlyMap<string, ActivePrompt>,
  sessionId: string,
): boolean {
  const base = getShellPromptKey(sessionId);
  for (const key of activePrompts.keys()) {
    if (key === base || key.startsWith(`${base}:`)) return true;
  }
  return false;
}

export function cancelActiveShellCommand(
  activePrompts: ReadonlyMap<string, ActivePrompt>,
  sessionId: string | undefined,
  command?: string,
): void {
  if (!sessionId) return;
  const wanted = command?.trim();
  for (const [key, active] of activePrompts) {
    if (
      key !== getShellPromptKey(sessionId) &&
      !key.startsWith(`${getShellPromptKey(sessionId)}:`)
    ) {
      continue;
    }
    if (wanted !== undefined && active.command?.trim() !== wanted) continue;
    active.controller.abort();
  }
}
