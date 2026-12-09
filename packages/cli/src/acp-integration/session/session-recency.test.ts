/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi } from 'vitest';
import {
  setupSessionTests,
  createEmptyStream,
  mockChat,
  mockConfig,
  mockChatRecordingService,
  session,
  boundGoalHost,
  mockGoalRuntime,
} from './__tests__/session-test-fixture.js';

describe('ACP logical turn recency', () => {
  setupSessionTests();

  it('records a new legacy ACP turn before sending it to the model', async () => {
    mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
      expect(mockChatRecordingService.recordTurnStarted).toHaveBeenCalledOnce();
      return createEmptyStream();
    });
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hello' }],
    });
    const firstPromptId = vi.mocked(mockChat.sendMessageStream).mock
      .calls[0]?.[2];
    expect(firstPromptId).toEqual(expect.any(String));
    expect(
      mockChatRecordingService.recordTurnStarted,
    ).toHaveBeenCalledExactlyOnceWith(firstPromptId);
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'another turn' }],
    });
    const secondPromptId = vi.mocked(mockChat.sendMessageStream).mock
      .calls[0]?.[2];
    expect(secondPromptId).toEqual(expect.any(String));
    expect(secondPromptId).not.toBe(firstPromptId);
    expect(mockChatRecordingService.recordTurnStarted).toHaveBeenNthCalledWith(
      2,
      secondPromptId,
    );
  });

  it('records the admitted Goal permit identity', async () => {
    const permit = {
      goalId: 'goal-recency',
      revision: 1,
      turnId: 'turn-recency',
    };
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    mockGoalRuntime.permitForTurn.mockReturnValue(permit);
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'continue the goal',
    });
    await vi.waitFor(() =>
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit),
    );
    expect(
      mockChatRecordingService.recordTurnStarted,
    ).toHaveBeenCalledExactlyOnceWith('goal-runtime:turn-recency');
    expect(vi.mocked(mockChat.sendMessageStream).mock.calls[0]?.[3]).toEqual(
      permit,
    );
  });

  it('does not count retry as a new logical turn', async () => {
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hello' }],
      _meta: { 'qwen.daemon.retry': true },
    });
    expect(mockChatRecordingService.recordTurnStarted).not.toHaveBeenCalled();
  });

  it('does not move recency when admission is blocked by a hook', async () => {
    mockConfig.getMessageBus = vi.fn().mockReturnValue({
      request: vi.fn().mockResolvedValue({
        success: true,
        output: { decision: 'block', reason: 'fixture' },
      }),
    });
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
    mockChat.sendMessageStream = vi.fn();
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'blocked' }],
    });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(mockChatRecordingService.recordTurnStarted).not.toHaveBeenCalled();
  });
});
