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
    expect(mockChatRecordingService.recordTurnStarted).toHaveBeenCalledOnce();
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
