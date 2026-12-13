/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-row gating for the actions a user message offers in the transcript:
 * editing the newest turn in place and rewinding to a turn.
 */
import type { Message } from '../adapters/types';

export interface EditableUserTurns {
  lastId?: string;
  turnIndexById: Map<string, number>;
}

/**
 * Only the newest user turn can be edited, and only while the transcript
 * still holds the turn the rewind would target (`locked` covers a running
 * turn and a transcript with older history still unloaded or capped).
 */
export function userEditTarget(
  message: Message,
  turns: EditableUserTurns,
  locked: boolean,
): { turnIndex: number; content: string } | undefined {
  if (message.role !== 'user' || locked || message.id !== turns.lastId)
    return undefined;
  return {
    turnIndex: turns.turnIndexById.get(message.id) ?? 0,
    content: message.content,
  };
}

/**
 * A user message gets the rewind button when it starts a turn the rewind
 * dialog can target. Agent-to-agent messages never do, and the button is
 * withheld while a turn runs or the viewport is a frozen snapshot.
 */
export function userRewindHandler(
  message: Message,
  locked: boolean,
  canRewind: ((messageId: string) => boolean) | undefined,
  onRewind: ((messageId: string) => void) | undefined,
): ((messageId: string) => void) | undefined {
  if (
    locked ||
    message.role !== 'user' ||
    message.agentMessage?.sentTo ||
    !canRewind?.(message.id)
  )
    return undefined;
  return onRewind;
}
