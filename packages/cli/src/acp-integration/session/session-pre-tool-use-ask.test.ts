/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';
import {
  createEmptyStream,
  createStreamWithChunks,
  hookBus,
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockConfig,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session', () => {
  setupSessionTests();

  describe('PreToolUse ask', () => {
    /** A read tool that runs without asking, and the inputs it ran with. */
    function readTool() {
      const executed: unknown[] = [];
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn((params: Record<string, unknown>) => ({
          params,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'info',
            title: 'Read',
            prompt: `read ${params['path']}`,
            onConfirm: vi.fn(),
          }),
          getDescription: vi.fn().mockReturnValue(`read ${params['path']}`),
          toolLocations: vi.fn().mockReturnValue([{ path: params['path'] }]),
          execute: vi.fn(async () => {
            executed.push(params);
            return { llmContent: 'file text', returnDisplay: 'file text' };
          }),
        })),
      });
      return executed;
    }

    async function promptWithAsk(
      hookOutput: Record<string, unknown>,
      optionId: string,
    ) {
      hookBus({
        PreToolUse: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: 'Check the path first',
            additionalContext: 'ASK_CONTEXT',
            ...hookOutput,
          },
        },
      });
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockClient.requestPermission = vi.fn().mockResolvedValue({
        outcome: { outcome: 'selected', optionId },
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-ask',
                    name: 'read_file',
                    args: { path: '/tmp/a.txt' },
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValue(createEmptyStream());
      return session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'read the file' }],
      });
    }

    const permissionRequest = () =>
      vi.mocked(mockClient.requestPermission).mock.calls[0][0];

    it('asks the client, and runs the call with the hook context once approved', async () => {
      const executed = readTool();

      const result = await promptWithAsk({}, 'proceed_once');

      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(permissionRequest().toolCall.rawInput).toEqual({
        path: '/tmp/a.txt',
      });
      expect(permissionRequest().options.map((o) => o.optionId)).toEqual([
        'proceed_once',
        'cancel',
      ]);
      expect(JSON.stringify(permissionRequest())).toContain(
        'Check the path first',
      );
      expect(executed).toEqual([{ path: '/tmp/a.txt' }]);
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      const message = vi.mocked(mockChat.sendMessageStream).mock.calls[1][1]
        .message as Part[];
      expect(
        JSON.stringify(
          message.find((part) => part.functionResponse?.id === 'call-ask'),
        ),
      ).toContain('ASK_CONTEXT');
      expect(result.stopReason).toBe('end_turn');
    });

    it('shows the client the replacement it comes with', async () => {
      const executed = readTool();

      await promptWithAsk(
        { updatedInput: { path: '/tmp/b.txt' } },
        'proceed_once',
      );

      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(permissionRequest().toolCall.rawInput).toEqual({
        path: '/tmp/b.txt',
      });
      expect(executed).toEqual([{ path: '/tmp/b.txt' }]);
    });

    it('runs nothing and ends the turn when the client rejects it', async () => {
      const executed = readTool();

      const result = await promptWithAsk({}, 'cancel');

      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(executed).toEqual([]);
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
      expect(
        JSON.stringify(mockChatRecordingService.recordToolResult.mock.calls),
      ).not.toContain('ASK_CONTEXT');
      expect(result.stopReason).toBe('end_turn');
    });
  });
});
