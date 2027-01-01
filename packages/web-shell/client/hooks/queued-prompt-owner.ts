/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QueuedPrompt } from '../components/QueuedPromptDisplay';

export function queueOwnerKey(
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  return sessionId ? `${workspaceCwd ?? ''}\u0000${sessionId}` : undefined;
}

/**
 * Resolve the stash key holding `sessionId`'s prompts as of NOW.
 *
 * The workspace half of an owner key can resolve — or change — at any time, and
 * the owner-change effect relocates the whole stash onto the new key and
 * deletes the old one. A key captured when an insert started can therefore be
 * gone by the time that insert settles; writing through it would silently drop
 * the update. Session ids are unique (the same invariant the relocation itself
 * relies on), so any stash whose session half matches belongs to this session.
 */
export function resolveStashKey(
  stash: ReadonlyMap<string, QueuedPrompt[]>,
  capturedKey: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (capturedKey !== undefined && stash.has(capturedKey)) return capturedKey;
  if (!sessionId) return capturedKey;
  const suffix = `\u0000${sessionId}`;
  for (const key of stash.keys()) {
    if (key.endsWith(suffix)) return key;
  }
  return capturedKey;
}

// The cwd can resolve or change while a session is away. The session id
// stays unique and promotion preserves the daemon row id.
export class QueueRemovalReceipts {
  private readonly callbacks = new Map<string, Map<string, () => void>>();

  stash(sessionId: string, rows: readonly QueuedPrompt[]) {
    for (const row of rows) {
      const id = row.serverPromptId ?? row.midTurnMessageId;
      if (!id || !row.onRemoved) continue;
      const pending =
        this.callbacks.get(sessionId) ?? new Map<string, () => void>();
      pending.set(id, row.onRemoved);
      this.callbacks.set(sessionId, pending);
    }
  }

  take(sessionId: string | undefined, id: string) {
    if (!sessionId) return undefined;
    const pending = this.callbacks.get(sessionId);
    if (!pending) return undefined;
    const callback = pending.get(id);
    pending.delete(id);
    if (!pending.size) this.callbacks.delete(sessionId);
    return callback;
  }

  reconciled(sessionId: string | undefined) {
    if (sessionId) this.callbacks.delete(sessionId);
  }
}
