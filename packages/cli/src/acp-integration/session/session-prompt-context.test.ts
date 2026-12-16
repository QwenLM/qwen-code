/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  debugLoggerWarnSpy,
  createEmptyStream,
  createStreamWithChunks,
  createFailingStream,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  mockChatRecordingService,
  mockFileHistoryService,
  mockLlmClient,
  mockMemoryManager,
  mockBackgroundTaskRegistry,
  mockMonitorRegistry,
  mockBackgroundShellRegistry,
  mockToolRegistry,
  mockWorkflowRunRegistry,
  firstSentMessage,
  textParts,
  channelWorkflowOrigin,
  setTestSession,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, afterEach } from 'vitest';

import * as fsSync from 'node:fs';

import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from './Session.js';
import * as sessionReferences from '../../runtime/session-references.js';

import { TEXT_ATTACHMENT_METADATA } from '@qwen-code/qwen-code-core/services/text-attachment-context.js';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import type { PromptRequest } from '@agentclientprotocol/sdk';

import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

import {
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_TASK_RESULT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';

import {
  DAEMON_EXPECTED_APPROVAL_MODE_META_KEY,
  DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY,
  DAEMON_INPUT_ANNOTATIONS_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    it('applies the delegated mode only after the prompt can start its turn', async () => {
      let mode = ApprovalMode.YOLO;
      vi.mocked(mockConfig.getApprovalMode).mockImplementation(() => mode);
      vi.mocked(mockConfig.setApprovalMode).mockImplementation((next) => {
        mode = next;
      });
      let enter!: () => void;
      let admit!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const admitted = new Promise<void>((resolve) => {
        admit = resolve;
      });
      vi.spyOn(session, 'assertCanStartTurn')
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => {
          enter();
          return admitted;
        });
      mockChat.sendMessageStream = vi.fn(async () => {
        expect(mode).toBe(ApprovalMode.DEFAULT);
        return createEmptyStream();
      });
      const prompt = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          [DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY]: ApprovalMode.YOLO,
          [DAEMON_EXPECTED_APPROVAL_MODE_META_KEY]: ApprovalMode.DEFAULT,
        },
      });

      await entered;
      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      admit();
      await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' });
      expect(mockConfig.setApprovalMode).toHaveBeenCalledExactlyOnceWith(
        ApprovalMode.DEFAULT,
      );
    });

    it('rejects a delegated mode mismatch after awaited prompt admission', async () => {
      let mode = ApprovalMode.DEFAULT;
      vi.mocked(mockConfig.getApprovalMode).mockImplementation(() => mode);
      vi.spyOn(session, 'assertCanStartTurn')
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          mode = ApprovalMode.YOLO;
        });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      const prompt = (expectedMode: ApprovalMode) =>
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
          _meta: { [DAEMON_EXPECTED_APPROVAL_MODE_META_KEY]: expectedMode },
        });

      await expect(prompt(ApprovalMode.DEFAULT)).rejects.toThrow(
        'The session approval mode changed during delegation',
      );
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      await expect(prompt(ApprovalMode.YOLO)).resolves.toMatchObject({
        stopReason: 'end_turn',
      });
    });

    it('anchors approval state before recording the first real user message', async () => {
      const order: string[] = [];
      mockChatRecordingService.recordSessionApprovalMode.mockImplementation(
        async () => {
          order.push('approval');
          return true;
        },
      );
      mockChatRecordingService.recordUserMessage.mockImplementation(() => {
        order.push('user');
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(order.slice(0, 2)).toEqual(['approval', 'user']);
    });

    it('does not record a branch checkpoint for a channel prompt', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      mockChatRecordingService.getBranchCheckpointCursor.mockClear();
      mockChatRecordingService.recordBranchCheckpointTransaction.mockClear();

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'channel task' }],
          _meta: { [CHANNEL_PROMPT_META_KEY]: true },
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(
        mockChatRecordingService.getBranchCheckpointCursor,
      ).not.toHaveBeenCalled();
      expect(
        mockChatRecordingService.recordBranchCheckpointTransaction,
      ).not.toHaveBeenCalled();
    });

    it('completes the turn when branch checkpoint recording fails', async () => {
      const checkpointError = new Error('checkpoint storage unavailable');
      const cursor = {
        recordId: 'turn-start',
        activeRecordCount: 3,
        pendingToolCalls: [],
      };
      mockChatRecordingService.getBranchCheckpointCursor = vi
        .fn()
        .mockReturnValue(cursor);
      mockChatRecordingService.recordBranchCheckpointTransaction = vi
        .fn()
        .mockRejectedValue(checkpointError);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      debugLoggerWarnSpy.mockClear();

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'complete without a checkpoint' }],
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(
        mockChatRecordingService.recordBranchCheckpointTransaction,
      ).toHaveBeenCalledWith({
        cursor,
        stopReason: 'end_turn',
      });
      expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
        'Failed to record branch checkpoint; completing the turn without a branch point',
        checkpointError,
      );
    });

    it('attaches branch point metadata when checkpoint recording succeeds', async () => {
      const branchPoint = {
        assistantRecordUuid: 'a1b2c3d4-e5f6-1a2b-8c3d-4e5f6a7b8c9d',
        checkpointUuid: 'f9e8d7c6-b5a4-1f2e-9a3b-4c5d6e7f8a9b',
      };
      mockChatRecordingService.getBranchCheckpointCursor = vi
        .fn()
        .mockReturnValue({
          recordId: 'turn-start',
          activeRecordCount: 3,
          pendingToolCalls: [],
        });
      mockChatRecordingService.recordBranchCheckpointTransaction = vi
        .fn()
        .mockResolvedValue(branchPoint);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(result.stopReason).toBe('end_turn');
      expect(result._meta?.['qwen.branchPoint']).toEqual(branchPoint);
    });

    it('installs a trusted daemon context only for the root prompt', async () => {
      const trustedContext: core.InvocationContextV1 = {
        version: 1,
        sessionId: 'test-session-id',
        promptId: 'daemon-prompt-id',
        originatorClientId: 'client-1',
      };
      let observed: core.InvocationContextV1 | undefined;
      mockChat.sendMessageStream = vi.fn().mockImplementation(() => {
        observed = core.getInvocationContext();
        return Promise.resolve(createEmptyStream());
      });

      await session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'trusted prompt' }],
        },
        trustedContext,
      );

      expect(observed).toEqual(trustedContext);
      expect(core.getInvocationContext()).toBeUndefined();
    });

    describe('turn result recording', () => {
      const trustedContext: core.InvocationContextV1 = {
        version: 1,
        sessionId: 'test-session-id',
        promptId: 'daemon-prompt-id',
        originatorClientId: 'client-1',
      };

      it.each([false, true])(
        'records the trusted identity before streaming (display=%s)',
        async (withDisplayText) => {
          let currentPromptId = '';
          mockChat.sendMessageStream = vi.fn().mockImplementation(() => {
            expect(
              mockChatRecordingService.recordUserMessage,
            ).toHaveBeenLastCalledWith(
              'same prompt',
              undefined,
              withDisplayText
                ? { displayText: 'visible prompt', hookContext: '' }
                : undefined,
              expect.stringContaining('test-session-id########'),
              currentPromptId,
            );
            return Promise.resolve(createEmptyStream());
          });
          for (const promptId of ['daemon-first', 'daemon-second']) {
            currentPromptId = promptId;
            await session.prompt(
              {
                sessionId: 'test-session-id',
                prompt: [{ type: 'text', text: 'same prompt' }],
                _meta: {
                  promptId: 'client-supplied-id',
                  ...(withDisplayText
                    ? { 'qwen.daemon.promptDisplayText': 'visible prompt' }
                    : {}),
                },
              },
              { ...trustedContext, promptId },
            );
          }
          expect(
            mockChatRecordingService.recordUserMessage.mock.calls.map(
              (args) => args[4],
            ),
          ).toEqual(['daemon-first', 'daemon-second']);
        },
      );

      it('does not persist a client-supplied identity without a trusted context', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'untrusted identity' }],
          _meta: { promptId: 'client-supplied-id' },
        });
        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          'untrusted identity',
          undefined,
          undefined,
          expect.stringContaining('test-session-id########'),
          undefined,
        );
      });

      it('records a completed turn_result for a daemon-admitted prompt', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'trusted prompt' }],
          },
          trustedContext,
        );

        expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledTimes(
          1,
        );
        const payload =
          mockChatRecordingService.recordTurnResult.mock.calls[0][0];
        expect(payload).toMatchObject({
          promptId: 'daemon-prompt-id',
          state: 'completed',
          stopReason: 'end_turn',
          promptText: 'trusted prompt',
          originatorClientId: 'client-1',
        });
        expect(payload.startedAt).toBeLessThanOrEqual(payload.endedAt);
      });

      it('keeps the settle append on the turn-start recorder across a mid-turn rotation', async () => {
        const rotatedRecordingService: typeof mockChatRecordingService = {
          ...mockChatRecordingService,
          recordTurnResult: vi.fn(),
        };
        let rotated = false;
        vi.mocked(mockConfig.getChatRecordingService).mockImplementation(
          () =>
            (rotated
              ? rotatedRecordingService
              : mockChatRecordingService) as unknown as core.ChatRecordingService,
        );
        mockChat.sendMessageStream = vi.fn().mockImplementation(() => {
          // Simulates a session rotation landing between admission and
          // settle (e.g. `/clear` dispatched as daemon prompt text).
          rotated = true;
          return Promise.resolve(createEmptyStream());
        });

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'trusted prompt' }],
          },
          trustedContext,
        );

        expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledTimes(
          1,
        );
        expect(rotatedRecordingService.recordTurnResult).not.toHaveBeenCalled();
      });

      it('records daemon display text instead of internal prompt context', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [
              {
                type: 'text',
                text: 'internal channel instructions\n\nhello',
              },
            ],
            _meta: { 'qwen.daemon.promptDisplayText': 'hello' },
          },
          trustedContext,
        );

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            promptText: 'hello',
          }),
        );
      });

      it('records the image placeholder used by the live turn status', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [
              {
                type: 'text',
                text: 'hidden channel instructions',
              },
              {
                type: 'image',
                mimeType: 'image/png',
                data: 'aGVsbG8=',
              },
            ],
            _meta: { 'qwen.daemon.promptDisplayText': '[image]' },
          },
          trustedContext,
        );

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            promptText: '[image]',
          }),
        );
      });

      it('falls back to the prompt extractor when no display text meta is present', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [
              { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
            ],
          },
          trustedContext,
        );

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            promptText: '[image]',
          }),
        );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: '' }],
          },
          trustedContext,
        );

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.at(-1)?.[0],
        ).toEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            promptText: '',
          }),
        );
      });

      it('treats an empty display text meta as absent for the turn record', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [
              { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
            ],
            _meta: { 'qwen.daemon.promptDisplayText': '' },
          },
          trustedContext,
        );

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            promptText: '[image]',
          }),
        );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'projected prompt body' }],
            _meta: { 'qwen.daemon.promptDisplayText': '' },
          },
          trustedContext,
        );

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.at(-1)?.[0],
        ).toEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            promptText: 'projected prompt body',
          }),
        );
      });

      it('accumulates streamed agent text into resultText', async () => {
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: 'Hello, ' }] } }],
              },
            },
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: 'world!' }] } }],
              },
            },
          ]),
        );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'greet' }],
          },
          trustedContext,
        );

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            state: 'completed',
            resultText: 'Hello, world!',
          }),
        );
      });

      it('records only the final answer after a tool-call boundary', async () => {
        mockToolRegistry.getTool.mockReturnValue({
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: vi.fn().mockResolvedValue({
              llmContent: 'file contents',
              returnDisplay: 'file contents',
            }),
          }),
        });
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    { content: { parts: [{ text: 'I will check first. ' }] } },
                  ],
                  functionCalls: [
                    {
                      id: 'call-1',
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    {
                      content: { parts: [{ text: 'The final answer is 42.' }] },
                    },
                  ],
                },
              },
            ]),
          );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          },
          trustedContext,
        );

        expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledTimes(
          1,
        );
        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({ resultText: 'The final answer is 42.' }),
        );
      });

      it('excludes subagent updates and leaves resultText absent without a parent answer', async () => {
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          (async function* () {
            await session.sendUpdate({
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'x'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS + 1),
              },
              _meta: { parentToolCallId: 'subagent-call' },
            });
            yield* createEmptyStream();
          })(),
        );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'delegate this' }],
          },
          trustedContext,
        );

        const payload =
          mockChatRecordingService.recordTurnResult.mock.calls[0][0];
        expect(payload.resultText).toBeUndefined();
        expect(payload.resultTruncated).toBeUndefined();
      });

      it.each([
        {
          name: 'BMP overflow',
          text: 'a'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS + 100),
          expected: 'a'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS),
          truncated: true,
        },
        {
          name: 'surrogate pair crossing the cap',
          text: 'a'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS - 1) + '🙂y',
          expected: 'a'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS - 1),
          truncated: true,
        },
        {
          name: 'surrogate pair ending at the cap',
          text: 'a'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS - 2) + '🙂',
          expected: 'a'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS - 2) + '🙂',
          truncated: false,
        },
        {
          name: 'complete surrogate pair before overflow',
          text: 'a'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS - 2) + '🙂y',
          expected: 'a'.repeat(core.TURN_RESULT_TEXT_MAX_CHARS - 2) + '🙂',
          truncated: true,
        },
      ])(
        'caps recorded turn text at TURN_RESULT_TEXT_MAX_CHARS ($name)',
        async ({ text, expected, truncated }) => {
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [{ content: { parts: [{ text }] } }],
                },
              },
            ]),
          );

          await session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text }],
            },
            trustedContext,
          );

          const payload =
            mockChatRecordingService.recordTurnResult.mock.calls[0][0];
          expect(payload.promptText).toBe(expected);
          expect(payload.promptTextTruncated).toBe(
            truncated ? true : undefined,
          );
          expect(payload.resultText).toBe(expected);
          expect(payload.resultTruncated).toBe(truncated ? true : undefined);
          expect(payload.resultCode).toBe(
            truncated ? 'RESULT_TEXT_TRUNCATED' : undefined,
          );
        },
      );

      it('keeps the same surface contract when many chunks exceed the cap', async () => {
        const chunk = 'a'.repeat(
          Math.ceil(core.TURN_RESULT_TEXT_MAX_CHARS / 2),
        );
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: chunk }] } }],
              },
            },
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: chunk }] } }],
              },
            },
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: chunk }] } }],
              },
            },
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: chunk }] } }],
              },
            },
          ]),
        );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'long' }],
          },
          trustedContext,
        );

        const payload =
          mockChatRecordingService.recordTurnResult.mock.calls[0][0];
        expect(payload.resultText).toHaveLength(
          core.TURN_RESULT_TEXT_MAX_CHARS,
        );
        expect(payload.resultTruncated).toBe(true);
        expect(payload.resultCode).toBe('RESULT_TEXT_TRUNCATED');
      });

      it('records a cancelled turn when admission aborts before dispatch', async () => {
        let now = 1_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        let releaseAdmission!: () => void;
        const admission = new Promise<void>((resolve) => {
          releaseAdmission = resolve;
        });
        mockConfig.assertCanStartTurn = vi.fn().mockReturnValue(admission);
        const cancellation = new AbortController();

        const prompt = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'cancelled prompt' }],
          },
          trustedContext,
          cancellation.signal,
        );
        await vi.waitFor(() =>
          expect(mockConfig.assertCanStartTurn).toHaveBeenCalledOnce(),
        );
        now = 4_500;
        session.cancelPromptAdmission(cancellation, 'qwen:user-cancel');
        now = 9_500;
        releaseAdmission();

        await expect(prompt).resolves.toMatchObject({
          stopReason: 'cancelled',
          _meta: {
            'qwen.promptCancelled': {
              cancelledAt: 4_500,
              elapsedMs: 0,
            },
          },
        });
        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            state: 'cancelled',
            stopReason: 'cancelled',
            cancelledAt: 4_500,
            cancelReason: 'user',
            endedAt: 9_500,
          }),
        );
      });

      it('records admission errors without a startedAt timestamp', async () => {
        mockConfig.assertCanStartTurn = vi
          .fn()
          .mockRejectedValueOnce(new Error('writer unavailable'));

        await expect(
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'cannot start' }],
            },
            trustedContext,
          ),
        ).rejects.toThrow('writer unavailable');

        const payload =
          mockChatRecordingService.recordTurnResult.mock.calls[0][0];
        expect(payload).toMatchObject({
          promptId: 'daemon-prompt-id',
          state: 'error',
          error: { message: 'writer unavailable' },
        });
        expect(payload.startedAt).toBeUndefined();
      });

      it('records an error turn when the model stream fails', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createFailingStream('model exploded'));

        await expect(
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'boom' }],
            },
            trustedContext,
          ),
        ).rejects.toThrow('model exploded');

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            state: 'error',
            error: { message: 'model exploded' },
          }),
        );
        const errorPayload =
          mockChatRecordingService.recordTurnResult.mock.calls[0][0];
        expect(typeof errorPayload.startedAt).toBe('number');
        expect(errorPayload.startedAt!).toBeLessThanOrEqual(
          errorPayload.endedAt!,
        );
      });

      it('records an error turn for an abort-shaped stream failure without a user cancel', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createFailingStream('Request was aborted.'));

        await expect(
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'abort shaped' }],
            },
            trustedContext,
          ),
        ).rejects.toThrow('Request was aborted.');

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            state: 'error',
          }),
        );
      });

      it('records cancellation time before stream wind-down completes', async () => {
        let now = 1_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createFailingStream('Request was aborted.', () => {
            now = 4_500;
            void session.cancelPendingPrompt();
            now = 9_500;
          }),
        );

        await expect(
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'cancel me' }],
            },
            trustedContext,
          ),
        ).resolves.toMatchObject({
          stopReason: 'cancelled',
          _meta: {
            'qwen.promptCancelled': { cancelledAt: 4_500, elapsedMs: 3_500 },
          },
        });

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            state: 'cancelled',
            startedAt: 1_000,
            cancelledAt: 4_500,
            endedAt: 9_500,
          }),
        );
      });

      it.each(['qwen:user-cancel', 'qwen:prompt-interrupted'])(
        'flushes the durable cancellation record before returning (%s)',
        async (reason) => {
          let releaseFlush!: () => void;
          const flushed = new Promise<void>((resolve) => {
            releaseFlush = resolve;
          });
          mockChatRecordingService.flush.mockReturnValue(flushed);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createFailingStream('Request was aborted.', () => {
              void session.cancelPendingPrompt(reason);
            }),
          );
          let settled = false;
          const prompt = session
            .prompt(
              {
                sessionId: 'test-session-id',
                prompt: [{ type: 'text', text: 'cancel me' }],
              },
              trustedContext,
            )
            .then((response) => {
              settled = true;
              return response;
            });
          await vi.waitFor(() =>
            expect(mockChatRecordingService.flush).toHaveBeenCalled(),
          );
          expect(
            mockChatRecordingService.recordTurnResult.mock.calls.map(
              ([payload]) => payload,
            ),
          ).toContainEqual(expect.objectContaining({ state: 'cancelled' }));
          expect(settled).toBe(false);
          releaseFlush();
          const result = await prompt;
          expect(result.stopReason).toBe('cancelled');
          const payload =
            mockChatRecordingService.recordTurnResult.mock.calls[0][0];
          if (reason === 'qwen:user-cancel') {
            expect(payload).toMatchObject({
              cancelledAt: expect.any(Number),
              cancelReason: 'user',
            });
            expect(result._meta?.['qwen.promptCancelled']).toMatchObject({
              reason: 'user',
              cancelledAt: expect.any(Number),
            });
          } else {
            expect(payload).not.toHaveProperty('cancelledAt');
            expect(payload).not.toHaveProperty('cancelReason');
            expect(result._meta?.['qwen.promptCancelled']).toBeUndefined();
          }
        },
      );

      it('records a cancelled turn when user cancel races a plain stream error', async () => {
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createFailingStream('model exploded', () => {
            void session.cancelPendingPrompt();
          }),
        );

        await expect(
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'cancel me' }],
            },
            trustedContext,
          ),
        ).resolves.toMatchObject({
          stopReason: 'cancelled',
          _meta: {
            'qwen.promptCancelled': { cancelledAt: expect.any(Number) },
          },
        });

        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            promptId: 'daemon-prompt-id',
            state: 'cancelled',
            stopReason: 'cancelled',
          }),
        );
      });

      it('does not record a turn_result without an invocation context', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'standalone prompt' }],
        });

        expect(
          mockChatRecordingService.recordTurnResult,
        ).not.toHaveBeenCalled();
      });

      it('keeps overlapping turn records attributed to their own promptIds', async () => {
        // The shared loop records no result for a superseded turn whose
        // stream still completes.
        pinLegacyLoop();
        // DAEMON-003 overlap: the bridge releases the FIFO on deadline
        // while the agent is still executing, so the successor prompt is
        // admitted before the predecessor settles. Each turn must still
        // settle its own record under its own promptId.
        mockConfig.assertCanStartTurn = vi.fn().mockResolvedValue(undefined);
        let releaseFirst!: () => void;
        const firstBlocked = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        const firstStream = (async function* () {
          yield {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'first answer' }] } }],
            },
          };
          await firstBlocked;
        })();
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(firstStream)
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    { content: { parts: [{ text: 'second answer' }] } },
                  ],
                },
              },
            ]),
          );

        const first = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first prompt' }],
          },
          trustedContext,
        );
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1),
        );
        const admissionsBeforeSecond = vi.mocked(mockConfig.assertCanStartTurn)
          .mock.calls.length;

        const secondContext: core.InvocationContextV1 = {
          version: 1,
          sessionId: 'test-session-id',
          promptId: 'second-prompt-id',
          originatorClientId: 'client-1',
        };
        const second = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second prompt' }],
          },
          secondContext,
        );
        // The successor's prompt()-level admission is the first
        // assertCanStartTurn call after turn A's. Flush microtasks so the
        // successor's recording begin has run.
        await vi.waitFor(() =>
          expect(mockConfig.assertCanStartTurn).toHaveBeenCalledTimes(
            admissionsBeforeSecond + 1,
          ),
        );
        await Promise.resolve();
        await Promise.resolve();

        releaseFirst();
        await first;
        await second;

        expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledTimes(
          2,
        );
        const payloads =
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            (call) => call[0],
          );
        const firstPayload = payloads.find(
          (payload) => payload.promptId === 'daemon-prompt-id',
        );
        const secondPayload = payloads.find(
          (payload) => payload.promptId === 'second-prompt-id',
        );
        expect(firstPayload).toMatchObject({
          promptId: 'daemon-prompt-id',
          state: 'cancelled',
          promptText: 'first prompt',
          resultText: 'first answer',
        });
        expect(secondPayload).toMatchObject({
          promptId: 'second-prompt-id',
          state: 'completed',
          promptText: 'second prompt',
          resultText: 'second answer',
        });
      });

      it('records a superseded turn as cancelled while resolving a session reference', async () => {
        const resolveReference = vi
          .spyOn(sessionReferences, 'resolveSessionReferences')
          .mockImplementationOnce(() => new Promise(() => {}));
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        const text = 'Compare @session:Prior';
        const first = Promise.allSettled([
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text }],
            },
            trustedContext,
          ),
        ]);
        await vi.waitFor(() =>
          expect(resolveReference).toHaveBeenCalledTimes(1),
        );

        await expect(
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'second prompt' }],
            },
            { ...trustedContext, promptId: 'second-prompt-id' },
          ),
        ).resolves.toMatchObject({ stopReason: 'end_turn' });

        expect(await first).toEqual([
          { status: 'fulfilled', value: { stopReason: 'cancelled' } },
        ]);
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledWith(
          expect.objectContaining({
            promptId: trustedContext.promptId,
            promptText: text,
            state: 'cancelled',
            stopReason: 'cancelled',
          }),
          expect.any(String),
        );
      });

      it('records a superseded turn as cancelled when its stream throws the abort', async () => {
        mockConfig.assertCanStartTurn = vi.fn().mockResolvedValue(undefined);
        let rejectFirst!: (error: unknown) => void;
        const firstFailure = new Promise<never>((_resolve, reject) => {
          rejectFirst = reject;
        });
        const firstStream = (async function* () {
          yield {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'partial' }] } }],
            },
          };
          await firstFailure;
        })();
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(firstStream)
          .mockResolvedValueOnce(createEmptyStream());

        const first = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first prompt' }],
          },
          trustedContext,
        );
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1),
        );
        const admissionsBeforeSecond = vi.mocked(mockConfig.assertCanStartTurn)
          .mock.calls.length;

        const second = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second prompt' }],
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'second-prompt-id',
          },
        );
        await vi.waitFor(() =>
          expect(mockConfig.assertCanStartTurn).toHaveBeenCalledTimes(
            admissionsBeforeSecond + 1,
          ),
        );
        rejectFirst(
          new DOMException('superseded stream aborted', 'AbortError'),
        );

        const [firstResult, secondResult] = await Promise.allSettled([
          first,
          second,
        ]);
        expect(firstResult).toEqual({
          status: 'fulfilled',
          value: { stopReason: 'cancelled' },
        });
        expect(secondResult.status).toBe('fulfilled');

        const firstPayload =
          mockChatRecordingService.recordTurnResult.mock.calls
            .map((call) => call[0])
            .find((payload) => payload.promptId === 'daemon-prompt-id');
        expect(firstPayload).toMatchObject({
          state: 'cancelled',
          stopReason: 'cancelled',
          promptText: 'first prompt',
        });
        expect(firstPayload).not.toHaveProperty('cancelledAt');
        expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledTimes(
          2,
        );
        const secondPayload =
          mockChatRecordingService.recordTurnResult.mock.calls
            .map((call) => call[0])
            .find((payload) => payload.promptId === 'second-prompt-id');
        expect(secondPayload).toMatchObject({
          promptId: 'second-prompt-id',
          state: 'completed',
        });
      });

      it('surfaces a genuine failure after a successor abort instead of cancelling', async () => {
        // The shared loop reports this failure as a cancellation.
        pinLegacyLoop();
        mockConfig.assertCanStartTurn = vi.fn().mockResolvedValue(undefined);
        let rejectFirst!: (error: unknown) => void;
        const firstFailure = new Promise<never>((_resolve, reject) => {
          rejectFirst = reject;
        });
        const firstStream = (async function* () {
          yield {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'partial' }] } }],
            },
          };
          await firstFailure;
        })();
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(firstStream)
          .mockResolvedValueOnce(createEmptyStream());

        const first = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first prompt' }],
          },
          trustedContext,
        );
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1),
        );
        const admissionsBeforeSecond = vi.mocked(mockConfig.assertCanStartTurn)
          .mock.calls.length;

        const second = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second prompt' }],
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'second-prompt-id',
          },
        );
        await vi.waitFor(() =>
          expect(mockConfig.assertCanStartTurn).toHaveBeenCalledTimes(
            admissionsBeforeSecond + 1,
          ),
        );
        const genuineFailure = new Error('model backend failed');
        rejectFirst(genuineFailure);

        const [firstResult, secondResult] = await Promise.allSettled([
          first,
          second,
        ]);
        expect(firstResult).toEqual({
          status: 'rejected',
          reason: genuineFailure,
        });
        expect(secondResult.status).toBe('fulfilled');

        const firstPayload =
          mockChatRecordingService.recordTurnResult.mock.calls
            .map((call) => call[0])
            .find((payload) => payload.promptId === 'daemon-prompt-id');
        expect(firstPayload).toMatchObject({
          promptId: 'daemon-prompt-id',
          state: 'error',
          promptText: 'first prompt',
        });
        const secondPayload =
          mockChatRecordingService.recordTurnResult.mock.calls
            .map((call) => call[0])
            .find((payload) => payload.promptId === 'second-prompt-id');
        expect(secondPayload).toMatchObject({
          promptId: 'second-prompt-id',
          state: 'completed',
        });
      });

      it('records a cancelled turn when cancelled while waiting for the predecessor', async () => {
        // The successor is admitted while the predecessor still streams,
        // then cancelled during the predecessor wait; it must settle its
        // own cancelled record without disturbing the predecessor's.
        mockConfig.assertCanStartTurn = vi.fn().mockResolvedValue(undefined);
        let releaseFirst!: () => void;
        const firstBlocked = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        const firstStream = (async function* () {
          yield {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [] } }],
            },
          };
          await firstBlocked;
        })();
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(firstStream)
          .mockResolvedValueOnce(createEmptyStream());

        const first = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first prompt' }],
          },
          trustedContext,
        );
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1),
        );
        const admissionsBeforeSecond = vi.mocked(mockConfig.assertCanStartTurn)
          .mock.calls.length;

        const secondContext: core.InvocationContextV1 = {
          version: 1,
          sessionId: 'test-session-id',
          promptId: 'second-prompt-id',
        };
        const admissionCancellation = new AbortController();
        const second = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second prompt' }],
          },
          secondContext,
          admissionCancellation.signal,
        );
        await vi.waitFor(() =>
          expect(mockConfig.assertCanStartTurn).toHaveBeenCalledTimes(
            admissionsBeforeSecond + 1,
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
        session.cancelPromptAdmission(
          admissionCancellation,
          'qwen:user-cancel',
        );

        releaseFirst();
        await first;
        await expect(second).resolves.toMatchObject({
          stopReason: 'cancelled',
          _meta: {
            'qwen.promptCancelled': {
              cancelledAt: expect.any(Number),
              elapsedMs: 0,
            },
          },
        });

        expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledTimes(
          2,
        );
        const payloads =
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            (call) => call[0],
          );
        const firstPayload = payloads.find(
          (payload) => payload.promptId === 'daemon-prompt-id',
        );
        const secondPayload = payloads.find(
          (payload) => payload.promptId === 'second-prompt-id',
        );
        expect(firstPayload).toMatchObject({
          promptId: 'daemon-prompt-id',
          promptText: 'first prompt',
        });
        expect(secondPayload).toMatchObject({
          promptId: 'second-prompt-id',
          state: 'cancelled',
          stopReason: 'cancelled',
          promptText: 'second prompt',
        });
      });
    });

    it('rebinds the transport context after Config rotates its session id', async () => {
      vi.mocked(mockConfig.getSessionId).mockReturnValue(
        'rotated-config-session',
      );
      let observed: core.InvocationContextV1 | undefined;
      mockChat.sendMessageStream = vi.fn().mockImplementation(() => {
        observed = core.getInvocationContext();
        return Promise.resolve(createEmptyStream());
      });
      const trustedContext: core.InvocationContextV1 = {
        version: 1,
        sessionId: 'test-session-id',
        promptId: 'daemon-prompt-id',
      };

      await session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'after clear' }],
        },
        trustedContext,
      );

      expect(observed).toMatchObject({
        sessionId: 'rotated-config-session',
        promptId: 'daemon-prompt-id',
      });
    });

    it('rejects a trusted context for a different session', async () => {
      const trustedContext: core.InvocationContextV1 = {
        version: 1,
        sessionId: 'different-session',
        promptId: 'daemon-prompt-id',
      };

      await expect(
        session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'mismatched prompt' }],
          },
          trustedContext,
        ),
      ).rejects.toThrow(
        'Invocation context session does not match the active session',
      );
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordTurnResult).not.toHaveBeenCalled();
    });

    it('does not create invocation context for standalone ACP prompts', async () => {
      let observed: core.InvocationContextV1 | undefined;
      mockChat.sendMessageStream = vi.fn().mockImplementation(() => {
        observed = core.getInvocationContext();
        return Promise.resolve(createEmptyStream());
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'standalone prompt' }],
      });

      expect(observed).toBeUndefined();
    });

    it('uses a trusted model-only prompt while recording the public prompt', async () => {
      const trustedContext: core.InvocationContextV1 = {
        version: 1,
        sessionId: 'test-session-id',
        promptId: 'daemon-prompt-id',
      };
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '原始语音文本' }],
        },
        trustedContext,
        undefined,
        '<realtime_delegation>trusted model input</realtime_delegation>',
      );

      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        '原始语音文本',
        undefined,
        undefined,
        expect.stringContaining('test-session-id########'),
        trustedContext.promptId,
      );
      expect(textParts(firstSentMessage())).toEqual([
        '<realtime_delegation>trusted model input</realtime_delegation>',
      ]);
    });

    it.each([
      ['file', '@README.md'],
      ['mcp', '@mcp:o2'],
      ['extension', '@ext:browser'],
    ])('records %s input annotations for replay', async (kind, text) => {
      const inputAnnotations = [
        {
          type: 'reference',
          start: 0,
          end: text.length,
          text,
          reference: { id: text, kind, value: text.slice(1), serialized: text },
        },
      ];
      const expectedAnnotations = structuredClone(inputAnnotations);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text }],
          _meta: {
            [DAEMON_INPUT_ANNOTATIONS_META_KEY]: inputAnnotations,
            privateRequestId: 'not-for-history',
          },
        },
        { version: 1, sessionId: 'test-session-id', promptId: 'tag-prompt' },
        undefined,
        'model-only prompt',
      );
      inputAnnotations[0].reference.value = 'changed after submission';

      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        text,
        undefined,
        {
          displayText: text,
          hookContext: '',
          inputAnnotations: expectedAnnotations,
        },
        expect.stringContaining('test-session-id########'),
        'tag-prompt',
      );
      expect(textParts(firstSentMessage())).toEqual(['model-only prompt']);
    });

    it.each([null, 'invalid', {}, [], [null], ['x'], [[null]]])(
      'ignores invalid or empty input annotations (%j)',
      async (inputAnnotations) => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
          _meta: { inputAnnotations },
        });
        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          'hello',
          undefined,
          undefined,
          expect.stringContaining('test-session-id########'),
          undefined,
        );
      },
    );

    it('drops non-object elements from input annotations', async () => {
      const valid = {
        type: 'reference',
        start: 0,
        end: 5,
        text: 'hello',
        reference: { id: 'file:hello', kind: 'file', value: 'hello' },
      };
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: { [DAEMON_INPUT_ANNOTATIONS_META_KEY]: [null, 'x', valid] },
      });
      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        'hello',
        undefined,
        {
          displayText: 'hello',
          hookContext: '',
          inputAnnotations: [valid],
        },
        expect.stringContaining('test-session-id########'),
        undefined,
      );
    });

    it('ignores input annotations beyond the daemon cap', async () => {
      const inputAnnotations = Array.from({ length: 257 }, (_, i) => ({
        type: 'reference',
        start: 0,
        end: 5,
        text: 'hello',
        reference: { id: `ref-${i}`, kind: 'file', value: `f${i}` },
      }));
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: { [DAEMON_INPUT_ANNOTATIONS_META_KEY]: inputAnnotations },
      });
      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        'hello',
        undefined,
        undefined,
        expect.stringContaining('test-session-id########'),
        undefined,
      );
    });

    it.each(['read both', ''])(
      'records original resource links independently of model expansion (%j)',
      async (text) => {
        const links = [
          {
            type: 'resource_link' as const,
            uri: 'transit://resource-a',
            name: 'notes.md',
            mimeType: 'text/markdown',
            size: 0,
            title: 'First notes',
            description: 'Original reference',
            annotations: { audience: ['user' as const], priority: 0.5 },
            _meta: { preview: { version: 1 } },
          },
          {
            type: 'resource_link' as const,
            uri: 'https://example.com/notes.md',
            name: 'notes.md',
          },
        ];
        const expectedLinks = structuredClone(links);
        const trustedContext: core.InvocationContextV1 = {
          version: 1,
          sessionId: 'test-session-id',
          promptId: 'resource-prompt',
        };
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [
              ...(text ? [{ type: 'text' as const, text }] : []),
              ...links,
            ],
          },
          trustedContext,
          undefined,
          'model-only instruction',
        );
        links[0]._meta!.preview.version = 2;

        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          text,
          undefined,
          {
            displayText: text,
            hookContext: '',
            resourceLinks: expectedLinks,
          },
          expect.stringContaining('test-session-id########'),
          trustedContext.promptId,
        );
        expect(textParts(firstSentMessage())).toEqual([
          'model-only instruction',
        ]);
      },
    );

    it.each(['image', 'text', 'binary'] as const)(
      'keeps %s attachment paths in model context without changing user display text',
      async (kind) => {
        const context = 'Attachment absolutePath: /tmp/attached-file';
        const reference = {
          type: kind === 'image' ? 'image' : 'resource',
          attachmentId: kind === 'image' ? 'image.png' : 'file.txt',
          mimeType: kind === 'image' ? 'image/png' : 'text/plain',
          size: 3,
        };
        const attachment: PromptRequest['prompt'][number] =
          kind === 'image'
            ? { type: 'image', data: 'AQID', mimeType: 'image/png' }
            : {
                type: 'resource',
                resource: {
                  uri: 'attachment:///file.txt',
                  mimeType: 'text/plain',
                  ...(kind === 'text'
                    ? { text: 'contents' }
                    : { blob: 'AP8B' }),
                },
              };
        const absolutePath = path.join(os.tmpdir(), 'attached-file');
        attachment._meta = {
          'qwen.daemon.attachmentContext': context,
          'qwen.daemon.attachmentPath': absolutePath,
        };
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        // The image case has no user text or resource block to avoid either
        // image-only early return hiding the model context.
        const userText = kind === 'image' ? '' : 'inspect this';
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [
            ...(userText ? [{ type: 'text' as const, text: userText }] : []),
            attachment,
          ],
          _meta: { 'qwen.daemon.attachmentReferences': [reference] },
        });

        expect(firstSentMessage()).toContainEqual({ text: context });
        expect(
          firstSentMessage().filter(
            (part) => part.partMetadata?.[TEXT_ATTACHMENT_METADATA],
          ),
        ).toEqual(
          kind === 'text'
            ? [
                {
                  text: 'File: attachment:///file.txt\ncontents',
                  partMetadata: {
                    [TEXT_ATTACHMENT_METADATA]: {
                      uri: 'attachment:///file.txt',
                      absolutePath,
                    },
                  },
                },
              ]
            : [],
        );
        if (kind === 'image') {
          expect(firstSentMessage()).toContainEqual({
            inlineData: { data: 'AQID', mimeType: 'image/png' },
          });
        }
        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          kind === 'text'
            ? [
                { text: expect.stringContaining(JSON.stringify(absolutePath)) },
                { text: userText },
              ]
            : userText,
          undefined,
          expect.objectContaining({
            displayText: userText,
            attachmentReferences: [reference],
          }),
          expect.any(String),
          undefined,
        );
      },
    );

    it('records daemon attachment references for transcript replay', async () => {
      const imageReference = {
        type: 'image' as const,
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 3,
      };
      const fileReference = {
        type: 'resource' as const,
        attachmentId: 'notes.json',
        mimeType: 'application/json',
        size: 6,
      };
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [
          { type: 'text', text: 'describe this' },
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
          {
            type: 'resource',
            resource: {
              uri: 'attachment:///notes.json',
              mimeType: 'application/json',
              text: '你好',
            },
          },
        ],
        _meta: {
          'qwen.daemon.attachmentReferences': [imageReference, fileReference],
        },
      });

      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        'describe this',
        undefined,
        {
          displayText: 'describe this',
          hookContext: '',
          attachmentReferences: [imageReference, fileReference],
        },
        expect.stringContaining('test-session-id########'),
        undefined,
      );
    });

    it('records 256 attachment references from one prompt', async () => {
      const attachmentReferences = Array.from({ length: 256 }, (_, index) => ({
        type: 'image' as const,
        attachmentId: `media-${index}`,
        mimeType: 'image/png',
        size: 3,
      }));
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'describe these' }],
        _meta: {
          'qwen.daemon.attachmentReferences': attachmentReferences,
        },
      });

      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        'describe these',
        undefined,
        expect.objectContaining({ attachmentReferences }),
        expect.stringContaining('test-session-id########'),
        undefined,
      );
    });

    it('records empty file attachment references', async () => {
      const attachmentReference = {
        type: 'resource' as const,
        attachmentId: 'empty.txt',
        mimeType: 'text/plain',
        size: 0,
      };
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'inspect this' }],
        _meta: {
          'qwen.daemon.attachmentReferences': [attachmentReference],
        },
      });

      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        'inspect this',
        undefined,
        expect.objectContaining({
          attachmentReferences: [attachmentReference],
        }),
        expect.stringContaining('test-session-id########'),
        undefined,
      );
    });

    it('rejects model-only prompts without trusted invocation context', async () => {
      await expect(
        session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'public prompt' }],
          },
          undefined,
          undefined,
          'forged model prompt',
        ),
      ).rejects.toThrow(
        'Model-only prompt requires trusted invocation context',
      );
      expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    });

    it('clears the root invocation context from automatic turns', async () => {
      const rootContext: core.InvocationContextV1 = {
        version: 1,
        sessionId: 'test-session-id',
        promptId: 'root-prompt-id',
      };
      let cronCallback: ((job: { prompt: string }) => void) | undefined;
      const scheduler = {
        size: 1,
        hasPendingWork: true,
        start: vi.fn((callback: (job: { prompt: string }) => void) => {
          cronCallback = callback;
        }),
        stop: vi.fn(),
        getExitSummary: vi.fn().mockReturnValue(undefined),
      };
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
      const observed: Array<core.InvocationContextV1 | undefined> = [];
      mockChat.sendMessageStream = vi.fn().mockImplementation(() => {
        observed.push(core.getInvocationContext());
        return Promise.resolve(createEmptyStream());
      });
      const internals = session as unknown as {
        cronCompletion: Promise<void> | null;
        notificationCompletion: Promise<void> | null;
      };

      await session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'root prompt' }],
        },
        rootContext,
      );

      expect(observed).toEqual([rootContext]);

      await core.runWithInvocationContext(rootContext, async () => {
        cronCallback?.({ prompt: 'scheduled prompt' });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        });
        await vi.waitFor(() => {
          expect(internals.cronCompletion).toBeNull();
        });
      });

      const backgroundCallback = mockBackgroundTaskRegistry
        .setNotificationCallback.mock.calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;
      await core.runWithInvocationContext(rootContext, async () => {
        backgroundCallback('done', '<task-notification />', {
          agentId: 'agent-1',
          status: 'completed',
        });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
        });
        await vi.waitFor(() => {
          expect(internals.notificationCompletion).toBeNull();
        });
      });

      expect(observed).toEqual([rootContext, undefined, undefined]);
    });

    it('resets per-turn memory state on every cron-fired prompt', async () => {
      let cronCallback: ((job: { prompt: string }) => void) | undefined;
      const scheduler = {
        size: 1,
        hasPendingWork: true,
        start: vi.fn((callback: (job: { prompt: string }) => void) => {
          cronCallback = callback;
        }),
        stop: vi.fn(),
        getExitSummary: vi.fn().mockReturnValue(undefined),
      };
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
      mockChat.sendMessageStream = vi
        .fn()
        .mockImplementation(() => Promise.resolve(createEmptyStream()));
      const internals = session as unknown as {
        cronCompletion: Promise<void> | null;
      };

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'root prompt' }],
      });
      const resetsAfterUserTurn =
        mockMemoryManager.resetExhaustedBodyRefsForCurrentTurn.mock.calls
          .length;

      cronCallback?.({ prompt: 'scheduled prompt' });
      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });
      await vi.waitFor(() => {
        expect(internals.cronCompletion).toBeNull();
      });
      cronCallback?.({ prompt: 'scheduled prompt again' });
      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
      });
      await vi.waitFor(() => {
        expect(internals.cronCompletion).toBeNull();
      });

      expect(
        mockMemoryManager.resetExhaustedBodyRefsForCurrentTurn.mock.calls
          .length,
      ).toBe(resetsAfterUserTurn + 2);
    });

    it('records the latest file history snapshot after makeSnapshot', async () => {
      const latestSnapshot = {
        promptId: 'test-session-id########1',
        timestamp: new Date('2026-06-13T00:00:00.000Z'),
        trackedFileBackups: {
          'a.txt': {
            backupFileName: 'backup-a',
            version: 1,
            backupTime: new Date('2026-06-13T00:00:01.000Z'),
          },
        },
      };
      mockFileHistoryService.getSnapshots.mockReturnValue([latestSnapshot]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'edit file' }],
      });

      expect(mockFileHistoryService.makeSnapshot).toHaveBeenCalledWith(
        'test-session-id########1',
      );
      expect(
        mockChatRecordingService.recordFileHistorySnapshot,
      ).toHaveBeenCalledWith(latestSnapshot);
    });

    it('fires MessageDisplay with cumulative non-thought text and is_final on the ACP prompt path', async () => {
      // Regression: the ACP surface consumes LlmChat's stream directly
      // (never entering LlmClient.sendMessageStream), so it must fire the
      // MessageDisplay hook itself — without this, an IDE/daemon client sees
      // the hook advertised but never receives an event.
      const messageBus = { request: vi.fn().mockResolvedValue({}) };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((event: string) => event === 'MessageDisplay');
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [
                {
                  content: {
                    parts: [
                      { text: 'Let me think...', thought: true },
                      { text: 'Hello, ' },
                    ],
                  },
                },
              ],
            },
          },
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'world.' }] } }],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hi' }],
      });

      const messageDisplayCalls = messageBus.request.mock.calls.filter(
        ([request]) => request.eventName === 'MessageDisplay',
      );
      expect(messageDisplayCalls.length).toBeGreaterThan(0);
      const finalCall = messageDisplayCalls[messageDisplayCalls.length - 1][0];
      // Cumulative text of the displayed (non-thought) parts only.
      expect(finalCall.input).toMatchObject({
        displayed_text: 'Hello, world.',
        is_final: true,
      });
      expect(finalCall.input.message_id).toEqual(expect.any(String));
      // Exactly one is_final firing for the message.
      expect(
        messageDisplayCalls.filter(([request]) => request.input.is_final),
      ).toHaveLength(1);
    });

    it('does not fire MessageDisplay on the ACP prompt path when the hook is not registered', async () => {
      const messageBus = { request: vi.fn().mockResolvedValue({}) };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(false);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'Hello.' }] } }],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hi' }],
      });

      expect(messageBus.request).not.toHaveBeenCalled();
    });

    describe('per_task channel output', () => {
      afterEach(async () => {
        session.dispose();
        await vi.waitFor(() => {
          expect(
            (session as unknown as { channelTaskCaptures: Set<unknown> })
              .channelTaskCaptures.size,
          ).toBe(0);
        });
      });
      const workChainId = 'test-session-id########1';
      const taskPrompt: PromptRequest = {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_OUTPUT_MODE_META_KEY]: 'per_task',
        },
      };
      const textStream = (text: string) =>
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text }] } }],
            },
          },
        ]);
      const emitNotification = (
        kind: 'agent' | 'shell' | 'monitor' | 'workflow',
        taskId: string,
        chainId = workChainId,
        status: 'completed' | 'cancelled' = 'completed',
        sourceTurnId = workChainId,
      ) => {
        const registry = {
          agent: mockBackgroundTaskRegistry,
          shell: mockBackgroundShellRegistry,
          monitor: mockMonitorRegistry,
          workflow: mockWorkflowRunRegistry,
        }[kind];
        const callback =
          'setCompletionCallback' in registry
            ? registry.setCompletionCallback.mock.calls[0][0]
            : registry.setNotificationCallback.mock.calls[0][0];
        const idField = {
          agent: 'agentId',
          shell: 'shellId',
          monitor: 'monitorId',
          workflow: 'runId',
        }[kind];
        callback('done', '<task-notification />', {
          [idField]: taskId,
          status,
          todoWorkChainId: chainId,
          ...(kind === 'workflow' ? { sourceTurnId } : {}),
        });
      };
      const expectMainReleased = async () => {
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          expect(
            (session as unknown as { pendingPromptCompletion: unknown })
              .pendingPromptCompletion,
          ).toBeNull();
        });
      };

      it('honors cancellation for a locally handled command without a work chain', async () => {
        const cancellation = new AbortController();
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(async () => {
          cancellation.abort();
          return {
            type: 'message',
            messageType: 'info',
            content: 'Already compressed.',
          };
        });

        const result = await session.prompt(
          {
            ...taskPrompt,
            prompt: [{ type: 'text', text: '/compress' }],
          },
          undefined,
          cancellation.signal,
        );

        expect(result.stopReason).toBe('cancelled');
        expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
        expect(mockConfig.startActiveTodoWorkChain).not.toHaveBeenCalled();
      });

      it('does not wait for unowned work after a locally handled command', async () => {
        mockBackgroundTaskRegistry.getAll.mockReturnValue([
          { id: 'unowned-agent', status: 'running', isBackgrounded: true },
        ]);
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'message',
          messageType: 'info',
          content: 'Already compressed.',
        });
        let result: Awaited<ReturnType<Session['prompt']>> | undefined;
        const resultPromise = session
          .prompt({
            ...taskPrompt,
            prompt: [{ type: 'text', text: '/compress' }],
          })
          .then((value) => {
            result = value;
          });
        try {
          await vi.waitFor(() => expect(result).toBeDefined());
          expect(result?.stopReason).toBe('end_turn');
          expect(result?._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
          expect(mockConfig.startActiveTodoWorkChain).not.toHaveBeenCalled();
        } finally {
          session.dispose();
          await resultPromise;
        }
      });

      it.each([
        ['agent', 'running'],
        ['agent', 'paused'],
        ['agent', 'cancelled'],
        ['shell', 'running'],
        ['monitor', 'running'],
        ['workflow', 'running'],
        ['workflow', 'pausing'],
        ['workflow', 'paused'],
      ] as const)(
        'waits for a related %s in %s state and its notification response without locking the drain',
        async (kind, status) => {
          const task = {
            id: 'background-1',
            description: 'Background task',
            todoWorkChainId: workChainId,
            status: status as string,
            isBackgrounded: true,
            notified: false,
          };
          const list = {
            agent: mockBackgroundTaskRegistry.getAll,
            shell: mockBackgroundShellRegistry.getAll,
            monitor: mockMonitorRegistry.getAll,
            workflow: mockWorkflowRunRegistry.list,
          }[kind];
          list.mockReturnValue([task]);
          if (kind === 'workflow') {
            mockWorkflowRunRegistry.get.mockReturnValue({
              ...task,
              channelWorkflowOrigin,
            });
          }
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(textStream('Main result'))
            .mockResolvedValueOnce(textStream('Background final'));
          let settled = false;
          const resultPromise = session.prompt(taskPrompt).then((result) => {
            settled = true;
            return result;
          });
          await expectMainReleased();
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(settled).toBe(false);

          const terminalStatus =
            status === 'cancelled' ? 'cancelled' : 'completed';
          task.status = terminalStatus;
          task.notified = true;
          emitNotification(kind, task.id, workChainId, terminalStatus);
          await vi.waitFor(() => expect(settled).toBe(true));
          const result = await resultPromise;

          expect(result).toMatchObject({
            stopReason: 'end_turn',
            _meta: { [CHANNEL_TASK_RESULT_META_KEY]: 'Background final' },
          });
          const response = vi
            .mocked(mockClient.sessionUpdate)
            .mock.calls.find(
              ([params]) =>
                params.update.sessionUpdate === 'agent_message_chunk' &&
                params.update.content.type === 'text' &&
                params.update.content.text === 'Background final',
            );
          expect(response?.[0].update._meta).toMatchObject({
            source: 'background_notification_response',
            [CHANNEL_TASK_OUTPUT_META_KEY]: true,
          });
        },
      );

      it('does not collect a workflow from an earlier prompt on the same work chain', async () => {
        const task = {
          id: 'earlier-workflow',
          description: 'Background workflow',
          todoWorkChainId: workChainId,
          status: 'running',
          isBackgrounded: true,
          channelWorkflowOrigin,
        };
        mockWorkflowRunRegistry.list.mockReturnValue([task]);
        mockWorkflowRunRegistry.get.mockReturnValue(task);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('Main result'))
          .mockResolvedValueOnce(textStream('Earlier workflow result'));
        const resultPromise = session.prompt(taskPrompt);
        await expectMainReleased();

        task.status = 'completed';
        emitNotification(
          'workflow',
          task.id,
          workChainId,
          'completed',
          'earlier-turn',
        );

        const result = await resultPromise;
        expect(result.stopReason).toBe('end_turn');
        expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Earlier workflow result' },
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                sourceTurnId: 'earlier-turn',
                [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: channelWorkflowOrigin,
              }),
            }),
          }),
        });
      });

      it('waits for the last related notification after its queue and registry drain', async () => {
        const task = {
          id: 'agent-last',
          description: 'Last task',
          status: 'running',
          todoWorkChainId: workChainId,
          isBackgrounded: true,
          notified: false,
        };
        mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('Main result'))
          .mockImplementationOnce(async () => {
            await gate;
            return textStream('Last background result');
          });
        let result: Awaited<ReturnType<Session['prompt']>> | undefined;
        const resultPromise = session.prompt(taskPrompt).then((value) => {
          result = value;
        });
        try {
          await expectMainReleased();
          task.status = 'completed';
          task.notified = true;
          emitNotification('agent', task.id);
          await vi.waitFor(() =>
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
          );
          const internals = session as unknown as {
            notificationQueue: unknown[];
            channelTaskCaptures: Set<unknown>;
          };
          expect(internals.notificationQueue).toHaveLength(0);
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(result).toBeUndefined();
          expect(internals.channelTaskCaptures.size).toBe(1);
          release();
          await resultPromise;
          expect(result?._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBe(
            'Last background result',
          );
        } finally {
          release();
          session.dispose();
          await resultPromise;
        }
      });

      it('returns max_tokens without waiting for related background work', async () => {
        mockBackgroundTaskRegistry.getAll.mockReturnValue([
          {
            id: 'agent-running',
            status: 'running',
            isBackgrounded: true,
            todoWorkChainId: workChainId,
          },
        ]);
        mockLlmClient.sendMessageStream = vi.fn(async function* () {
          yield {
            type: core.LlmEventType.SessionTokenLimitExceeded,
            value: { currentTokens: 101, limit: 100, message: 'over' },
          };
        });
        let result: Awaited<ReturnType<Session['prompt']>> | undefined;
        const resultPromise = session.prompt(taskPrompt).then((value) => {
          result = value;
        });
        try {
          await vi.waitFor(() => expect(result).toBeDefined());
          expect(result?.stopReason).toBe('max_tokens');
          expect(result?._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
          expect(
            (session as unknown as { channelTaskCaptures: Set<unknown> })
              .channelTaskCaptures.size,
          ).toBe(0);
        } finally {
          session.dispose();
          await resultPromise;
        }
      });

      it('preserves a per_task result across a temporary close gate', async () => {
        const task = {
          id: 'agent-1',
          description: 'Related background task',
          status: 'running',
          isBackgrounded: true,
          notified: false,
          todoWorkChainId: workChainId,
        };
        mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('Main result'))
          .mockResolvedValueOnce(textStream('Background final'));
        let settled = false;
        const resultPromise = session.prompt(taskPrompt).then((result) => {
          settled = true;
          return result;
        });
        await expectMainReleased();
        const releaseGate = session.beginClose();
        try {
          let drained = false;
          const drain = session.waitForActiveTurnsToSettle().then(() => {
            drained = true;
          });
          await vi.waitFor(() => expect(drained).toBe(true));
          await drain;
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(settled).toBe(false);
          task.status = 'completed';
          task.notified = true;
          emitNotification('agent', task.id);
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          releaseGate();
          expect(await resultPromise).toMatchObject({
            stopReason: 'end_turn',
            _meta: { [CHANNEL_TASK_RESULT_META_KEY]: 'Background final' },
          });
        } finally {
          releaseGate();
          session.dispose();
          await resultPromise;
        }
      });

      it('keeps history mutations busy while a per_task result is pending', async () => {
        const task = {
          id: 'agent-1',
          status: 'running',
          isBackgrounded: true,
          notified: false,
          todoWorkChainId: workChainId,
        };
        mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(textStream('Main result'));
        const resultPromise = session.prompt(taskPrompt);
        try {
          await expectMainReleased();
          expect(session.isTurnIdle()).toBe(false);
          expect(() => session.beginHistoryMutation()).toThrow(
            'Session is busy processing a turn',
          );
          expect(() => session.rewindToTurn(0)).toThrow(
            'Cannot rewind while a prompt is running',
          );
          expect(() => session.restoreHistory([])).toThrow(
            'Cannot restore history while a prompt is running',
          );
          task.status = 'completed';
          task.notified = true;
          await resultPromise;
          expect(session.isTurnIdle()).toBe(true);
          session.beginHistoryMutation()();
        } finally {
          session.dispose();
          await resultPromise;
        }
      });

      it('waits for an in-flight notification and keeps only its latest non-empty response', async () => {
        const task = {
          id: 'agent-1',
          description: 'Background task',
          todoWorkChainId: workChainId,
          status: 'running',
          isBackgrounded: true,
          notified: false,
        };
        mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
        let finishLast!: () => void;
        const last = new Promise<void>((resolve) => {
          finishLast = resolve;
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('Main result'))
          .mockResolvedValueOnce(textStream('Earlier callback result'))
          .mockImplementationOnce(async () => {
            await last;
            return textStream('Final callback result');
          })
          .mockResolvedValueOnce(textStream('  '));
        let settled = false;
        const resultPromise = session.prompt(taskPrompt).then((result) => {
          settled = true;
          return result;
        });
        await expectMainReleased();
        task.status = 'completed';
        task.notified = true;
        emitNotification('agent', 'agent-1');
        emitNotification('agent', 'agent-2');
        emitNotification('agent', 'agent-3');
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
        });
        expect(settled).toBe(false);
        finishLast();
        const result = await resultPromise;
        expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBe(
          'Final callback result',
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(4);
      });

      it('keeps waiting when a notification creates another related background task', async () => {
        const first = {
          id: 'agent-1',
          description: 'Background task',
          todoWorkChainId: workChainId,
          status: 'running',
          isBackgrounded: true,
          notified: false,
        };
        const nested = { ...first, id: 'agent-2' };
        const tasks = [first];
        mockBackgroundTaskRegistry.getAll.mockImplementation(() => tasks);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('Main result'))
          .mockImplementationOnce(async () => {
            tasks.push(nested);
            return textStream('Spawned follow-up work');
          })
          .mockResolvedValueOnce(textStream('Nested final'));
        let settled = false;
        const resultPromise = session.prompt(taskPrompt).then((result) => {
          settled = true;
          return result;
        });
        await expectMainReleased();
        first.status = 'completed';
        first.notified = true;
        emitNotification('agent', first.id);
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        });
        expect(settled).toBe(false);
        nested.status = 'completed';
        nested.notified = true;
        emitNotification('agent', nested.id);
        expect(
          (await resultPromise)._meta?.[CHANNEL_TASK_RESULT_META_KEY],
        ).toBe('Nested final');
      });

      it.each(['agent', 'shell'] as const)(
        'follows real %s registry completion through the notification drain',
        async (kind) => {
          session.dispose();
          const directory = fsSync.mkdtempSync(
            path.join(os.tmpdir(), 'qwen-channel-task-'),
          );
          const agents = new core.BackgroundTaskRegistry();
          const shells = new core.BackgroundShellRegistry();
          vi.mocked(mockConfig.getBackgroundTaskRegistry).mockReturnValue(
            agents,
          );
          vi.mocked(mockConfig.getBackgroundShellRegistry).mockReturnValue(
            shells,
          );
          setTestSession(
            new Session(
              'test-session-id',
              mockConfig,
              mockClient,
              mockSettings,
            ),
          );
          let registered!: core.AgentTask | core.ShellTask;
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(async () => {
              const common = {
                status: 'running' as const,
                startTime: Date.now(),
                abortController: new AbortController(),
                todoWorkChainId: workChainId,
              };
              registered =
                kind === 'agent'
                  ? agents.register({
                      ...common,
                      agentId: 'actual-agent',
                      description: 'Actual background agent',
                      isBackgrounded: true,
                      outputFile: path.join(directory, 'agent.jsonl'),
                    })
                  : shells.register({
                      ...common,
                      shellId: 'actual-shell',
                      command: 'already-running-test-command',
                      cwd: directory,
                      outputPath: path.join(directory, 'shell.output'),
                    });
              return textStream('Main final');
            })
            .mockResolvedValueOnce(textStream('Actual callback final'));
          const resultPromise = session.prompt(taskPrompt);
          try {
            await expectMainReleased();
            expect(registered.notified).toBe(false);
            if (kind === 'agent') agents.complete('actual-agent', 'done');
            else shells.complete('actual-shell', 0, Date.now());
            expect(registered.status).toBe('completed');
            expect(registered.notified).toBe(true);
            const result = await resultPromise;
            expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBe(
              'Actual callback final',
            );
            expect(
              mockChatRecordingService.recordNotification,
            ).toHaveBeenCalled();
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          } finally {
            session.dispose();
            await resultPromise;
            fsSync.rmSync(directory, { recursive: true, force: true });
          }
        },
      );

      it('keeps overlapping user prompts associated with their own task chains', async () => {
        const first = {
          id: 'agent-1',
          description: 'First task',
          todoWorkChainId: workChainId,
          status: 'running',
          isBackgrounded: true,
          notified: false,
        };
        const second = {
          ...first,
          id: 'agent-2',
          todoWorkChainId: 'test-session-id########2',
        };
        mockBackgroundTaskRegistry.getAll.mockReturnValue([first, second]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('First main'))
          .mockResolvedValueOnce(textStream('Second main'))
          .mockResolvedValueOnce(textStream('First task final'))
          .mockResolvedValueOnce(textStream('Second task final'));
        const firstResult = session.prompt(taskPrompt);
        await expectMainReleased();
        let secondSettled = false;
        const secondResult = session.prompt(taskPrompt).then((result) => {
          secondSettled = true;
          return result;
        });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          expect(
            (session as unknown as { pendingPromptCompletion: unknown })
              .pendingPromptCompletion,
          ).toBeNull();
        });
        first.status = 'completed';
        first.notified = true;
        emitNotification('agent', first.id);
        expect((await firstResult)._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBe(
          'First task final',
        );
        expect(secondSettled).toBe(false);
        second.status = 'completed';
        second.notified = true;
        emitNotification('agent', second.id, second.todoWorkChainId);
        expect((await secondResult)._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBe(
          'Second task final',
        );
      });

      it('does not return a captured background result after cancellation', async () => {
        const first = {
          id: 'agent-1',
          description: 'First task',
          todoWorkChainId: workChainId,
          status: 'running',
          isBackgrounded: true,
          notified: false,
        };
        const second = { ...first, id: 'agent-2' };
        mockBackgroundTaskRegistry.getAll.mockReturnValue([first, second]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('Main result'))
          .mockResolvedValueOnce(textStream('Earlier background result'))
          .mockResolvedValueOnce(textStream('Late background result'));
        const cancellation = new AbortController();
        const resultPromise = session.prompt(
          taskPrompt,
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'cancelled-task',
          },
          cancellation.signal,
        );
        await expectMainReleased();
        first.status = 'completed';
        first.notified = true;
        emitNotification('agent', first.id);
        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                content: { type: 'text', text: 'Earlier background result' },
                _meta: expect.objectContaining({
                  [CHANNEL_TASK_OUTPUT_META_KEY]: true,
                }),
              }),
            }),
          );
        });
        let releaseFlush!: () => void;
        mockChatRecordingService.flush.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseFlush = resolve;
            }),
        );
        try {
          cancellation.abort();
          await vi.waitFor(() => expect(releaseFlush).toBeDefined());
          expect(
            (session as unknown as { channelTaskCaptures: Set<unknown> })
              .channelTaskCaptures.size,
          ).toBe(1);
          second.status = 'completed';
          second.notified = true;
          emitNotification('agent', second.id);
          await vi.waitFor(() => {
            const response = vi
              .mocked(mockClient.sessionUpdate)
              .mock.calls.map(([params]) => params.update)
              .find(
                (update) =>
                  update.sessionUpdate === 'agent_message_chunk' &&
                  update.content.type === 'text' &&
                  update.content.text === 'Late background result',
              );
            expect(response).toBeDefined();
            expect(
              response?._meta?.[CHANNEL_TASK_OUTPUT_META_KEY],
            ).toBeUndefined();
          });
          releaseFlush();
          const result = await resultPromise;
          expect(result.stopReason).toBe('cancelled');
          expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
        } finally {
          releaseFlush?.();
          session.dispose();
          await resultPromise;
        }
      });

      it('defers unrelated notification text until the per_task result settles', async () => {
        const task = {
          id: 'related-agent',
          status: 'running',
          isBackgrounded: true,
          notified: false,
          todoWorkChainId: workChainId,
        };
        mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('Main result'))
          .mockResolvedValueOnce(textStream('Unrelated background result'));
        const resultPromise = session.prompt(taskPrompt);
        try {
          await expectMainReleased();
          emitNotification('agent', 'unrelated-agent', 'another-chain');
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          task.status = 'completed';
          task.notified = true;
          const result = await resultPromise;
          await vi.waitFor(() => {
            const response = vi
              .mocked(mockClient.sessionUpdate)
              .mock.calls.map(([params]) => params.update)
              .find(
                (update) =>
                  update.sessionUpdate === 'agent_message_chunk' &&
                  update.content.type === 'text' &&
                  update.content.text === 'Unrelated background result',
              );
            expect(response).toBeDefined();
            expect(
              response?._meta?.[CHANNEL_TASK_OUTPUT_META_KEY],
            ).toBeUndefined();
          });
          expect(result.stopReason).toBe('end_turn');
          expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
        } finally {
          session.dispose();
          await resultPromise;
        }
      });

      it('does not wait for unrelated or unowned work and keeps the main result fallback', async () => {
        mockBackgroundTaskRegistry.getAll.mockReturnValue([
          {
            id: 'old-agent',
            status: 'running',
            isBackgrounded: true,
            todoWorkChainId: 'previous-user-task',
          },
          { id: 'unowned-agent', status: 'running', isBackgrounded: true },
        ]);
        mockMonitorRegistry.getAll.mockReturnValue([
          { id: 'unowned-monitor', status: 'running' },
        ]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(textStream('Main final'));
        const result = await session.prompt(taskPrompt);
        expect(result.stopReason).toBe('end_turn');
        expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
      });

      it.each(['none', 'complete', 'empty'] as const)(
        'preserves partial task output with a %s successor response',
        async (successor) => {
          const first = {
            id: 'agent-1',
            description: 'Related background task',
            status: 'running',
            isBackgrounded: true,
            notified: false,
            todoWorkChainId: workChainId,
          };
          const second = { ...first, id: 'agent-2' };
          mockBackgroundTaskRegistry.getAll.mockReturnValue([first, second]);
          mockToolRegistry.getTool.mockReturnValue({
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: {},
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('Read file'),
              toolLocations: vi.fn().mockReturnValue([]),
              execute: vi.fn().mockResolvedValue({
                llmContent: 'file contents',
                returnDisplay: 'file contents',
              }),
            }),
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(textStream('Main result'))
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    candidates: [
                      { content: { parts: [{ text: 'Partial result' }] } },
                    ],
                    functionCalls: [
                      { id: 'read-1', name: 'read_file', args: {} },
                    ],
                  },
                },
              ]),
            )
            .mockRejectedValueOnce(
              new Error('Background follow-up unavailable'),
            )
            .mockResolvedValueOnce(
              textStream(successor === 'complete' ? 'Complete result' : '  '),
            );
          const resultPromise = session.prompt(taskPrompt);
          const backgroundResponses = () =>
            vi
              .mocked(mockClient.sessionUpdate)
              .mock.calls.map(([params]) => params.update)
              .filter(
                (update) =>
                  update._meta?.['source'] ===
                  'background_notification_response',
              );
          try {
            await expectMainReleased();
            first.status = 'completed';
            first.notified = true;
            emitNotification('agent', first.id);
            await vi.waitFor(() =>
              expect(backgroundResponses()).toContainEqual(
                expect.objectContaining({
                  _meta: expect.objectContaining({
                    backgroundTask: expect.objectContaining({
                      taskId: first.id,
                      turnComplete: true,
                      partial: true,
                    }),
                  }),
                }),
              ),
            );
            second.status = 'completed';
            second.notified = true;
            if (successor !== 'none') emitNotification('agent', second.id);
            const result = await resultPromise;
            expect(result.stopReason).toBe('end_turn');
            expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBe(
              successor === 'complete' ? 'Complete result' : 'Partial result',
            );
            expect(result._meta?.['qwen.channel.taskResultPartial']).toBe(
              successor !== 'complete',
            );
            if (successor !== 'none') {
              const terminalTurns = backgroundResponses().flatMap((update) => {
                const context = update._meta?.['backgroundTask'] as {
                  turnId: string;
                  turnComplete: boolean;
                };
                return context.turnComplete ? [context.turnId] : [];
              });
              expect(new Set(terminalTurns).size).toBe(2);
            }
          } finally {
            session.dispose();
            await resultPromise;
          }
        },
      );

      it.each(['per_turn', 'per_response'])(
        'does not wait in %s mode',
        async (outputMode) => {
          mockBackgroundTaskRegistry.getAll.mockReturnValue([
            {
              id: 'agent-1',
              status: 'running',
              isBackgrounded: true,
              todoWorkChainId: workChainId,
            },
          ]);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(textStream('Main final'));
          const result = await session.prompt({
            ...taskPrompt,
            _meta: {
              ...taskPrompt._meta,
              [CHANNEL_OUTPUT_MODE_META_KEY]: outputMode,
            },
          });
          expect(result.stopReason).toBe('end_turn');
          expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
        },
      );

      it.each(['admission', 'session-cancel', 'dispose'])(
        'releases a per_task wait on %s without returning a stale success result',
        async (cancelMode) => {
          mockBackgroundTaskRegistry.getAll.mockReturnValue([
            {
              id: 'agent-1',
              status: 'running',
              isBackgrounded: true,
              todoWorkChainId: workChainId,
            },
          ]);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(textStream('Main final'));
          const cancellation = new AbortController();
          const resultPromise = session.prompt(
            taskPrompt,
            undefined,
            cancellation.signal,
          );
          await expectMainReleased();
          if (cancelMode === 'admission') cancellation.abort();
          else if (cancelMode === 'dispose') session.dispose();
          else await session.cancelPendingPrompt();
          const result = await resultPromise;
          expect(result.stopReason).toBe('cancelled');
          expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBeUndefined();
          expect(
            (
              session as unknown as {
                channelTaskCaptures: Set<unknown>;
              }
            ).channelTaskCaptures.size,
          ).toBe(0);
        },
      );
    });
  });
});
