/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../../adapters/types';

export function settleStaleStreamingMessage(message: Message): Message {
  if (message.role === 'assistant' || message.role === 'thinking') {
    return message.isStreaming ? { ...message, isStreaming: false } : message;
  }
  if (message.role !== 'tool_group' || !message.thoughts?.length)
    return message;
  let changed = false;
  const thoughts = message.thoughts.map((thought) => {
    if (!thought.isStreaming) return thought;
    changed = true;
    return { ...thought, isStreaming: false };
  });
  return changed ? { ...message, thoughts } : message;
}

/**
 * The content a settleable message carries, ignoring streaming flags. The
 * idle-settle latch records it so a responding render can tell a stale replay
 * row (content never changes) from a genuinely live row that reused the id
 * (content grows every tick).
 */
export function staleStreamingContentSignature(
  message: Message,
): string | undefined {
  if (message.role === 'assistant' || message.role === 'thinking') {
    return message.content;
  }
  if (message.role === 'tool_group' && message.thoughts?.length) {
    return JSON.stringify(message.thoughts.map((thought) => thought.content));
  }
  return undefined;
}

/** Settled copies are pure in the source message; reuse them per source
 * object instead of recloning the same latched rows every streaming frame. */
export function settleStaleStreamingMessageCached(
  cache: WeakMap<Message, Message>,
  message: Message,
): Message {
  const cached = cache.get(message);
  if (cached !== undefined) return cached;
  const next = settleStaleStreamingMessage(message);
  cache.set(message, next);
  return next;
}

/**
 * Whether a message's content is settled (no longer streaming) for both the
 * rendered transcript and `/copy`. A restored replay can retain
 * `isStreaming: true` on historical messages after the daemon reported the
 * session idle; those stale flags count as settled unless the session is
 * still responding.
 */
export function isStreamingSettled(
  message: { readonly isStreaming?: boolean },
  isResponding: boolean,
): boolean {
  return message.isStreaming !== true || !isResponding;
}

export interface SettledMessageStatusSnapshot {
  readonly messages: readonly Message[];
  readonly isResponding: boolean;
}

export function findSettledMessageStatus(
  snapshot: SettledMessageStatusSnapshot | undefined,
  messageId: string,
): boolean | undefined {
  if (!snapshot) return undefined;
  const message = snapshot.messages.find(
    (candidate) => candidate.role === 'assistant' && candidate.id === messageId,
  );
  return message && message.role === 'assistant'
    ? isStreamingSettled(message, snapshot.isResponding)
    : undefined;
}
