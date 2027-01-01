/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/config.js';
import { StreamEventType } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { ExitPlanModeTool } from '@qwen-code/qwen-code-core/tools/exitPlanMode.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  createStreamWithChunks,
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockConfig,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

const call = {
  id: 'call-dac-plan',
  name: ToolNames.EXIT_PLAN_MODE,
  args: { plan: 'DAC plan' },
};

describe('approved plan dispatch', () => {
  setupSessionTests();

  beforeEach(() => {
    mockConfig.getApprovalMode = () => ApprovalMode.PLAN;
    mockConfig.getApprovalModeRevision = () => 1;
    mockConfig.getPlanExecutionMode = () => ApprovalMode.YOLO;
    mockConfig.getPrePlanMode = () => ApprovalMode.DEFAULT;
    mockConfig.getTeamManager = vi.fn();
    mockConfig.setApprovalMode = vi.fn();
    mockConfig.savePlan = vi.fn();
    mockToolRegistry.getTool.mockReturnValue(new ExitPlanModeTool(mockConfig));
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValue(
        createStreamWithChunks([
          { type: StreamEventType.CHUNK, value: { functionCalls: [call] } },
        ]),
      );
  });

  describe.each(['shared loop', 'Session executor'] as const)(
    '%s plan dispatch',
    (executor) => {
      it.each(['completed', 'stopped', 'stopped without a receipt'] as const)(
        'records and publishes the handoff detail when %s',
        async (outcome) => {
          const stopped = outcome !== 'completed';
          const uncertain = outcome === 'stopped without a receipt';
          const controller = new AbortController();
          const spawn = vi.fn(async () => {
            if (stopped) {
              if (executor === 'shared loop')
                await session.cancelPendingPrompt();
              else controller.abort();
            }
            if (uncertain) throw new Error('dispatch receipt unavailable');
            return { sessionId: 'child-id' };
          });
          mockConfig.getSubSessionSpawner = () => spawn;
          vi.mocked(mockClient.requestPermission).mockImplementationOnce(
            async () => ({
              outcome: {
                outcome: 'selected',
                optionId: 'execute_in_sub_session',
              },
              expectedPlanExecutionMode: ApprovalMode.YOLO,
              _meta: { planApprovalId: 'vote' },
            }),
          );

          if (executor === 'shared loop') {
            const result = await session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'approve the plan' }],
            });
            expect(result.stopReason).toBe(stopped ? 'cancelled' : 'end_turn');
          } else {
            await session['runToolCalls'](controller.signal, 'plan-turn', [
              call,
            ]);
          }

          expect(spawn).toHaveBeenCalledExactlyOnceWith({
            prompt: 'DAC plan',
            completion: 'sent',
            planApprovalId: 'vote',
          });
          expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
          const detail = expect.stringContaining(
            uncertain
              ? 'dispatch receipt unavailable'
              : 'qwen-session://child-id',
          );
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            [
              expect.objectContaining({
                functionResponse: expect.objectContaining({
                  id: 'call-dac-plan',
                  response: stopped ? { error: detail } : { output: detail },
                }),
              }),
            ],
            expect.objectContaining({
              status: stopped ? 'cancelled' : 'success',
            }),
            ...(stopped ? [] : [{ subtype: 'tool_loop_end' }]),
          );
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                toolCallId: 'call-dac-plan',
                status: stopped ? 'failed' : 'completed',
                content: expect.arrayContaining([
                  {
                    type: 'content',
                    content: { type: 'text', text: detail },
                  },
                ]),
              }),
            }),
          );
        },
      );
    },
  );
});
