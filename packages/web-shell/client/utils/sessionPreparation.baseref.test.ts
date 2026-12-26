/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createAndAttachSessionForPrompt } from './sessionPreparation';

type SessionActions = Parameters<
  typeof createAndAttachSessionForPrompt
>[0]['sessionActions'];

describe('createAndAttachSessionForPrompt worktree options', () => {
  it('forwards worktree baseRef and branch into createSession', async () => {
    const session = { sessionId: 'session-1' };
    const actions = {
      createSession: vi.fn(async () => session),
      attachSession: vi.fn(async () => {}),
      clearSession: vi.fn(async () => {}),
      releaseSession: vi.fn(async () => {}),
      setModel: vi.fn(async () => ({ model: 'qwen3' })),
      setReasoningEffort: vi.fn(async () => {}),
    } as unknown as SessionActions;

    await createAndAttachSessionForPrompt({
      sessionActions: actions,
      getCurrentSessionId: () => session.sessionId,
      workspaceCwd: '/ws',
      worktree: {
        slug: 'task',
        baseRef: 'origin/main',
        branch: 'feat/worktree-base',
      },
    });

    expect(actions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/ws',
        worktree: {
          slug: 'task',
          baseRef: 'origin/main',
          branch: 'feat/worktree-base',
        },
      }),
    );
  });
});
