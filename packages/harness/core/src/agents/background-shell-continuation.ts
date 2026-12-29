/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../protocol/transcript/message.js';
import { isToolResultUserMessage } from '../protocol/transcript/message-utils.js';
import { LOCAL_AGENT_COMPLETION_NOTE } from '../services/taskNotification.js';
import type { TaskRegistry } from '../tasks/task-registry.js';

export const BACKGROUND_AGENT_WAITING_NOTE =
  'This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.';

export const MAX_RETAINED_AGENT_MESSAGES = 200;
export const MAX_RETAINED_AGENT_CHARS = 2_000_000;

/**
 * True while a background subagent still owns a running background Bash/Monitor
 * task or has an undelivered notification from one waiting in the command queue.
 */
export function hasOwnedBackgroundShell(
  registry: TaskRegistry,
  sessionId: string,
  agentId: string,
): boolean {
  return registry.hasOwnedBackgroundShell(sessionId, agentId);
}

export function backgroundAgentResult(
  label: string,
  waiting: boolean,
): { summary: string; note: string } {
  return waiting
    ? {
        summary: `Agent "${label}" is waiting on its own background work`,
        note: BACKGROUND_AGENT_WAITING_NOTE,
      }
    : {
        summary: `Agent "${label}" finished`,
        note: LOCAL_AGENT_COMPLETION_NOTE,
      };
}

function estimateMessageChars(message: Message): number {
  try {
    return JSON.stringify(message).length;
  } catch {
    return 1024;
  }
}

/**
 * Bounds in-memory transcript history retained for `sessionPersistence === false`
 * parked background agents so long-lived daemon sessions cannot grow without bound.
 * Never starts the retained suffix on an orphaned `tool_result` user message.
 */
export function capRetainedAgentMessages(
  messages: readonly Message[] | undefined,
  maxMessages = MAX_RETAINED_AGENT_MESSAGES,
  maxChars = MAX_RETAINED_AGENT_CHARS,
): Message[] | undefined {
  if (!messages || messages.length === 0) return undefined;

  let startIndex = Math.max(0, messages.length - maxMessages);
  let totalChars = 0;
  for (let i = messages.length - 1; i >= startIndex; i--) {
    const chars = estimateMessageChars(messages[i]!);
    if (i < messages.length - 1 && totalChars + chars > maxChars) {
      startIndex = i + 1;
      break;
    }
    totalChars += chars;
  }

  while (
    startIndex < messages.length &&
    messages[startIndex]!.type === 'user' &&
    isToolResultUserMessage(messages[startIndex]!)
  ) {
    startIndex += 1;
  }

  return startIndex < messages.length ? messages.slice(startIndex) : undefined;
}
