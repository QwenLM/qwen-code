/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockChatRecordingService,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';
import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    it('returns cancelled and skips replay recording when streamed compression is aborted', async () => {
      const finishedSpy = vi
        .spyOn(core, 'logConversationFinishedEvent')
        .mockImplementation(() => {});
      let markWaiting!: () => void;
      const waiting = new Promise<void>((resolve) => {
        markWaiting = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(
        nonInteractiveCliCommands.handleSlashCommand,
      ).mockImplementationOnce(async () => ({
        type: 'stream_messages',
        messages: (async function* () {
          yield {
            messageType: 'info' as const,
            content: 'Compressing context...',
            contextCompression: { phase: 'progress' as const },
          };
          markWaiting();
          await gate;
        })(),
      }));
      mockChatRecordingService.recordSlashCommand.mockClear();

      const prompt = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: '/compress' }],
      });
      await waiting;
      await session.cancelPendingPrompt();
      release();

      await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });
      expect(finishedSpy).toHaveBeenCalledTimes(1);
      expect(
        mockChatRecordingService.recordSlashCommand,
      ).not.toHaveBeenCalled();
    });
  });
});
