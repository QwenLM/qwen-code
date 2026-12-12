/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockChatRecordingService,
  mockConfig,
  mockFileHistoryService,
  mockToolRegistry,
  session,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { Content, FunctionCall } from '@google/genai';
import { handleSlashCommand } from '../../nonInteractiveCliCommands.js';

describe('Session', () => {
  setupSessionTests();

  describe('tool retry counts', () => {
    function useWriteTool() {
      const execute = vi.fn();
      mockToolRegistry.getTool.mockReturnValue({
        name: 'write_file',
        kind: core.Kind.Edit,
        build: vi.fn((params: Record<string, unknown> = {}) => ({
          params,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('write_file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        })),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      return execute;
    }

    /**
     * Runs one prompt whose response the output limit cut off mid-call, and
     * returns the refused call's result as sent back to the model.
     */
    async function promptCutOff(id: string): Promise<string> {
      const call: FunctionCall = {
        id,
        name: 'write_file',
        args: { file_path: '/tmp/notes.txt', content: 'p' },
      };
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [call],
                candidates: [{ finishReason: FinishReason.MAX_TOKENS }],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream());
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'write it' }],
      });
      const sent = JSON.stringify(
        vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
      );
      expect(sent).toContain('truncated due to max_tokens limit');
      return sent;
    }

    async function clearConversation() {
      vi.mocked(handleSlashCommand).mockImplementationOnce(
        async (_query, _abort, _config, _settings, hooks) => {
          vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
          mockChat.setHistory([]);
          hooks?.startNewSession?.('new-session-id');
          return { type: 'message', messageType: 'info', content: 'Cleared.' };
        },
      );
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: '/clear' }],
      });
    }

    async function rewindConversation() {
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'write it' }] },
      ];
      markApiHistoryPrompt(history[0]!, 'p1');
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue([
        { promptId: 'p1', timestamp: new Date(), trackedFileBackups: {} },
      ]);
      expect(session.rewindToTurn(0, { rewindFiles: false })).toMatchObject({
        apiTruncateIndex: 0,
      });
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([]);
    }

    async function deleteConversationMessages() {
      mockChatRecordingService.deleteMessageGroups.mockResolvedValueOnce({
        deletedGroupIds: ['group-1'],
        deletedPromptIds: ['daemon-1'],
        removedApiPromptIds: ['p1'],
      });
      await session.deleteMessageGroups({
        snapshot: 'snapshot-1',
        groupIds: ['group-1'],
      });
    }

    it.each([
      ['clearing', clearConversation],
      ['rewinding', rewindConversation],
      ['deleting messages from', deleteConversationMessages],
      ['restoring history for', () => session.restoreHistory([])],
    ])(
      'restarts the count after %s the conversation',
      async (_change, changeConversation) => {
        const execute = useWriteTool();
        for (const id of ['before-1', 'before-2']) {
          expect(await promptCutOff(id)).not.toContain('RETRY LOOP DETECTED');
        }
        await changeConversation();
        const warned: boolean[] = [];
        for (const id of ['after-1', 'after-2', 'after-3']) {
          warned.push((await promptCutOff(id)).includes('RETRY LOOP DETECTED'));
        }
        expect(warned).toEqual([false, false, true]);
        expect(execute).not.toHaveBeenCalled();
      },
    );
  });
});
