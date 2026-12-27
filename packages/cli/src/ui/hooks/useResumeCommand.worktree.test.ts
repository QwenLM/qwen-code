/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useResumeCommand } from './useResumeCommand.js';
import { makeSwapSlotClient } from '../../test-utils/mock-swap-slot-client.js';
import { MessageType } from '../types.js';
import { WorktreeRestoreRefusedError } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  makeSwapSlotConfig,
  mockSettings,
} from './useResumeCommand.test-helpers.js';

const worktreeMocks = vi.hoisted(() => ({
  restoreWorktreeContext: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeSessionService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
      >();
    return {
      ...actual,
      restoreWorktreeContext: worktreeMocks.restoreWorktreeContext,
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/services/sessionService.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/sessionService.js')
      >();
    class SessionService {
      constructor(_cwd: string, _options?: unknown) {}
      assertLegacySessionExecution = vi.fn();
      async loadSession(_sessionId: string) {
        return {
          conversation: {
            sessionId: 'session-1',
            projectHash: 'project-1',
            startTime: '2026-07-11T00:00:00.000Z',
            lastUpdated: '2026-07-11T00:00:00.000Z',
            messages: [
              {
                uuid: 'm-0',
                parentUuid: null,
                sessionId: 'session-1',
                timestamp: '2026-07-11T00:00:00.000Z',
                type: 'user',
                cwd: '/tmp/project',
                version: 'test',
                message: { role: 'user', parts: [{ text: 'hello' }] },
              },
            ],
          },
        };
      }
      getSessionTitle(_sessionId: string) {
        return undefined;
      }
      getWorktreeSessionPath(sessionId: string) {
        return `/tmp/worktrees/${sessionId}.worktree.json`;
      }
    }
    return { ...original, SessionService };
  },
);

vi.mock('../utils/resumeHistoryUtils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/resumeHistoryUtils.js')>();
  return {
    ...actual,
    buildResumedHistoryItems: vi.fn(() => [
      { id: 1, type: 'user', text: 'hi' },
    ]),
  };
});

function renderResume(
  config: ReturnType<typeof makeSwapSlotConfig>,
  addItem: ReturnType<typeof vi.fn>,
  onResumeWorktreeContext: ReturnType<typeof vi.fn>,
) {
  return renderHook(() =>
    useResumeCommand({
      config,
      settings: mockSettings,
      historyManager: {
        addItem,
        clearItems: vi.fn(),
        loadHistory: vi.fn(),
      },
      startNewSession: vi.fn(),
      seedPromptCount: vi.fn(),
      onResumeWorktreeContext,
    }),
  );
}

describe('useResumeCommand worktree context', () => {
  beforeEach(() => {
    worktreeMocks.restoreWorktreeContext.mockReset();
  });

  it('restores the worktree context and arms the reminder after in-app /resume', async () => {
    const contextMessage =
      '[Resumed] Active worktree: "feat-x" at /repo/.qwen/worktrees/feat-x ' +
      '(branch: worktree-feat-x). Continue using this path for all file operations.';
    worktreeMocks.restoreWorktreeContext.mockResolvedValue({
      contextMessage,
      session: { slug: 'feat-x' },
    });
    const addItem = vi.fn();
    const onResumeWorktreeContext = vi.fn();
    const config = makeSwapSlotConfig(makeSwapSlotClient());
    Object.assign(config, {
      getWorktreeRoot: () => '/repo/.qwen/worktrees',
      getShellExecutionSandbox: () => undefined,
    });
    const { result } = renderResume(config, addItem, onResumeWorktreeContext);

    await act(async () => {
      await result.current.handleResume('session-1');
    });

    expect(worktreeMocks.restoreWorktreeContext).toHaveBeenCalledTimes(1);
    const call = worktreeMocks.restoreWorktreeContext.mock.calls[0];
    expect(call[0]).toBe('/tmp/worktrees/session-1.worktree.json');
    expect(call[2]).toBe('session-1');
    expect(call[3]).toBe('/repo/.qwen/worktrees');
    expect(addItem).toHaveBeenCalledWith(
      { type: MessageType.INFO, text: contextMessage },
      expect.any(Number),
    );
    expect(onResumeWorktreeContext).toHaveBeenLastCalledWith(
      contextMessage,
      'session-1',
    );
  });

  it('surfaces a worktree restore refusal as a WARNING item on in-app /resume', async () => {
    worktreeMocks.restoreWorktreeContext.mockImplementation(
      async (_sidecarPath: string, onWarn?: (error: unknown) => void) => {
        onWarn?.(
          new WorktreeRestoreRefusedError(
            'Worktree marker owner other-session does not match session session-1; refusing restore and preserving sidecar.',
          ),
        );
        return { contextMessage: null, session: null };
      },
    );
    const addItem = vi.fn();
    const onResumeWorktreeContext = vi.fn();
    const { result } = renderResume(
      makeSwapSlotConfig(makeSwapSlotClient()),
      addItem,
      onResumeWorktreeContext,
    );

    await act(async () => {
      await result.current.handleResume('session-1');
    });

    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.WARNING,
        text: expect.stringContaining('refusing restore'),
      }),
      expect.any(Number),
    );
    expect(onResumeWorktreeContext).toHaveBeenCalledWith(null, 'session-1');
  });

  it('leaves the reminder unarmed when the resumed session has no live worktree', async () => {
    worktreeMocks.restoreWorktreeContext.mockResolvedValue({
      contextMessage: null,
      session: null,
    });
    const addItem = vi.fn();
    const onResumeWorktreeContext = vi.fn();
    const { result } = renderResume(
      makeSwapSlotConfig(makeSwapSlotClient()),
      addItem,
      onResumeWorktreeContext,
    );

    await act(async () => {
      await result.current.handleResume('session-1');
    });

    expect(addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.INFO,
        text: expect.stringContaining('Active worktree'),
      }),
      expect.any(Number),
    );
    expect(onResumeWorktreeContext).toHaveBeenCalledWith(null, 'session-1');
  });

  it('skips the restore when a shell execution sandbox is configured', async () => {
    const onResumeWorktreeContext = vi.fn();
    const config = makeSwapSlotConfig(makeSwapSlotClient());
    Object.assign(config, {
      getShellExecutionSandbox: () => ({}),
    });
    const { result } = renderResume(config, vi.fn(), onResumeWorktreeContext);

    await act(async () => {
      await result.current.handleResume('session-1');
    });

    expect(worktreeMocks.restoreWorktreeContext).not.toHaveBeenCalled();
    expect(onResumeWorktreeContext).toHaveBeenCalledWith(null, 'session-1');
  });

  it('drops a restore result when the session switches during the await', async () => {
    const configMessage =
      '[Resumed] Active worktree: "feat-x" at /repo/.qwen/worktrees/feat-x ' +
      '(branch: worktree-feat-x). Continue using this path for all file operations.';
    let finishRestore:
      | ((value: { contextMessage: string; session: null }) => void)
      | undefined;
    let warnDuringRestore: ((error: unknown) => void) | undefined;
    worktreeMocks.restoreWorktreeContext.mockImplementation(
      (_sidecarPath: string, onWarn?: (error: unknown) => void) =>
        new Promise((resolve) => {
          warnDuringRestore = onWarn;
          finishRestore = resolve;
        }),
    );
    const addItem = vi.fn();
    const onResumeWorktreeContext = vi.fn();
    const config = makeSwapSlotConfig(makeSwapSlotClient());
    const { result } = renderResume(config, addItem, onResumeWorktreeContext);
    const resumePromise = result.current.handleResume('session-1');
    await vi.waitFor(() => expect(finishRestore).toBeDefined());

    vi.spyOn(config, 'getSessionId').mockReturnValue('session-cleared');
    warnDuringRestore?.(
      new WorktreeRestoreRefusedError(
        'Worktree marker owner other-session does not match session session-1; refusing restore and preserving sidecar.',
      ),
    );
    finishRestore?.({
      contextMessage: configMessage,
      session: null,
    });
    await act(async () => {
      await resumePromise;
    });

    expect(addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: MessageType.INFO }),
      expect.any(Number),
    );
    expect(addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: MessageType.WARNING }),
      expect.any(Number),
    );
    expect(onResumeWorktreeContext).toHaveBeenCalledTimes(1);
    expect(onResumeWorktreeContext).toHaveBeenCalledWith(null, 'session-1');
  });
});
