/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

describe('unbindSessionPr', () => {
  const target = {
    number: 16865,
    url: 'https://github.com/QwenLM/qwen-code/pull/16865',
  };

  it('unbinds through the session metadata update and returns the result', async () => {
    const result = { prs: [] };
    const session = {
      ...createMockSession('session-a'),
      updateMetadata: vi.fn(async () => result),
    };
    const { actions } = createActionsHarness({ session });
    await expect(actions.unbindSessionPr(target)).resolves.toBe(result);
    expect(session.updateMetadata).toHaveBeenCalledWith({
      unbindPr: target,
    });
  });

  it('dispatches an unbind_session_pr notice and rethrows on failure', async () => {
    const addNotice = vi.fn();
    const session = {
      ...createMockSession('session-a'),
      updateMetadata: vi.fn(async () => {
        throw new Error('locked');
      }),
    };
    const { actions } = createActionsHarness({ session, addNotice });
    await expect(actions.unbindSessionPr(target)).rejects.toThrow('locked');
    expect(addNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'error',
        operation: 'unbind_session_pr',
        code: 'daemon.unbind_session_pr.failed',
      }),
    );
  });

  it('dispatches an unbind_session_pr notice and rejects when no session is connected (R1-25)', async () => {
    const addNotice = vi.fn();
    const { actions } = createActionsHarness({ session: null, addNotice });
    await expect(actions.unbindSessionPr(target)).rejects.toThrow();
    expect(addNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'error',
        operation: 'unbind_session_pr',
        code: 'daemon.unbind_session_pr.failed',
      }),
    );
  });
});
