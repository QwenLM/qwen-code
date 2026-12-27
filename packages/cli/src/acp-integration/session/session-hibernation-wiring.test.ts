/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { Session } from './Session.js';

vi.mock('../../nonInteractiveCliCommands.js', () => ({
  ALLOWED_BUILTIN_COMMANDS_NON_INTERACTIVE: [],
  getAvailableCommands: vi.fn().mockResolvedValue([]),
  handleSlashCommand: vi.fn(),
}));

describe('Session turn admission wakes a hibernated session first', () => {
  it('hydrates before admitting the turn, so a trimmed history is never sent', async () => {
    const order: string[] = [];
    const ensureHydrated = vi.fn(async () => {
      order.push('hydrate');
    });
    const assertCanStartTurn = vi.fn(async () => {
      order.push('admit');
    });

    // Turn admission is exercised on a session-shaped stand-in: only the
    // members it reads are supplied, which keeps the ordering contract
    // observable without booting a full ACP session.
    const session = {
      assertHistoryContextAvailable:
        Session.prototype.assertHistoryContextAvailable,
      pendingDeletedApiPromptIds: undefined,
      cwdRestorePending: false,
      closing: false,
      historyMutationActive: false,
      requiresManagedConversationBinding: false,
      hibernation: { ensureHydrated },
      config: { assertCanStartTurn },
    } as unknown as Session;

    await Session.prototype.assertCanStartTurn.call(session);

    expect(ensureHydrated).toHaveBeenCalledOnce();
    expect(assertCanStartTurn).toHaveBeenCalledOnce();
    expect(order).toEqual(['hydrate', 'admit']);
  });

  it('does not admit a turn while the history context is unavailable', async () => {
    const ensureHydrated = vi.fn(async () => {});
    const assertCanStartTurn = vi.fn(async () => {});
    const session = {
      assertHistoryContextAvailable:
        Session.prototype.assertHistoryContextAvailable,
      pendingDeletedApiPromptIds: new Set(['prompt-1']),
      hibernation: { ensureHydrated },
      config: { assertCanStartTurn },
    } as unknown as Session;

    await expect(
      Session.prototype.assertCanStartTurn.call(session),
    ).rejects.toThrow(/Reload the session before using its history/);
    expect(ensureHydrated).not.toHaveBeenCalled();
    expect(assertCanStartTurn).not.toHaveBeenCalled();
  });
});
