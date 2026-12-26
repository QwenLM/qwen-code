/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  movedShellInterruptionReason,
  requestMovedShellCancel,
  shutdownInterruptionReason,
  stopMovedShell,
  type MovedShellMoveState,
} from './session-shell-interruptions.js';

describe('session shell interruption helpers', () => {
  it('keeps unprepared shutdowns distinct from daemon shutdown', () => {
    expect(shutdownInterruptionReason(true)).toBe('daemon_shutdown');
    expect(shutdownInterruptionReason(false)).toBe('session_dispose');
  });

  it('maps only a real closing state to session_dispose', () => {
    expect(movedShellInterruptionReason(true, true)).toBe('session_dispose');
    expect(movedShellInterruptionReason(true, false)).toBeUndefined();
    expect(movedShellInterruptionReason(false, true)).toBeUndefined();
  });

  it('stops a moved shell once and records the interruption reason', () => {
    const registry = { requestCancel: vi.fn() };
    const move: MovedShellMoveState = { shellId: 'bg_0123abcd' };

    stopMovedShell(move, 'session_dispose', registry);
    stopMovedShell(move, 'session_dispose', registry);

    expect(registry.requestCancel.mock.calls).toEqual([
      ['bg_0123abcd', 'session_dispose'],
    ]);
  });

  it('defers cancellation until a shell id is registered while keeping the reason', () => {
    const registry = { requestCancel: vi.fn() };
    const move: MovedShellMoveState = {};

    stopMovedShell(move, 'session_dispose', registry);
    expect(registry.requestCancel).not.toHaveBeenCalled();
    expect(move).toMatchObject({
      stopRequested: true,
      interruptedBy: 'session_dispose',
    });

    move.shellId = 'bg_0123abcd';
    requestMovedShellCancel(registry, move);
    expect(registry.requestCancel.mock.calls).toEqual([
      ['bg_0123abcd', 'session_dispose'],
    ]);
  });

  it('keeps a user stop without an interruption reason', () => {
    const registry = { requestCancel: vi.fn() };
    const move: MovedShellMoveState = { shellId: 'bg_0123abcd' };

    stopMovedShell(move, undefined, registry);

    expect(registry.requestCancel.mock.calls).toEqual([['bg_0123abcd']]);
    expect(move.interruptedBy).toBeUndefined();
  });
});
