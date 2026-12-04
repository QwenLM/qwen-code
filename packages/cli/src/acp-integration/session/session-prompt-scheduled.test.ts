/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  debugLoggerWarnSpy,
  debugLoggerDebugSpy,
  logLoopDetectedSpy,
  agentTelemetry,
  createEmptyStream,
  setFakeHome,
  createStreamWithChunks,
  createFailingStream,
  expectCompressBeforeSend,
  mockChat,
  mockConfig,
  mockClient,
  session,
  mockChatRecordingService,
  mockLlmClient,
  mockMemoryManager,
  mockToolRegistry,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveHomeLoopResolverRoots } from './Session.js';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import { CHANNEL_PROMPT_META_KEY } from '@qwen-code/channel-base';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    describe('auto-compress', () => {
      it('wraps tool execution with the sleep inhibitor (acquire before execute, release after)', async () => {
        const releaseSpy = vi.fn();
        const acquireSpy = vi
          .spyOn(core, 'acquireSleepInhibitor')
          .mockReturnValue({ release: releaseSpy });
        try {
          const executeSpy = vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'file contents',
          });
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('Read file'),
              toolLocations: vi.fn().mockReturnValue([]),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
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
            .mockResolvedValueOnce(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read file' }],
          });

          expect(executeSpy).toHaveBeenCalledTimes(1);
          expect(acquireSpy).toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('read_file'),
          );
          expect(releaseSpy).toHaveBeenCalledTimes(1);
          // Ordering: acquire → execute → release.
          expect(acquireSpy.mock.invocationCallOrder[0]).toBeLessThan(
            executeSpy.mock.invocationCallOrder[0],
          );
          expect(executeSpy.mock.invocationCallOrder[0]).toBeLessThan(
            releaseSpy.mock.invocationCallOrder[0],
          );
        } finally {
          acquireSpy.mockRestore();
        }
      });

      it('stops tool response follow-up before sending when the session token limit is exceeded', async () => {
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          })
          .mockResolvedValueOnce({
            originalTokenCount: 101,
            newTokenCount: 101,
            compressionStatus: core.CompressionStatus.NOOP,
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
                      id: 'call-1',
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read file' }],
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });

        expect(executeSpy).toHaveBeenCalledTimes(1);
        expect(mockLlmClient.tryCompressChat).toHaveBeenCalledTimes(2);
        expect(mockLlmClient.tryCompressChat).toHaveBeenNthCalledWith(
          2,
          'test-session-id########1',
          false,
          expect.any(AbortSignal),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: [
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'call-1',
                name: 'read_file',
              }),
            }),
          ],
        });
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'Session token limit exceeded: 101 tokens > 100 limit. ' +
                'Please start a new session or increase the sessionTokenLimit in your settings.json.',
            },
          },
        });
      });

      it('runs automatic compression before Stop-hook continuation sends', async () => {
        const messageBus = {
          request: vi
            .fn()
            .mockResolvedValueOnce({
              success: true,
              output: {
                decision: 'block',
                reason: 'Continue after Stop hook',
              },
            })
            .mockResolvedValueOnce({
              success: true,
              output: {},
            }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockChat.getHistory = vi
          .fn()
          .mockReturnValue([
            { role: 'model', parts: [{ text: 'response text' }] },
          ]);
        mockChat.getLastModelMessageText = vi
          .fn()
          .mockReturnValue('response text');
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(mockLlmClient.tryCompressChat).toHaveBeenNthCalledWith(
          2,
          'test-session-id########1_stop_hook_1',
          false,
          expect.any(AbortSignal),
        );

        const sendMessageStream = mockChat.sendMessageStream as ReturnType<
          typeof vi.fn
        >;
        // The Stop-hook continuation rewrites the prompt id with a suffix, but
        // the ledger key stays the turn's base id (R7-3); the initial send has
        // no suffix and therefore no ledgerTurnKey override.
        expect(sendMessageStream.mock.calls[0][2]).toBe(
          'test-session-id########1',
        );
        expect(sendMessageStream.mock.calls[0][4]).not.toHaveProperty(
          'ledgerTurnKey',
        );
        expect(sendMessageStream.mock.calls[1][2]).toBe(
          'test-session-id########1_stop_hook_1',
        );
        expect(sendMessageStream.mock.calls[1][4]).toMatchObject({
          isSessionTurn: true,
          ledgerTurnKey: 'test-session-id########1',
        });
        expectCompressBeforeSend(
          mockLlmClient.tryCompressChat,
          sendMessageStream,
          1,
        );
      });

      it('skips automatic compression after the first Stop-hook continuation', async () => {
        const messageBus = {
          request: vi
            .fn()
            .mockResolvedValueOnce({
              success: true,
              output: {
                decision: 'block',
                reason: 'Continue after first Stop hook',
              },
            })
            .mockResolvedValueOnce({
              success: true,
              output: {
                decision: 'block',
                reason: 'Continue after second Stop hook',
              },
            })
            .mockResolvedValueOnce({
              success: true,
              output: {},
            }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockChat.getHistory = vi
          .fn()
          .mockReturnValue([
            { role: 'model', parts: [{ text: 'response text' }] },
          ]);
        mockChat.getLastModelMessageText = vi
          .fn()
          .mockReturnValue('response text');
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
        expect(mockLlmClient.tryCompressChat).toHaveBeenCalledTimes(2);
        expect(mockLlmClient.tryCompressChat).toHaveBeenNthCalledWith(
          2,
          'test-session-id########1_stop_hook_1',
          false,
          expect.any(AbortSignal),
        );
        expect(mockLlmClient.tryCompressChat).not.toHaveBeenCalledWith(
          'test-session-id########1_stop_hook_2',
          false,
          expect.any(AbortSignal),
        );

        const sendMessageStream = mockChat.sendMessageStream as ReturnType<
          typeof vi.fn
        >;
        expect(sendMessageStream.mock.calls[2]?.[2]).toBe(
          'test-session-id########1_stop_hook_2',
        );
      });

      it('stops Stop-hook continuation before sending when the session token limit is exceeded', async () => {
        agentTelemetry.getActiveInteractionSpan.mockReturnValue(
          agentTelemetry.span,
        );
        const messageBus = {
          request: vi
            .fn()
            .mockResolvedValueOnce({
              success: true,
              output: {
                decision: 'block',
                reason: 'Continue after Stop hook',
              },
            })
            .mockResolvedValueOnce({
              success: true,
              output: {},
            }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          })
          .mockResolvedValueOnce({
            originalTokenCount: 101,
            newTokenCount: 101,
            compressionStatus: core.CompressionStatus.NOOP,
          });
        mockChat.getHistory = vi
          .fn()
          .mockReturnValue([
            { role: 'model', parts: [{ text: 'response text' }] },
          ]);
        mockChat.getLastModelMessageText = vi
          .fn()
          .mockReturnValue('response text');
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: { parts: [{ text: 'response text' }] },
                    finishReason: 'STOP',
                  },
                ],
              },
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });

        expect(mockLlmClient.tryCompressChat).toHaveBeenCalledTimes(2);
        expect(mockLlmClient.tryCompressChat).toHaveBeenNthCalledWith(
          2,
          'test-session-id########1_stop_hook_1',
          false,
          expect.any(AbortSignal),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        const capture = agentTelemetry.captures[0]!;
        expect(capture.beginResponse).toHaveBeenCalledOnce();
        expect(capture.writeToSpan).toHaveBeenCalledWith(agentTelemetry.span);
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'Session token limit exceeded: 101 tokens > 100 limit. ' +
                'Please start a new session or increase the sessionTokenLimit in your settings.json.',
            },
          },
        });
      });

      it('runs automatic compression before cron-fired ACP prompt sends', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn((callback: (job: { prompt: string }) => void) => {
            callback({ prompt: 'scheduled prompt' });
          }),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        });

        expect(scheduler.start).toHaveBeenCalledTimes(1);
        expect(mockLlmClient.tryCompressChat).toHaveBeenNthCalledWith(
          1,
          'test-session-id########1',
          false,
          expect.any(AbortSignal),
        );
        expect(mockLlmClient.tryCompressChat).toHaveBeenNthCalledWith(
          2,
          expect.stringMatching(/^test-session-id########cron\d+$/),
          false,
          expect.any(AbortSignal),
        );

        const sendMessageStream = mockChat.sendMessageStream as ReturnType<
          typeof vi.fn
        >;
        expectCompressBeforeSend(
          mockLlmClient.tryCompressChat,
          sendMessageStream,
          1,
        );
      });

      it('captures a successful prompt without channel delivery metadata', async () => {
        agentTelemetry.getActiveInteractionSpan.mockReturnValue(
          agentTelemetry.span,
        );
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: { parts: [{ text: 'final answer' }] },
                    finishReason: 'STOP',
                  },
                ],
              },
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(
          agentTelemetry.addAgentInputMessageAttributes,
        ).toHaveBeenCalledWith(mockConfig, agentTelemetry.span, 'hello');
        const capture = agentTelemetry.captures[0]!;
        expect(capture.beginResponse).toHaveBeenCalledOnce();
        expect(capture.appendText).toHaveBeenCalledWith('final answer');
        expect(capture.observeFinishReason).toHaveBeenCalledWith('STOP');
        expect(capture.commitResponse).toHaveBeenCalledWith(false);
        expect(capture.writeToSpan).toHaveBeenCalledWith(agentTelemetry.span);
        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('submits a successful prompt final once through the reverse delivery control', async () => {
        agentTelemetry.getActiveInteractionSpan.mockReturnValue(
          agentTelemetry.span,
        );
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'discarded attempt' }] } },
                ],
              },
            },
            { type: core.StreamEventType.RETRY, value: {} },
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: { parts: [{ text: 'final answer' }] },
                    finishReason: 'STOP',
                  },
                ],
              },
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-1',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            {
              sessionId: 'test-session-id',
              deliveryId: 'prompt-1',
              source: 'prompt',
              target: {
                channelName: 'dingtalk',
                type: 'user',
                id: 'user-1',
              },
              text: 'final answer',
              promptId: 'prompt-1',
            },
          );
        });
        const capture = agentTelemetry.captures[0]!;
        expect(capture.restartAttempt).toHaveBeenCalledWith(false);
        expect(capture.writeToSpan).toHaveBeenCalledWith(agentTelemetry.span);
      });

      it('does not apply the turn-result limit to channel delivery text', async () => {
        // Multi-chunk on purpose: the accumulation cap must never apply to
        // delivery turns, and a single chunk would pass even if it did (the
        // first append is always accepted).
        const chunk = 'x'.repeat(
          Math.ceil(core.TURN_RESULT_TEXT_MAX_CHARS / 2) + 50,
        );
        const answer = chunk + chunk + chunk;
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
          ]),
        );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'long delivery' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-long-delivery',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'prompt-long-delivery',
          },
        );

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.objectContaining({ text: answer }),
          );
        });
        expect(
          mockChatRecordingService.recordTurnResult.mock.calls.map(
            ([payload]) => payload,
          ),
        ).toContainEqual(
          expect.objectContaining({
            resultText: answer.slice(0, core.TURN_RESULT_TEXT_MAX_CHARS),
            resultTruncated: true,
          }),
        );
      });

      it('delivers only the final tool-free response block for a prompt', async () => {
        agentTelemetry.getActiveInteractionSpan.mockReturnValue(
          agentTelemetry.span,
        );
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockToolRegistry.getTool.mockReturnValue({
          name: 'read_file',
          kind: core.Kind.Read,
          displayName: 'Read File',
          description: 'Read file',
          build: vi.fn().mockReturnValue({
            params: { file_path: 'a.ts' },
            execute: vi.fn().mockResolvedValue({
              llmContent: 'file contents',
              returnDisplay: 'file contents',
            }),
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
          }),
          canUpdateOutput: false,
          isOutputMarkdown: true,
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    {
                      content: {
                        parts: [{ text: 'I will inspect the file.' }],
                      },
                    },
                  ],
                  functionCalls: [
                    {
                      id: 'read-1',
                      name: 'read_file',
                      args: { file_path: 'a.ts' },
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
                      content: {
                        parts: [{ text: 'I found one lead; checking again.' }],
                      },
                    },
                  ],
                  functionCalls: [
                    {
                      id: 'read-2',
                      name: 'read_file',
                      args: { file_path: 'b.ts' },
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
                      content: { parts: [{ text: 'final answer' }] },
                      finishReason: 'STOP',
                    },
                  ],
                },
              },
            ]),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'inspect it' }],
          _meta: {
            'qwen.daemon.channelDelivery': {
              deliveryId: 'prompt-tool-final',
              target: {
                channelName: 'dingtalk',
                type: 'user',
                id: 'user-1',
              },
            },
          },
        });

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.objectContaining({
              deliveryId: 'prompt-tool-final',
              text: 'final answer',
            }),
          );
        });
        const capture = agentTelemetry.captures[0]!;
        expect(capture.beginResponse).toHaveBeenCalledTimes(3);
        expect(capture.commitResponse).toHaveBeenNthCalledWith(1, true);
        expect(capture.commitResponse).toHaveBeenNthCalledWith(2, true);
        expect(capture.commitResponse).toHaveBeenNthCalledWith(3, false);
        expect(capture.writeToSpan).toHaveBeenCalledWith(agentTelemetry.span);
      });

      it('rejects a delivery-marked turn when loop protection stops it', async () => {
        // The delivery meta alone does not classify a turn as a channel
        // turn: the loop-detected stop rejects like any foreground prompt
        // instead of resolving end_turn, and the failed turn schedules no
        // delivery.
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
        mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'channel-loop-1',
                    name: 'read_file',
                    args: { file_path: 'a.ts' },
                  },
                  {
                    id: 'channel-loop-2',
                    name: 'read_file',
                    args: { file_path: 'b.ts' },
                  },
                ],
              },
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'channel work' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-loop-channel',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          }),
        ).rejects.toMatchObject({
          data: expect.objectContaining({
            code: 'LOOP_DETECTED',
            loopType: core.LoopType.TURN_TOOL_CALL_CAP,
          }),
        });

        expect(logLoopDetectedSpy).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({
            loop_type: core.LoopType.TURN_TOOL_CALL_CAP,
            loop_reason: core.LoopReason.EXPLICIT_CAP,
          }),
        );
        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('keeps a channel-prompt-meta turn graceful when loop protection stops it', async () => {
        // DaemonChannelBridge/AcpBridge channel tasks prompt with
        // CHANNEL_PROMPT_META_KEY; the authenticated classification must
        // resolve end_turn so the bridge emits promptComplete with the
        // collected response text instead of the rejection failing the
        // non-interactive task.
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
        mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'channel-prompt-loop-1',
                    name: 'read_file',
                    args: { file_path: 'a.ts' },
                  },
                  {
                    id: 'channel-prompt-loop-2',
                    name: 'read_file',
                    args: { file_path: 'b.ts' },
                  },
                ],
              },
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'channel task' }],
            _meta: { [CHANNEL_PROMPT_META_KEY]: true },
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(logLoopDetectedSpy).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({
            loop_type: core.LoopType.TURN_TOOL_CALL_CAP,
          }),
        );
        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('replaces the prompt candidate with a Stop-hook continuation final', async () => {
        agentTelemetry.getActiveInteractionSpan.mockReturnValue(
          agentTelemetry.span,
        );
        const messageBus = {
          request: vi
            .fn()
            .mockResolvedValueOnce({
              success: true,
              output: {
                decision: 'block',
                reason: 'Continue after Stop hook',
              },
            })
            .mockResolvedValueOnce({ success: true, output: {} }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockChat.getHistory = vi
          .fn()
          .mockReturnValue([
            { role: 'model', parts: [{ text: 'initial answer' }] },
          ]);
        mockChat.getLastModelMessageText = vi
          .fn()
          .mockReturnValue('initial answer');
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    { content: { parts: [{ text: 'initial answer' }] } },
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
                      content: { parts: [{ text: 'continued final' }] },
                      finishReason: 'STOP',
                    },
                  ],
                },
              },
            ]),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'finish it' }],
          _meta: {
            'qwen.daemon.channelDelivery': {
              deliveryId: 'prompt-stop-final',
              target: {
                channelName: 'dingtalk',
                type: 'user',
                id: 'user-1',
              },
            },
          },
        });

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.objectContaining({
              deliveryId: 'prompt-stop-final',
              text: 'continued final',
            }),
          );
        });
        const capture = agentTelemetry.captures[0]!;
        expect(capture.beginResponse).toHaveBeenCalledTimes(2);
        expect(capture.appendText.mock.calls).toEqual([
          ['initial answer'],
          ['continued final'],
        ]);
        expect(capture.writeToSpan).toHaveBeenCalledWith(agentTelemetry.span);
      });

      it('does not extract a fresh channel turn stopped by loop protection in a Stop continuation', async () => {
        const messageBus = {
          request: vi.fn().mockResolvedValue({
            success: true,
            output: {
              decision: 'block',
              reason: 'Continue after Stop hook',
            },
          }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'stop-loop-1',
                      name: 'read_file',
                      args: { path: 'a' },
                    },
                    {
                      id: 'stop-loop-2',
                      name: 'read_file',
                      args: { path: 'b' },
                    },
                  ],
                },
              },
            ]),
          );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'channel task' }],
            _meta: { [CHANNEL_PROMPT_META_KEY]: true },
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(logLoopDetectedSpy).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({
            loop_type: core.LoopType.TURN_TOOL_CALL_CAP,
          }),
        );
        expect(mockMemoryManager.scheduleExtract).not.toHaveBeenCalled();
        expect(mockMemoryManager.scheduleDream).not.toHaveBeenCalled();
      });

      it('keeps continuation retry text in the delivered prompt final', async () => {
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: 'first half' }] } }],
              },
            },
            {
              type: core.StreamEventType.RETRY,
              value: {},
              isContinuation: true,
            } as never,
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: ' second half' }] } },
                ],
              },
            },
          ]),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
          _meta: {
            'qwen.daemon.channelDelivery': {
              deliveryId: 'prompt-continuation',
              target: {
                channelName: 'dingtalk',
                type: 'user',
                id: 'user-1',
              },
            },
          },
        });

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.objectContaining({
              deliveryId: 'prompt-continuation',
              text: 'first half second half',
            }),
          );
        });
      });

      it('submits an empty successful prompt final for skipped reporting', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-empty',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.objectContaining({
              deliveryId: 'prompt-empty',
              text: '',
            }),
          );
        });
      });

      it('keeps a failed delivery result outside the completed prompt flow', async () => {
        mockClient.extMethod = vi.fn().mockResolvedValue({
          status: 'failed',
          code: 'channel_worker_unavailable',
          error: 'Channel worker is not running.',
        });
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'final answer' }] } },
                ],
              },
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-failed-delivery',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.anything(),
          );
        });
      });

      it('keeps a transport failure and throwing debug logger outside the prompt flow', async () => {
        mockClient.extMethod = vi
          .fn()
          .mockRejectedValue(new Error('delivery IPC unavailable'));
        debugLoggerWarnSpy.mockImplementationOnce(() => {
          throw new Error('debug logger unavailable');
        });
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'final answer' }] } },
                ],
              },
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-transport-failure',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.anything(),
          );
        });
      });

      it('does not submit delivery when the prompt hits the token limit', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 101,
          newTokenCount: 101,
          compressionStatus: core.CompressionStatus.NOOP,
        });

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-max-tokens',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('does not submit delivery when the prompt is cancelled', async () => {
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          (async function* () {
            await session.cancelPendingPrompt();
            yield* createEmptyStream();
          })(),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-cancelled',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          }),
        ).resolves.toEqual({ stopReason: 'cancelled' });
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('does not submit delivery when the prompt stream fails', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createFailingStream('provider failed'));

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'prompt-error',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          }),
        ).rejects.toThrow('provider failed');
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('does not submit a prompt without trusted delivery metadata', async () => {
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'ordinary answer' }] } },
                ],
              },
            },
          ]),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('submits a successful scheduled final with stable fire correlation', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          enableDurable: vi.fn().mockResolvedValue(undefined),
          start: vi.fn(
            (
              callback: (job: {
                id: string;
                prompt: string;
                cronExpr: string;
                lastFiredAt: number;
                delivery: unknown;
              }) => void,
            ) => {
              callback({
                id: 'task-1',
                prompt: 'scheduled prompt',
                cronExpr: '* * * * *',
                lastFiredAt: 1_750_000_000_000,
                delivery: {
                  kind: 'channel',
                  target: {
                    channelName: 'dingtalk',
                    type: 'chat',
                    id: 'chat-1',
                  },
                },
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    {
                      content: {
                        parts: [{ text: 'discarded scheduled attempt' }],
                      },
                    },
                  ],
                },
              },
              { type: core.StreamEventType.RETRY, value: {} },
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    { content: { parts: [{ text: 'scheduled answer' }] } },
                  ],
                },
              },
            ]),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start scheduler' }],
        });

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            {
              sessionId: 'test-session-id',
              deliveryId: 'task-1:1750000000000',
              source: 'scheduled',
              target: {
                channelName: 'dingtalk',
                type: 'chat',
                id: 'chat-1',
              },
              text: 'scheduled answer',
              taskId: 'task-1',
              firedAt: 1_750_000_000_000,
            },
          );
        });
      });

      it('delivers only the final tool-free response block for a scheduled prompt', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          enableDurable: vi.fn().mockResolvedValue(undefined),
          start: vi.fn(
            (
              callback: (job: {
                id: string;
                prompt: string;
                lastFiredAt: number;
                delivery: unknown;
              }) => void,
            ) => {
              callback({
                id: 'task-tool',
                prompt: 'scheduled prompt',
                lastFiredAt: 1_750_000_000_010,
                delivery: {
                  kind: 'channel',
                  target: {
                    channelName: 'dingtalk',
                    type: 'chat',
                    id: 'chat-1',
                  },
                },
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockToolRegistry.getTool.mockReturnValue({
          name: 'read_file',
          kind: core.Kind.Read,
          displayName: 'Read File',
          description: 'Read file',
          build: vi.fn().mockReturnValue({
            params: { file_path: 'a.ts' },
            execute: vi.fn().mockResolvedValue({
              llmContent: 'file contents',
              returnDisplay: 'file contents',
            }),
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
          }),
          canUpdateOutput: false,
          isOutputMarkdown: true,
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    {
                      content: {
                        parts: [{ text: 'I will inspect the file.' }],
                      },
                    },
                  ],
                  functionCalls: [
                    {
                      id: 'read-cron-1',
                      name: 'read_file',
                      args: { file_path: 'a.ts' },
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
                      content: {
                        parts: [{ text: 'I found one lead; checking again.' }],
                      },
                    },
                  ],
                  functionCalls: [
                    {
                      id: 'read-cron-2',
                      name: 'read_file',
                      args: { file_path: 'b.ts' },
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
                    { content: { parts: [{ text: 'scheduled final' }] } },
                  ],
                },
              },
            ]),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start scheduler' }],
        });

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.objectContaining({
              deliveryId: 'task-tool:1750000000010',
              text: 'scheduled final',
            }),
          );
        });
      });

      it('submits an empty successful scheduled final for skipped reporting', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          enableDurable: vi.fn().mockResolvedValue(undefined),
          start: vi.fn(
            (
              callback: (job: {
                id: string;
                prompt: string;
                lastFiredAt: number;
                delivery: unknown;
              }) => void,
            ) => {
              callback({
                id: 'task-empty',
                prompt: 'scheduled prompt',
                lastFiredAt: 1_750_000_000_011,
                delivery: {
                  kind: 'channel',
                  target: {
                    channelName: 'dingtalk',
                    type: 'chat',
                    id: 'chat-1',
                  },
                },
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start scheduler' }],
        });

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            'qwen/control/channel-delivery',
            expect.objectContaining({
              deliveryId: 'task-empty:1750000000011',
              text: '',
            }),
          );
        });
      });

      it('does not submit delivery when a scheduled prompt fails', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          enableDurable: vi.fn().mockResolvedValue(undefined),
          start: vi.fn(
            (
              callback: (job: {
                id: string;
                prompt: string;
                lastFiredAt: number;
                delivery: unknown;
              }) => void,
            ) => {
              callback({
                id: 'task-error',
                prompt: 'scheduled prompt',
                lastFiredAt: 1_750_000_000_001,
                delivery: {
                  kind: 'channel',
                  target: {
                    channelName: 'dingtalk',
                    type: 'chat',
                    id: 'chat-1',
                  },
                },
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createFailingStream('scheduled failed'));

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start scheduler' }],
        });
        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                content: expect.objectContaining({
                  text: '[cron error] scheduled failed',
                }),
              }),
            }),
          );
        });

        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('does not submit partial delivery when a scheduled prompt is cancelled', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          enableDurable: vi.fn().mockResolvedValue(undefined),
          start: vi.fn(
            (
              callback: (job: {
                id: string;
                prompt: string;
                lastFiredAt: number;
                delivery: unknown;
              }) => void,
            ) => {
              callback({
                id: 'task-cancelled',
                prompt: 'scheduled prompt',
                lastFiredAt: 1_750_000_000_012,
                delivery: {
                  kind: 'channel',
                  target: {
                    channelName: 'dingtalk',
                    type: 'chat',
                    id: 'chat-1',
                  },
                },
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        let rejectStream!: (reason?: unknown) => void;
        const gate = new Promise<never>((_resolve, reject) => {
          rejectStream = reject;
        });
        const scheduledStream = (async function* () {
          yield {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [
                { content: { parts: [{ text: 'partial scheduled answer' }] } },
              ],
            },
          };
          markStarted();
          yield await gate;
        })();
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(scheduledStream);

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start scheduler' }],
        });
        await started;

        const internals = session as unknown as {
          cronAbortController: AbortController | null;
          cronProcessing: boolean;
        };
        internals.cronAbortController?.abort();
        const abortError = new Error('aborted');
        abortError.name = 'AbortError';
        rejectStream(abortError);

        await vi.waitFor(() => {
          expect(internals.cronProcessing).toBe(false);
        });
        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          'qwen/control/channel-delivery',
          expect.anything(),
        );
      });

      it('marks loop wakeup ACP prompts with loop source metadata', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({
                prompt: '/loop check status',
                cronExpr: '@wakeup',
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: '/loop check status' },
              _meta: { source: 'loop' },
            },
          });
        });
      });

      it('expands a loop.md sentinel into the task block and echoes a clean label', async () => {
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-session-'),
        );
        const loopMdPath = path.join(tmpDir, '.qwen', 'loop.md');
        await fs.mkdir(path.dirname(loopMdPath), { recursive: true });
        await fs.writeFile(loopMdPath, '- finish the migration');
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({
                prompt: '<<loop.md-dynamic>>',
                cronExpr: '@wakeup',
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // The client sees a stable RELATIVE label, never the raw sentinel or
          // the absolute path (which would leak the OS username / dir layout).
          await vi.waitFor(() => {
            expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
              sessionId: 'test-session-id',
              update: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'text',
                  text: 'Loop tick — tasks from project loop.md',
                },
                _meta: { source: 'loop' },
              },
            });
          });
          // The absolute loop.md path must not appear in any client echo.
          const echoedTexts = (
            mockClient.sessionUpdate as ReturnType<typeof vi.fn>
          ).mock.calls
            .map((call) => call[0]?.update?.content?.text)
            .filter((text): text is string => typeof text === 'string');
          for (const text of echoedTexts) {
            expect(text).not.toContain(loopMdPath);
          }

          // The model receives the expanded full task block, not the sentinel.
          let block = '';
          await vi.waitFor(() => {
            const cronCall = (
              mockChat.sendMessageStream as ReturnType<typeof vi.fn>
            ).mock.calls.find(
              (c) =>
                Array.isArray(c[1]?.message) &&
                c[1].message.some((p: { text?: string }) =>
                  p.text?.includes('finish the migration'),
                ),
            );
            expect(cronCall).toBeDefined();
            block = (cronCall![1].message as Array<{ text?: string }>)
              .map((p) => p.text ?? '')
              .join('');
          });
          expect(block).toContain('# /loop tick — loop.md tasks from');
          expect(block).toContain('- finish the migration');
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true });
        }
      });

      it('delivers the full block then a SHORT REMINDER on an unchanged second tick', async () => {
        // Two ticks of the same sentinel over unchanged loop.md: tick1 delivers
        // the FULL block (INTRO + task body) and commits it; tick2 sees the
        // unchanged content and delivers the one-line SHORT REMINDER (full:false)
        // — a pure pointer with neither the INTRO nor the body. The client echo
        // still names the source on the reminder (sourceLabel set), so this pins
        // the full:false/labelled-reminder path through BOTH the echo and the
        // model-message paths.
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-reminder-'),
        );
        const loopMdPath = path.join(tmpDir, '.qwen', 'loop.md');
        await fs.mkdir(path.dirname(loopMdPath), { recursive: true });
        await fs.writeFile(loopMdPath, '- finish the migration');
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              // Drained serially against the one persistent resolver, so tick2
              // sees tick1's committed content as unchanged.
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const cronModelTexts = () =>
            (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
              .filter((c) => Array.isArray(c[1]?.message))
              .map((c) =>
                (c[1].message as Array<{ text?: string }>)
                  .map((p) => p.text ?? '')
                  .join(''),
              );

          await vi.waitFor(() => {
            const texts = cronModelTexts();
            // Exactly one FULL delivery (INTRO) and one SHORT REMINDER (preamble).
            const full = texts.filter((t) =>
              t.includes('The user configured a loop-tasks file.'),
            );
            const reminder = texts.filter((t) =>
              t.includes(
                'Work the tasks from the loop.md contents established earlier',
              ),
            );
            expect(full).toHaveLength(1);
            expect(reminder).toHaveLength(1);
            // The reminder is a pointer only: no INTRO and no task body (which
            // the full block already paid into the cached prefix).
            expect(reminder[0]).not.toContain(
              'The user configured a loop-tasks file.',
            );
            expect(reminder[0]).not.toContain('- finish the migration');
          });

          // full:false reminder still resolves a sourceLabel, so its client echo
          // names the source — identical to the full tick's echo (both ticks).
          const labelledEchoes = (
            mockClient.sessionUpdate as ReturnType<typeof vi.fn>
          ).mock.calls.filter(
            (c) =>
              c[0]?.update?.sessionUpdate === 'user_message_chunk' &&
              c[0]?.update?.content?.text ===
                'Loop tick — tasks from project loop.md',
          ).length;
          expect(labelledEchoes).toBe(2);
          await vi.waitFor(() =>
            expect(
              mockChatRecordingService.recordCronPrompt,
            ).toHaveBeenCalledTimes(2),
          );
          expect(
            mockChatRecordingService.recordCronPrompt.mock.calls[1],
          ).toEqual([
            [
              {
                text: expect.stringContaining(
                  'Work the tasks from the loop.md contents established earlier',
                ),
              },
            ],
            'Loop tick — tasks from project loop.md',
          ]);
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true });
        }
      });

      it('rebuilds the loop.md resolver when the working dir changes between ticks', async () => {
        // /cd mid-session: the resolver is cached per project root, so a working-
        // dir change must rebuild it for the NEW root. Two ticks of the same
        // sentinel — the first resolves the OLD root's loop.md; getWorkingDir then
        // flips and the second must resolve the NEW root's loop.md (a fresh
        // resolver → full delivery), never re-serving the OLD root's content.
        // Mutation check: drop the `loopTickResolverRoot !== root` rebuild guard
        // and tick2 reuses the OLD resolver — the NEW content never reaches the
        // model (the unchanged OLD content is re-served as a short reminder).
        const oldDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loop-md-old-'));
        const newDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loop-md-new-'));
        await fs.mkdir(path.join(oldDir, '.qwen'), { recursive: true });
        await fs.mkdir(path.join(newDir, '.qwen'), { recursive: true });
        await fs.writeFile(
          path.join(oldDir, '.qwen', 'loop.md'),
          '- task from OLD root',
        );
        await fs.writeFile(
          path.join(newDir, '.qwen', 'loop.md'),
          '- task from NEW root',
        );

        let currentRoot = oldDir;
        mockConfig.getWorkingDir = vi.fn(() => currentRoot);

        let fire:
          | ((job: { prompt: string; cronExpr?: string }) => void)
          | undefined;
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          enableDurable: vi.fn().mockResolvedValue(undefined),
          // Capture the fire callback so the test can drive ticks one at a time,
          // flipping the working dir in between.
          start: vi.fn(
            (cb: (job: { prompt: string; cronExpr?: string }) => void) => {
              fire = cb;
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          // Bootstraps the scheduler and captures `fire`; no tick fires yet.
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });
          await vi.waitFor(() => expect(fire).toBeDefined());

          const cronModelTexts = () =>
            (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
              .filter((c) => Array.isArray(c[1]?.message))
              .map((c) =>
                (c[1].message as Array<{ text?: string }>)
                  .map((p) => p.text ?? '')
                  .join(''),
              );

          // Tick 1 resolves against the OLD root. Waiting for its content in the
          // model proves the resolve consumed oldDir before we flip (race-free:
          // the model send is downstream of the resolve).
          fire!({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
          await vi.waitFor(() => {
            expect(
              cronModelTexts().some((t) => t.includes('task from OLD root')),
            ).toBe(true);
          });

          // /cd: the resolver must rebuild for the new root on the next tick.
          currentRoot = newDir;

          // Tick 2 must resolve the NEW root's loop.md (fresh resolver → full).
          fire!({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
          await vi.waitFor(() => {
            expect(
              cronModelTexts().some((t) => t.includes('task from NEW root')),
            ).toBe(true);
          });

          // The NEW-root tick carries ONLY the new root's tasks — the old root's
          // content is not re-resolved after the dir change.
          const newMsg = cronModelTexts().find((t) =>
            t.includes('task from NEW root'),
          )!;
          expect(newMsg).not.toContain('task from OLD root');
        } finally {
          await fs.rm(oldDir, { recursive: true, force: true });
          await fs.rm(newDir, { recursive: true, force: true });
        }
      });

      it('does not expand the project loop.md sentinel in an untrusted folder', async () => {
        // An untrusted folder's repo-controlled .qwen/loop.md must not be read
        // and fed to the model. With no user-owned ~/.qwen/loop.md the tick is
        // absent, which converges on the autonomous preamble — and the repo task
        // block still never reaches the model.
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-untrusted-'),
        );
        const fakeHome = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-home-'),
        );
        const loopMdPath = path.join(tmpDir, '.qwen', 'loop.md');
        await fs.mkdir(path.dirname(loopMdPath), { recursive: true });
        await fs.writeFile(loopMdPath, '- finish the migration');
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);
        mockConfig.isTrustedFolder = vi.fn().mockReturnValue(false);
        // Point os.homedir() at an empty fake home (libuv reads HOME/USERPROFILE)
        // so there is no user-owned loop.md and the tick is deterministically
        // absent — the module export can't be spied under ESM.
        const restoreHome = setFakeHome(fakeHome);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({
                prompt: '<<loop.md-dynamic>>',
                cronExpr: '@wakeup',
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // The client sees the autonomous label, never the repo file's path.
          await vi.waitFor(() => {
            expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
              sessionId: 'test-session-id',
              update: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'text',
                  text: 'Autonomous loop tick',
                },
                _meta: { source: 'loop' },
              },
            });
          });

          const sentToModel = () =>
            (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
              .flatMap((c) =>
                Array.isArray(c[1]?.message) ? c[1].message : [],
              )
              .map((p: { text?: string }) => p.text ?? '')
              .join('');
          await vi.waitFor(() => {
            expect(sentToModel()).toContain('# /loop tick — loop.md absent');
          });
          // Absent converged on the autonomous preamble; the repo-controlled task
          // block still never reaches the model.
          expect(sentToModel()).toContain('# Autonomous loop check');
          expect(sentToModel()).not.toContain('finish the migration');
        } finally {
          restoreHome();
          await fs.rm(tmpDir, { recursive: true, force: true });
          await fs.rm(fakeHome, { recursive: true, force: true });
        }
      });

      it('expands a bare-/loop autonomous sentinel into the preamble with an Autonomous loop tick echo', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({
                prompt: '<<autonomous-loop-dynamic>>',
                cronExpr: '@wakeup',
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        // The client sees a stable autonomous label, never the raw sentinel.
        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'Autonomous loop tick' },
              _meta: { source: 'loop' },
            },
          });
        });

        // The model receives the full autonomous preamble + the dynamic tick.
        const sentToModel = () =>
          (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
            .flatMap((c) => (Array.isArray(c[1]?.message) ? c[1].message : []))
            .map((p: { text?: string }) => p.text ?? '')
            .join('');
        await vi.waitFor(() => {
          expect(sentToModel()).toContain('# Autonomous loop check');
        });
        expect(sentToModel()).toContain(
          '# Autonomous loop tick (dynamic pacing)',
        );
      });

      it('skips missed bare-/loop autonomous sentinels', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: {
                prompt: string;
                cronExpr?: string;
                missed?: boolean;
              }) => void,
            ) => {
              callback({
                prompt: '<<autonomous-loop-dynamic>>',
                cronExpr: '@wakeup',
                missed: true,
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
        const sentToModel = (
          mockChat.sendMessageStream as ReturnType<typeof vi.fn>
        ).mock.calls
          .flatMap((c) => (Array.isArray(c[1]?.message) ? c[1].message : []))
          .map((p: { text?: string }) => p.text ?? '')
          .join('');
        expect(sentToModel).not.toContain('# Autonomous loop check');
        expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'Autonomous loop tick' },
            _meta: { source: 'loop' },
          },
        });
      });

      it('keeps the home confinement root non-empty when os.homedir() is empty (no QWEN_HOME)', () => {
        // Minimal containers with no HOME make os.homedir() === ''. With QWEN_HOME
        // unset the home confinement root must NOT collapse to '': isWithin('',
        // anyPath) is trivially true, so an empty root lets a home
        // `~/.qwen/loop.md` symlink resolve anywhere and bypass the confinement.
        // The guard falls back to the parent of the global qwen dir
        // (Storage.getGlobalQwenDir(), itself empty-home-safe), which is the
        // homeQwenDir Session passes to the resolver.
        const homeQwenDir = path.join(os.tmpdir(), '.qwen');

        const roots = resolveHomeLoopResolverRoots({
          homeDir: '',
          homeQwenDir,
          qwenHome: '',
        });

        // Without the `|| path.dirname(homeQwenDir)` guard this would be ''
        // (os.homedir()); the guard makes it the non-empty parent of the
        // empty-home-safe global qwen dir.
        expect(roots.homeConfineRoot).not.toBe('');
        expect(roots.homeConfineRoot).toBe(path.dirname(homeQwenDir));
        expect(roots.homeQwenDir).toBe(homeQwenDir);
      });

      it('confines the home loop resolver within QWEN_HOME when set', () => {
        const homeQwenDir = path.join(os.tmpdir(), '.qwen-home');

        const roots = resolveHomeLoopResolverRoots({
          homeDir: path.join(os.tmpdir(), 'real-home'),
          homeQwenDir,
          qwenHome: homeQwenDir,
        });

        expect(roots.homeConfineRoot).toBe(homeQwenDir);
        expect(roots.homeQwenDir).toBe(homeQwenDir);
      });

      it('reads the home loop.md from QWEN_HOME, not the real ~/.qwen', async () => {
        // The home/global candidate must honor QWEN_HOME (the relocated global
        // dir) instead of always reading the real OS home. Point QWEN_HOME at a
        // dir holding loop.md, leave the project dir and fake $HOME empty, and
        // confirm the relocated file's block reaches the model.
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-qwenhome-proj-'),
        );
        const fakeHome = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-qwenhome-home-'),
        );
        const qwenHome = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-qwenhome-dir-'),
        );
        await fs.writeFile(
          path.join(qwenHome, 'loop.md'),
          '- relocated home task',
        );
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);
        const restoreHome = setFakeHome(fakeHome);
        const prevQwenHome = process.env['QWEN_HOME'];
        process.env['QWEN_HOME'] = qwenHome;

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // Echo names the home source (sourceLabel='home loop.md'), proving the
          // home candidate resolved from QWEN_HOME rather than the empty $HOME.
          await vi.waitFor(() => {
            expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
              sessionId: 'test-session-id',
              update: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'text',
                  text: 'Loop tick — tasks from home loop.md',
                },
                // `*/5 * * * *` is a recurring cron (not an @wakeup), so the
                // echo carries source 'cron' (see job.cronExpr mapping).
                _meta: { source: 'cron' },
              },
            });
          });

          const sentToModel = () =>
            (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
              .flatMap((c) =>
                Array.isArray(c[1]?.message) ? c[1].message : [],
              )
              .map((p: { text?: string }) => p.text ?? '')
              .join('');
          await vi.waitFor(() => {
            expect(sentToModel()).toContain('- relocated home task');
          });
        } finally {
          restoreHome();
          if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
          else process.env['QWEN_HOME'] = prevQwenHome;
          await fs.rm(tmpDir, { recursive: true, force: true });
          await fs.rm(fakeHome, { recursive: true, force: true });
          await fs.rm(qwenHome, { recursive: true, force: true });
        }
      });

      it('propagates a sentinel resolve() error (EACCES) without leaking the absolute path to the client', async () => {
        // #executeCronPrompt: when resolve() throws (e.g. EACCES on
        // .qwen/loop.md) it logs a loop.md-specific warn and RE-THROWS into the
        // cron catch. Regression guard: the failure must PROPAGATE (surface as a
        // cron error, never degrade to a default/normal tick sent to the model)
        // and the loop.md-tagged warn must fire so a resolution failure stays
        // distinguishable from a model-call failure in logs.
        //
        // Security guard: the raw fs error message embeds the ABSOLUTE loop.md
        // path (OS username + dir layout). The cron catch forwards error.message
        // verbatim to the client via emitAgentMessage, so the re-thrown error's
        // message must be SANITIZED — relative label + errno code only, never the
        // absolute path. The full detail stays in the LOCAL debug warn.
        debugLoggerWarnSpy.mockClear();
        const absoluteLoopMdPath = '/home/alice/project/.qwen/loop.md';
        const eacces = Object.assign(
          new Error(`EACCES: permission denied, open '${absoluteLoopMdPath}'`),
          { code: 'EACCES' },
        );
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eacces);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // The loop.md-specific warn fired, tagged with the sentinel mode and
          // the EACCES code (proving the failure was logged as a resolution
          // failure, not a generic model error). The raw error — whose message
          // carries the absolute path — is passed as the second arg so the full
          // detail is kept in this LOCAL log (debug logs are never sent to the
          // client).
          await vi.waitFor(() => {
            expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
              'loop.md sentinel resolution failed (mode=cron, code=EACCES) — check .qwen/loop.md permissions/IO',
              eacces,
            );
          });

          // The error PROPAGATED to the cron catch and surfaced to the client,
          // but SANITIZED: the emitted message names the relative candidate
          // labels + errno code and NEVER the raw absolute loop.md path.
          const sessionUpdateMock = mockClient.sessionUpdate as ReturnType<
            typeof vi.fn
          >;
          const cronErrorTexts = () =>
            sessionUpdateMock.mock.calls
              .map(
                (call) =>
                  (
                    call[0] as {
                      update?: {
                        sessionUpdate?: string;
                        content?: { text?: string };
                      };
                    }
                  ).update,
              )
              .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
              .map((u) => u?.content?.text ?? '')
              .filter((text) => text.includes('[cron error]'));
          await vi.waitFor(() =>
            expect(cronErrorTexts().length).toBeGreaterThan(0),
          );
          for (const text of cronErrorTexts()) {
            // Relative label + errno code present...
            expect(text).toContain('EACCES');
            expect(text).toContain('.qwen/loop.md (project)');
            // ...and NO absolute path leaked to the client/API.
            expect(text).not.toContain(absoluteLoopMdPath);
            expect(text).not.toContain('/home/alice');
          }

          // It was NOT swallowed into a normal tick: resolve() threw before any
          // model send, so neither an expanded `# /loop tick` block nor the raw
          // sentinel ever reached the model (the model is only sent the user
          // prompt, never a degraded default tick).
          const sentToModel = () =>
            (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
              .flatMap((c) =>
                Array.isArray(c[1]?.message) ? c[1].message : [],
              )
              .map((p: { text?: string }) => p.text ?? '')
              .join('');
          expect(sentToModel()).not.toContain('# /loop tick');
          expect(sentToModel()).not.toContain('<<loop.md>>');
        } finally {
          resolveSpy.mockRestore();
        }
      });

      it('names the QWEN_HOME-aware home path in the sanitized resolve error, not a hardcoded ~/.qwen', async () => {
        // Regression: the sanitized resolve-error hardcoded `~/.qwen/loop.md
        // (home)`, but the resolver's home candidate is QWEN_HOME-aware. With
        // QWEN_HOME relocated OUTSIDE $HOME, the error reuses homeLoopLabel(),
        // which names it via the literal `$QWEN_HOME/loop.md` — leak-safe (never
        // the resolved absolute global dir, nor the absolute project path).
        debugLoggerWarnSpy.mockClear();
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-err-proj-'),
        );
        const fakeHome = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-err-home-'),
        );
        const qwenHome = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-err-qwenhome-'),
        );
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);
        const restoreHome = setFakeHome(fakeHome);
        const prevQwenHome = process.env['QWEN_HOME'];
        process.env['QWEN_HOME'] = qwenHome;
        // qwenHome is under os.tmpdir() (not the OS home), so tildeifyPath is a
        // no-op there. The label is MODEL/client-facing, so it must read as the
        // literal `$QWEN_HOME/loop.md`, never the resolved absolute path.
        const expectedHomeLabel = `$QWEN_HOME/loop.md (home)`;

        const eacces = Object.assign(
          new Error(
            `EACCES: permission denied, open '${path.join(tmpDir, '.qwen', 'loop.md')}'`,
          ),
          { code: 'EACCES' },
        );
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eacces);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const sessionUpdateMock = mockClient.sessionUpdate as ReturnType<
            typeof vi.fn
          >;
          const cronErrorTexts = () =>
            sessionUpdateMock.mock.calls
              .map(
                (call) =>
                  (
                    call[0] as {
                      update?: {
                        sessionUpdate?: string;
                        content?: { text?: string };
                      };
                    }
                  ).update,
              )
              .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
              .map((u) => u?.content?.text ?? '')
              .filter((text) => text.includes('[cron error]'));
          await vi.waitFor(() =>
            expect(cronErrorTexts().length).toBeGreaterThan(0),
          );
          for (const text of cronErrorTexts()) {
            // The QWEN_HOME-aware home path is named...
            expect(text).toContain(expectedHomeLabel);
            expect(text).toContain('.qwen/loop.md (project)');
            // ...and the old hardcoded label is gone.
            expect(text).not.toContain('~/.qwen/loop.md');
            // Still leak-safe: neither the absolute project path nor the
            // resolved $QWEN_HOME global dir reaches the client/API.
            expect(text).not.toContain(path.join(tmpDir, '.qwen', 'loop.md'));
            expect(text).not.toContain(path.join(qwenHome, 'loop.md'));
          }
        } finally {
          resolveSpy.mockRestore();
          restoreHome();
          if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
          else process.env['QWEN_HOME'] = prevQwenHome;
          await fs.rm(tmpDir, { recursive: true, force: true });
          await fs.rm(fakeHome, { recursive: true, force: true });
          await fs.rm(qwenHome, { recursive: true, force: true });
        }
      });

      it('omits the project candidate from the sanitized resolve error in an untrusted folder', async () => {
        // An untrusted folder never reads `.qwen/loop.md` (the resolver gets
        // allowProjectFile=false), so the sanitized error must NOT claim the
        // project candidate was checked — it would be a lie. It still names the
        // QWEN_HOME-aware home candidate (the only one actually probed) and the
        // errno code, and stays leak-safe. Mutation guard: hardcoding
        // `.qwen/loop.md (project)` back into the throw re-introduces the false
        // claim and fails this test.
        debugLoggerWarnSpy.mockClear();
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-untrusted-err-'),
        );
        const fakeHome = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-untrusted-home-'),
        );
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);
        mockConfig.isTrustedFolder = vi.fn().mockReturnValue(false);
        const restoreHome = setFakeHome(fakeHome);

        const absoluteLoopMdPath = path.join(tmpDir, '.qwen', 'loop.md');
        const eacces = Object.assign(
          new Error(`EACCES: permission denied, open '${absoluteLoopMdPath}'`),
          { code: 'EACCES' },
        );
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eacces);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const sessionUpdateMock = mockClient.sessionUpdate as ReturnType<
            typeof vi.fn
          >;
          const cronErrorTexts = () =>
            sessionUpdateMock.mock.calls
              .map(
                (call) =>
                  (
                    call[0] as {
                      update?: {
                        sessionUpdate?: string;
                        content?: { text?: string };
                      };
                    }
                  ).update,
              )
              .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
              .map((u) => u?.content?.text ?? '')
              .filter((text) => text.includes('[cron error]'));
          await vi.waitFor(() =>
            expect(cronErrorTexts().length).toBeGreaterThan(0),
          );
          for (const text of cronErrorTexts()) {
            // The home candidate and errno code are named...
            expect(text).toContain('EACCES');
            expect(text).toContain('(home)');
            // ...but the never-read project candidate is omitted entirely.
            expect(text).not.toContain('(project)');
            // ...and the absolute path is still never leaked to the client/API.
            expect(text).not.toContain(absoluteLoopMdPath);
          }
        } finally {
          resolveSpy.mockRestore();
          restoreHome();
          await fs.rm(tmpDir, { recursive: true, force: true });
          await fs.rm(fakeHome, { recursive: true, force: true });
        }
      });

      it('threads one captured folder-trust into both the resolve probe and the sanitized error', async () => {
        // FIX 3: isTrustedFolder() can flip mid-tick (IDE workspace-trust
        // update). Capturing it ONCE and threading it to BOTH resolve() and the
        // error's absentLocations() keeps the sanitized error naming the SAME
        // candidate set that was probed. Assert the trust handed to resolve() is
        // identical to the one handed to absentLocations(). Mutation guard:
        // reverting to two separate isTrustedFolder() reads drops the resolve()
        // trust arg (undefined), so the two no longer match.
        debugLoggerWarnSpy.mockClear();
        const eacces = Object.assign(
          new Error("EACCES: permission denied, open '/home/x/.qwen/loop.md'"),
          { code: 'EACCES' },
        );
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eacces);
        const absentSpy = vi.spyOn(
          core.LoopTickResolver.prototype,
          'absentLocations',
        );
        mockConfig.isTrustedFolder = vi.fn().mockReturnValue(true);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalled());
          await vi.waitFor(() => expect(absentSpy).toHaveBeenCalled());
          // resolve() was probed with the captured trust as its 2nd arg, and the
          // error's absentLocations() got the SAME value — one capture, both
          // paths agree.
          const probedTrust = resolveSpy.mock.calls[0][1];
          const erroredTrust = absentSpy.mock.calls[0][0];
          expect(probedTrust).toBe(true);
          expect(erroredTrust).toBe(true);
          expect(probedTrust).toBe(erroredTrust);
        } finally {
          resolveSpy.mockRestore();
          absentSpy.mockRestore();
        }
      });

      it('keeps a dynamic loop alive on a transient resolve error (no throw, re-arm tick)', async () => {
        // FIX 4: a `dynamic` loop is re-armed only by the model at end-of-turn,
        // and the firing wakeup was already consumed. A transient, non-whitelisted
        // resolve error (EIO) must NOT throw (no turn → no re-arm → silent death)
        // — it degrades to a no-op tick that mirrors the absent path AND carries
        // the dynamic re-arm instruction, so the model re-arms and the loop
        // survives. Mutation guard: drop the `dynamic` branch (always throw) and a
        // `[loop error]` surfaces while no tick reaches the model.
        debugLoggerDebugSpy.mockClear();
        debugLoggerWarnSpy.mockClear();
        const eio = Object.assign(new Error('EIO: i/o error, read'), {
          code: 'EIO',
        });
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eio);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md-dynamic>>', cronExpr: '@wakeup' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        const sentToModel = () =>
          (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
            .flatMap((c) => (Array.isArray(c[1]?.message) ? c[1].message : []))
            .map((p: { text?: string }) => p.text ?? '')
            .join('');
        const errorEchoes = () =>
          (mockClient.sessionUpdate as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => call[0]?.update)
            .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
            .map((u) => u?.content?.text ?? '')
            .filter((text: string) => text.includes('error]'));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // The degraded no-op tick reached the model (the turn ran → no throw).
          await vi.waitFor(() => {
            expect(sentToModel()).toContain(
              '# /loop tick — loop.md unavailable (dynamic pacing)',
            );
          });
          // It carries the dynamic re-arm instruction (the literal sentinel) and
          // the errno note, so the loop continues.
          expect(sentToModel()).toContain('<<loop.md-dynamic>>');
          expect(sentToModel()).toContain('could not be read this tick (EIO)');
          // The CLIENT echo distinguishes a transient read failure (file present,
          // unreadable this tick) from a genuinely-absent file: it must say
          // "temporarily unavailable", never the misleading "not present".
          // Mutation guard: drop the transientError flag/echo branch and the echo
          // regresses to "not present", failing both assertions below.
          const loopEchoes = (
            mockClient.sessionUpdate as ReturnType<typeof vi.fn>
          ).mock.calls
            .map((call) => call[0]?.update)
            .filter((u) => u?.sessionUpdate === 'user_message_chunk')
            .map((u) => u?.content?.text ?? '');
          expect(loopEchoes).toContain(
            'Loop tick — loop.md temporarily unavailable',
          );
          expect(loopEchoes).not.toContain('Loop tick — loop.md not present');
          // It did NOT surface as a loop/cron error (the loop did not die).
          expect(errorEchoes()).toHaveLength(0);
          // The real errno is still recorded in the LOCAL debug warn.
          expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
            'loop.md sentinel resolution failed (mode=dynamic, code=EIO) — check .qwen/loop.md permissions/IO',
            eio,
          );
          expect(debugLoggerDebugSpy).toHaveBeenCalledWith(
            expect.stringContaining('delivery=transient-error'),
          );
        } finally {
          resolveSpy.mockRestore();
        }
      });

      it('still throws on a transient resolve error for a cron loop (no degraded tick)', async () => {
        // The cron counterpart to the dynamic-survival path: cron re-fires on its
        // own next interval, so a transient resolve error STILL propagates
        // (sanitized) rather than degrading to a model tick. Mutation guard:
        // widening the dynamic no-throw branch to cron would send a `# /loop tick`
        // block instead of surfacing the error.
        debugLoggerWarnSpy.mockClear();
        const eio = Object.assign(new Error('EIO: i/o error, read'), {
          code: 'EIO',
        });
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eio);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const cronErrorTexts = () =>
            (mockClient.sessionUpdate as ReturnType<typeof vi.fn>).mock.calls
              .map((call) => call[0]?.update)
              .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
              .map((u) => u?.content?.text ?? '')
              .filter((text: string) => text.includes('[cron error]'));
          await vi.waitFor(() =>
            expect(cronErrorTexts().length).toBeGreaterThan(0),
          );
          // Sanitized error carries the errno; no degraded loop tick was sent.
          for (const text of cronErrorTexts()) {
            expect(text).toContain('EIO');
          }
          const sentToModel = () =>
            (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
              .flatMap((c) =>
                Array.isArray(c[1]?.message) ? c[1].message : [],
              )
              .map((p: { text?: string }) => p.text ?? '')
              .join('');
          expect(sentToModel()).not.toContain('# /loop tick');
        } finally {
          resolveSpy.mockRestore();
        }
      });

      it('keeps a dynamic loop alive on a transient EACCES resolve error', async () => {
        // EACCES is in TRANSIENT_FS_CODES, so a `dynamic` loop degrades to a
        // no-op re-arm tick (same survival as the EIO case) rather than dying.
        debugLoggerWarnSpy.mockClear();
        const eacces = Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eacces);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md-dynamic>>', cronExpr: '@wakeup' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        const sentToModel = () =>
          (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
            .flatMap((c) => (Array.isArray(c[1]?.message) ? c[1].message : []))
            .map((p: { text?: string }) => p.text ?? '')
            .join('');
        const errorEchoes = () =>
          (mockClient.sessionUpdate as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => call[0]?.update)
            .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
            .map((u) => u?.content?.text ?? '')
            .filter((text: string) => text.includes('error]'));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // The degraded no-op tick reached the model (the turn ran → no throw),
          // carrying the dynamic re-arm sentinel and the EACCES errno note.
          await vi.waitFor(() => {
            expect(sentToModel()).toContain(
              '# /loop tick — loop.md unavailable (dynamic pacing)',
            );
          });
          expect(sentToModel()).toContain('<<loop.md-dynamic>>');
          expect(sentToModel()).toContain(
            'could not be read this tick (EACCES)',
          );
          // The loop did NOT surface an error (it survived).
          expect(errorEchoes()).toHaveLength(0);
          expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
            'loop.md sentinel resolution failed (mode=dynamic, code=EACCES) — check .qwen/loop.md permissions/IO',
            eacces,
          );
        } finally {
          resolveSpy.mockRestore();
        }
      });

      it('keeps a dynamic loop alive on a transient EISDIR resolve error', async () => {
        // EISDIR is in TRANSIENT_FS_CODES (the lstat→open TOCTOU race: the path is
        // swapped to a directory between the pre-open lstat and fs.open). A
        // `dynamic` loop must degrade to a no-op re-arm tick — same survival as the
        // EACCES/EIO cases — instead of dying. Mutation guard: drop EISDIR from the
        // set and this throw falls through to the sanitized `[loop error]` re-throw.
        debugLoggerWarnSpy.mockClear();
        const eisdir = Object.assign(
          new Error('EISDIR: illegal operation on a directory, read'),
          { code: 'EISDIR' },
        );
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eisdir);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md-dynamic>>', cronExpr: '@wakeup' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        const sentToModel = () =>
          (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
            .flatMap((c) => (Array.isArray(c[1]?.message) ? c[1].message : []))
            .map((p: { text?: string }) => p.text ?? '')
            .join('');
        const errorEchoes = () =>
          (mockClient.sessionUpdate as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => call[0]?.update)
            .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
            .map((u) => u?.content?.text ?? '')
            .filter((text: string) => text.includes('error]'));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // The degraded no-op tick reached the model (the turn ran → no throw),
          // carrying the dynamic re-arm sentinel and the EISDIR errno note.
          await vi.waitFor(() => {
            expect(sentToModel()).toContain(
              '# /loop tick — loop.md unavailable (dynamic pacing)',
            );
          });
          expect(sentToModel()).toContain('<<loop.md-dynamic>>');
          expect(sentToModel()).toContain(
            'could not be read this tick (EISDIR)',
          );
          // The loop did NOT surface an error (it survived).
          expect(errorEchoes()).toHaveLength(0);
          expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
            'loop.md sentinel resolution failed (mode=dynamic, code=EISDIR) — check .qwen/loop.md permissions/IO',
            eisdir,
          );
        } finally {
          resolveSpy.mockRestore();
        }
      });

      it('keeps a dynamic loop alive on a transient ENOTDIR resolve error', async () => {
        // ENOTDIR is the sibling TOCTOU code (a path component swapped to a
        // non-directory between the lstat and fs.open). Like EISDIR it must degrade
        // a `dynamic` loop to a no-op re-arm tick rather than killing it.
        debugLoggerWarnSpy.mockClear();
        const enotdir = Object.assign(
          new Error('ENOTDIR: not a directory, open'),
          { code: 'ENOTDIR' },
        );
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(enotdir);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md-dynamic>>', cronExpr: '@wakeup' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        const sentToModel = () =>
          (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
            .flatMap((c) => (Array.isArray(c[1]?.message) ? c[1].message : []))
            .map((p: { text?: string }) => p.text ?? '')
            .join('');
        const errorEchoes = () =>
          (mockClient.sessionUpdate as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => call[0]?.update)
            .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
            .map((u) => u?.content?.text ?? '')
            .filter((text: string) => text.includes('error]'));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          await vi.waitFor(() => {
            expect(sentToModel()).toContain(
              '# /loop tick — loop.md unavailable (dynamic pacing)',
            );
          });
          expect(sentToModel()).toContain('<<loop.md-dynamic>>');
          expect(sentToModel()).toContain(
            'could not be read this tick (ENOTDIR)',
          );
          expect(errorEchoes()).toHaveLength(0);
          expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
            'loop.md sentinel resolution failed (mode=dynamic, code=ENOTDIR) — check .qwen/loop.md permissions/IO',
            enotdir,
          );
        } finally {
          resolveSpy.mockRestore();
        }
      });

      it('re-throws (does NOT degrade) a dynamic loop on a NON-fs resolve error', async () => {
        // The gate's reason for existing: a non-transient error (a TypeError /
        // programming bug → code 'unknown') is NOT in TRANSIENT_FS_CODES, so the
        // `dynamic` branch must NOT degrade to an infinite silent no-op cycle. It
        // falls through to the sanitized throw so the real bug surfaces.
        // Mutation guard: drop the `&& TRANSIENT_FS_CODES.includes(code)` gate and
        // 'unknown' degrades — a `# /loop tick` reaches the model and no
        // `[loop error]` surfaces, failing both assertions below.
        debugLoggerWarnSpy.mockClear();
        const bug = new TypeError(
          "Cannot read properties of undefined (reading 'x')",
        );
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(bug);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md-dynamic>>', cronExpr: '@wakeup' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        const loopErrorTexts = () =>
          (mockClient.sessionUpdate as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => call[0]?.update)
            .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
            .map((u) => u?.content?.text ?? '')
            .filter((text: string) => text.includes('[loop error]'));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // The unexpected error surfaced (the loop did NOT silently degrade).
          await vi.waitFor(() =>
            expect(loopErrorTexts().length).toBeGreaterThan(0),
          );
          for (const text of loopErrorTexts()) {
            // Sanitized: carries the 'unknown' errno, not the raw TypeError text.
            expect(text).toContain('loop.md resolution failed (unknown)');
            expect(text).not.toContain('Cannot read properties');
          }
          // No degraded tick was ever sent to the model.
          const sentToModel = () =>
            (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
              .flatMap((c) =>
                Array.isArray(c[1]?.message) ? c[1].message : [],
              )
              .map((p: { text?: string }) => p.text ?? '')
              .join('');
          expect(sentToModel()).not.toContain('# /loop tick');
          // The real (unsanitized) bug is still recorded in the LOCAL debug warn.
          expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
            'loop.md sentinel resolution failed (mode=dynamic, code=unknown) — check .qwen/loop.md permissions/IO',
            bug,
          );
        } finally {
          resolveSpy.mockRestore();
        }
      });

      it('still throws on a transient EACCES resolve error for a cron loop', async () => {
        // The cron counterpart: cron re-fires on its own next interval, so even a
        // known-transient EACCES STILL propagates (sanitized) rather than degrading.
        debugLoggerWarnSpy.mockClear();
        const eacces = Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
        const resolveSpy = vi
          .spyOn(core.LoopTickResolver.prototype, 'resolve')
          .mockRejectedValue(eacces);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const cronErrorTexts = () =>
            (mockClient.sessionUpdate as ReturnType<typeof vi.fn>).mock.calls
              .map((call) => call[0]?.update)
              .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
              .map((u) => u?.content?.text ?? '')
              .filter((text: string) => text.includes('[cron error]'));
          await vi.waitFor(() =>
            expect(cronErrorTexts().length).toBeGreaterThan(0),
          );
          for (const text of cronErrorTexts()) {
            expect(text).toContain('EACCES');
          }
          const sentToModel = () =>
            (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
              .flatMap((c) =>
                Array.isArray(c[1]?.message) ? c[1].message : [],
              )
              .map((p: { text?: string }) => p.text ?? '')
              .join('');
          expect(sentToModel()).not.toContain('# /loop tick');
        } finally {
          resolveSpy.mockRestore();
        }
      });

      it('echoes the autonomous label when a sentinel fires with no loop.md present', async () => {
        // A sentinel fires but no project or home loop.md exists, so the absent
        // tick converges on the autonomous preamble with an autonomous echo.
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-absent-'),
        );
        const fakeHome = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-home-'),
        );
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);
        const restoreHome = setFakeHome(fakeHome);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          await vi.waitFor(() => {
            expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
              sessionId: 'test-session-id',
              update: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'text',
                  text: 'Autonomous loop tick',
                },
                _meta: { source: 'cron' },
              },
            });
          });
          await vi.waitFor(() => {
            expect(
              mockChatRecordingService.recordCronPrompt,
            ).toHaveBeenCalledWith(
              [
                {
                  text: expect.stringContaining('# Autonomous loop check'),
                },
              ],
              'Autonomous loop tick',
            );
          });
        } finally {
          restoreHome();
          await fs.rm(tmpDir, { recursive: true, force: true });
          await fs.rm(fakeHome, { recursive: true, force: true });
        }
      });

      it('persists a non-sentinel cron prompt and keeps the session interactive', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({
                prompt: 'do the normal cron thing',
                cronExpr: '0 * * * *',
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'do the normal cron thing' },
              _meta: { source: 'cron' },
            },
          });
        });

        const sentToModel = () =>
          (mockChat.sendMessageStream as ReturnType<typeof vi.fn>).mock.calls
            .flatMap((c) => (Array.isArray(c[1]?.message) ? c[1].message : []))
            .map((p: { text?: string }) => p.text ?? '')
            .join('');
        await vi.waitFor(() => {
          expect(sentToModel()).toContain('do the normal cron thing');
        });
        expect(sentToModel()).not.toContain('# /loop tick');
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledWith(
          [{ text: 'do the normal cron thing' }],
          'do the normal cron thing',
        );
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledTimes(
          1,
        );
        expect(
          mockChatRecordingService.recordUserMessage,
        ).not.toHaveBeenCalledWith('do the normal cron thing');
        await vi.waitFor(() =>
          expect(
            (session as unknown as { cronProcessing: boolean }).cronProcessing,
          ).toBe(false),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'follow-up' }],
        });

        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          'follow-up',
          undefined,
          undefined,
          expect.stringContaining('test-session-id########'),
          undefined,
        );
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledTimes(
          1,
        );
      });

      it('re-expands the full loop.md block after an auto-compaction resets the resolver cache', async () => {
        // LoopTickResolver.resetCache() is unit-tested in isolation; this pins
        // the Session-level wiring: an auto-compaction in the send path
        // (#sendMessageStreamWithAutoCompression) must reset the resolver so the
        // next unchanged tick re-delivers the FULL block (a short reminder would
        // point back to a task block compaction just evicted from context).
        //
        // Three unchanged ticks: tick1 full (committed), tick2 would normally be
        // a short reminder but COMPACTS mid-send, tick3 re-expands FULL purely
        // because tick2's compaction reset the cache. The INTRO line therefore
        // appears in exactly the two full deliveries (tick1 + tick3); without
        // the reset it would appear only once.
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-compact-'),
        );
        const loopMdPath = path.join(tmpDir, '.qwen', 'loop.md');
        await fs.mkdir(path.dirname(loopMdPath), { recursive: true });
        await fs.writeFile(loopMdPath, '- stable task list');
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);

        // Compress on the SECOND cron tick only — keyed on the cron promptId so
        // the user 'hello' prompt's compression check stays a no-op.
        let cronCompressions = 0;
        mockLlmClient.tryCompressChat = vi
          .fn()
          .mockImplementation(async (promptId: string) => {
            const isCron = String(promptId).includes('cron');
            if (isCron) cronCompressions++;
            const compressed = isCron && cronCompressions === 2;
            return {
              originalTokenCount: 100,
              newTokenCount: 50,
              compressionStatus: compressed
                ? core.CompressionStatus.COMPRESSED
                : core.CompressionStatus.NOOP,
            };
          });

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              // Three ticks of the same sentinel; the cron queue drains them
              // serially against the one persistent resolver.
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(() => Promise.resolve(createEmptyStream()));

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const fullDeliveries = () =>
            (
              mockChat.sendMessageStream as ReturnType<typeof vi.fn>
            ).mock.calls.filter((c) =>
              (Array.isArray(c[1]?.message) ? c[1].message : [])
                .map((p: { text?: string }) => p.text ?? '')
                .join('')
                .includes('The user configured a loop-tasks file.'),
            ).length;

          // tick1 + tick3 re-expand; tick2 is the (compacting) short reminder.
          await vi.waitFor(() => {
            expect(fullDeliveries()).toBe(2);
          });
          // The compaction actually fired on a cron tick (sanity-check the setup).
          expect(cronCompressions).toBeGreaterThanOrEqual(2);
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true });
        }
      });

      it('re-expands the full loop.md block after notes compaction occurs inside the model stream', async () => {
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'loop-md-compact-'),
        );
        const loopMdPath = path.join(tmpDir, '.qwen', 'loop.md');
        await fs.mkdir(path.dirname(loopMdPath), { recursive: true });
        await fs.writeFile(loopMdPath, '- stable task list');
        mockConfig.getWorkingDir = vi.fn().mockReturnValue(tmpDir);

        mockConfig.getChatCompression = vi
          .fn()
          .mockReturnValue({ strategy: 'notes' });
        let cronSends = 0;
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
              callback({ prompt: '<<loop.md>>', cronExpr: '*/5 * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(
            async (_model: string, _params: unknown, promptId: string) => {
              if (String(promptId).includes('cron')) cronSends++;
              if (cronSends === 2) {
                return (async function* () {
                  yield {
                    type: core.StreamEventType.COMPRESSED,
                    info: {
                      originalTokenCount: 1000,
                      newTokenCount: 200,
                      compressionStatus: core.CompressionStatus.COMPRESSED,
                      strategy: 'notes',
                    },
                  } as const;
                })();
              }
              return createEmptyStream();
            },
          );

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const fullDeliveries = () =>
            (
              mockChat.sendMessageStream as ReturnType<typeof vi.fn>
            ).mock.calls.filter((c) =>
              (Array.isArray(c[1]?.message) ? c[1].message : [])
                .map((p: { text?: string }) => p.text ?? '')
                .join('')
                .includes('The user configured a loop-tasks file.'),
            ).length;

          await vi.waitFor(() => {
            expect(fullDeliveries()).toBe(2);
          });
          expect(cronSends).toBe(3);
          expect(mockLlmClient.tryCompressChat).not.toHaveBeenCalled();
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true });
        }
      });

      it('stops cron-fired ACP prompt before sending when the session token limit is exceeded', async () => {
        let cronCallback: ((job: { prompt: string }) => void) | undefined;
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn((callback: (job: { prompt: string }) => void) => {
            cronCallback = callback;
            callback({ prompt: 'scheduled prompt' });
          }),
          stop: vi.fn(),
          disable: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          })
          .mockResolvedValueOnce({
            originalTokenCount: 101,
            newTokenCount: 101,
            compressionStatus: core.CompressionStatus.NOOP,
          });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        await vi.waitFor(() => {
          expect(mockLlmClient.tryCompressChat).toHaveBeenCalledTimes(2);
        });

        expect(scheduler.start).toHaveBeenCalledTimes(1);
        expect(mockLlmClient.tryCompressChat).toHaveBeenNthCalledWith(
          2,
          expect.stringMatching(/^test-session-id########cron\d+$/),
          false,
          expect.any(AbortSignal),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(
          mockChatRecordingService.recordCronPrompt,
        ).not.toHaveBeenCalled();
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'Session token limit exceeded: 101 tokens > 100 limit. ' +
                'Please start a new session or increase the sessionTokenLimit in your settings.json.',
            },
          },
        });
        // Token limit disables the scheduler (permanent for the session, so
        // a later LoopWakeup is rejected), not just stops it.
        expect(scheduler.disable).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Cron jobs and loop wakeups disabled for the rest of this session due to token limit. Restart the session to re-enable.',
              },
            },
          });
        });

        const sessionUpdateMock = mockClient.sessionUpdate as ReturnType<
          typeof vi.fn
        >;
        const tokenLimitDiagnosticCount = () =>
          sessionUpdateMock.mock.calls.filter((call) => {
            const notification = call[0] as {
              update?: {
                sessionUpdate?: string;
                content?: { type?: string; text?: string };
              };
            };
            return (
              notification.update?.sessionUpdate === 'agent_message_chunk' &&
              notification.update.content?.type === 'text' &&
              notification.update.content.text?.includes(
                'Session token limit exceeded',
              )
            );
          }).length;
        const diagnosticCountBefore = tokenLimitDiagnosticCount();

        cronCallback?.({ prompt: 'scheduled prompt again' });
        await Promise.resolve();

        expect(mockLlmClient.tryCompressChat).toHaveBeenCalledTimes(2);
        expect(tokenLimitDiagnosticCount()).toBe(diagnosticCountBefore);
      });

      it('persists a cron prompt preserved after send preparation is cancelled', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({
                prompt: 'scheduled prompt',
                cronExpr: '0 * * * *',
              });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        const noCompression = {
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        };
        let cronCompressionStarted!: () => void;
        const cronCompressionStartedPromise = new Promise<void>((resolve) => {
          cronCompressionStarted = resolve;
        });
        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce(noCompression)
          .mockImplementationOnce(
            async (_promptId: string, _force: boolean, signal: AbortSignal) =>
              new Promise((_, reject) => {
                cronCompressionStarted();
                signal.addEventListener('abort', () => {
                  const abortError = new Error('aborted');
                  abortError.name = 'AbortError';
                  reject(abortError);
                });
              }),
          );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });
        await cronCompressionStartedPromise;
        vi.mocked(mockChat.addHistory).mockClear();

        await session.cancelPendingPrompt();
        await vi.waitFor(() =>
          expect(
            mockChatRecordingService.recordCronPrompt,
          ).toHaveBeenCalledTimes(1),
        );

        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: expect.arrayContaining([{ text: 'scheduled prompt' }]),
        });
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledWith(
          [{ text: 'scheduled prompt' }],
          'scheduled prompt',
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      });
    });
  });
});
