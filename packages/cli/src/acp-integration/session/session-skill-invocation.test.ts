/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  mockChat,
  mockClient,
  session,
  mockChatRecordingService,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { handleSlashCommand } from '../../nonInteractiveCliCommands.js';

describe('ACP skill invocation', () => {
  setupSessionTests();

  it.each(['/probe sample', '/advisor private'])(
    'preserves recording policy on dispatch failure: %s',
    async (text) => {
      vi.mocked(handleSlashCommand).mockRejectedValueOnce(
        new Error('expansion failed'),
      );
      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text }],
        }),
      ).rejects.toThrow('expansion failed');
      if (text === '/advisor private') {
        expect(
          mockChatRecordingService.recordUserMessage,
        ).not.toHaveBeenCalled();
      } else {
        expect(
          mockChatRecordingService.recordUserMessage,
        ).toHaveBeenCalledExactlyOnceWith(
          text,
          undefined,
          undefined,
          expect.any(String),
          undefined,
        );
      }
    },
  );

  it('returns a resolved skill on the original prompt without an echo', async () => {
    const skillActivation = { trigger: 'manual', source: 'extension' } as const;
    vi.mocked(handleSlashCommand).mockResolvedValueOnce({
      type: 'submit_prompt',
      content: [{ text: 'expanded' }],
      skillActivation,
    });
    mockChat.sendMessageStream = vi.fn().mockReturnValue(createEmptyStream());
    const sessionId = 'test-session-id';
    const promptId = 'daemon-skill';
    const text = '/alias sample';
    const result = await session.prompt(
      { sessionId, prompt: [{ type: 'text', text }] },
      { version: 1, sessionId, promptId },
    );
    expect(result._meta).toMatchObject({ skillActivation, promptId });
    expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'session_info_update',
          _meta: expect.objectContaining({ skillActivation, promptId }),
        }),
      }),
    );
    expect(
      mockChatRecordingService.recordUserMessage,
    ).toHaveBeenCalledExactlyOnceWith(
      text,
      undefined,
      { displayText: text, hookContext: '', skillActivation },
      expect.any(String),
      promptId,
    );
    expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'user_message_chunk',
        }),
      }),
    );
  });
});
