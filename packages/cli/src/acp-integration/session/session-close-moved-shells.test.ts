/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockBackgroundShellRegistry,
  mockToolRegistry,
  session,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { ShellToolInvocation } from '@qwen-code/qwen-code-core/tools/shell.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

describe('Session — moved shells on close', () => {
  setupSessionTests();

  const shellId = 'bg_0123abcd';
  const shellCall = () => ({
    type: core.StreamEventType.CHUNK,
    value: {
      functionCalls: [
        {
          id: 'sh',
          name: 'run_shell_command',
          args: { command: 'npm test' },
        },
      ],
    },
  });
  const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

  function useShell(moved: Promise<void> = Promise.resolve()) {
    let markRunning!: () => void;
    const running = new Promise<void>((resolve) => {
      markRunning = resolve;
    });
    const execute = vi.fn(
      (
        signal: AbortSignal,
        _onOutput: unknown,
        _config: unknown,
        _setPid: unknown,
        setPromote: (promote: AbortController | undefined) => void,
      ) =>
        new Promise((resolve) => {
          const promote = new AbortController();
          promote.signal.addEventListener(
            'abort',
            () => {
              const reason = promote.signal.reason as {
                onRegistered?: (id: string) => void;
              };
              setPromote(undefined);
              void moved.then(() => {
                reason.onRegistered?.(shellId);
                resolve({
                  llmContent: `moved as ${shellId}`,
                  returnDisplay: 'Promoted to background',
                  keptWhenCancelled: true,
                });
              });
            },
            { once: true },
          );
          signal.addEventListener(
            'abort',
            () => {
              if (!promote.signal.aborted) {
                resolve({ llmContent: 'stopped', returnDisplay: '' });
              }
            },
            { once: true },
          );
          setPromote(promote);
          markRunning();
        }),
    );
    const shell = {
      name: 'run_shell_command',
      kind: core.Kind.Execute,
      build: vi.fn().mockReturnValue(
        Object.assign(Object.create(ShellToolInvocation.prototype), {
          params: { command: 'npm test' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('npm test'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        }),
      ),
    };
    mockToolRegistry.getTool.mockReturnValue(shell);
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    const requestCancel = vi.fn();
    Object.assign(mockBackgroundShellRegistry, { requestCancel });
    return { running, requestCancel };
  }

  function usePostToolHook(
    output: Promise<{ decision: 'allow' | 'block'; continue?: false }>,
  ) {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getMessageBus = vi.fn().mockReturnValue({
      request: async ({ eventName }: { eventName: string }) => {
        if (eventName === 'PostToolUse') {
          return { success: true, output: await output };
        }
        return { success: true, output: { decision: 'allow' } };
      },
    });
  }

  const startPrompt = (signal?: AbortSignal) =>
    session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'do it' }],
      },
      {
        version: 1,
        sessionId: 'test-session-id',
        promptId: 'rpc-steer',
      },
      signal,
    );

  const setupStream = () => {
    mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
      .mockResolvedValue(createEmptyStream());
  };

  it('marks delayed-registered moved shells as session close on cancelPromptAdmission while closing', async () => {
    let settleMove!: () => void;
    const moved = new Promise<void>((resolve) => {
      settleMove = resolve;
    });
    const { running, requestCancel } = useShell(moved);
    setupStream();
    const cancellation = new AbortController();
    const done = startPrompt(cancellation.signal);
    await running;
    session.sendMidTurnInputNow();
    const releaseClose = session.beginClose('user');
    session.cancelPromptAdmission(cancellation, 'qwen:user-cancel');
    await nextTick();
    expect(requestCancel).not.toHaveBeenCalled();
    settleMove();

    await expect(done).resolves.toMatchObject({ stopReason: 'cancelled' });
    await vi.waitFor(() =>
      expect(requestCancel.mock.calls).toEqual([[shellId, 'session_dispose']]),
    );
    releaseClose();
  });

  it('marks moved shells as session close when a user stop cancels during close', async () => {
    const { running, requestCancel } = useShell();
    setupStream();
    const done = startPrompt();
    await running;
    session.sendMidTurnInputNow();
    const releaseClose = session.beginClose('user');
    const stopping = session.cancelPendingPrompt(undefined, true);
    await stopping;

    await expect(done).resolves.toMatchObject({ stopReason: 'cancelled' });
    await vi.waitFor(() =>
      expect(requestCancel.mock.calls).toEqual([[shellId, 'session_dispose']]),
    );
    releaseClose();
  });

  it('does not mark moved shells as session close for a transient close gate', async () => {
    const { running, requestCancel } = useShell();
    let finishHook!: (output: {
      decision: 'allow' | 'block';
      continue?: false;
    }) => void;
    usePostToolHook(
      new Promise((resolve) => {
        finishHook = resolve;
      }),
    );
    setupStream();
    const done = startPrompt();
    await running;
    session.sendMidTurnInputNow();
    const releaseGate = session.beginCloseIfAvailable('gate');
    expect(releaseGate).not.toBeNull();
    finishHook({ decision: 'block', continue: false });
    await done;

    expect(requestCancel.mock.calls).toEqual([[shellId]]);
    releaseGate?.();
  });
});
