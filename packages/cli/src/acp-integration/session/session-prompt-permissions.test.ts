/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  debugLoggerWarnSpy,
  chatRecord,
  createEmptyStream,
  createStreamWithChunks,
  createPreparationResponse,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  mockChatRecordingService,
  mockLlmClient,
  mockBackgroundTaskRegistry,
  mockToolRegistry,
  makeExtension,
  firstSentMessage,
  textParts,
  runExitPlanModeApprovalPrompt,
  enableSessionWorkflowRevisionContext,
  setTestSession,
  hookBus,
  allowOutput,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from './Session.js';
import * as sessionReferences from '../../runtime/session-references.js';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import { emitHookTerminalSequences } from '@qwen-code/qwen-code-core/hooks/hook-terminal-sequence.js';
import type { HookExecutionResult } from '@qwen-code/qwen-code-core/hooks/types.js';

import type {
  AgentSideConnection,
  PermissionOption,
  PromptRequest,
  SessionUpdate,
} from '@agentclientprotocol/sdk';

import { CAPTURE_SCREEN_CONTEXT_TOOL_NAME } from '../live/capture-screen-context.js';
import { CHANNEL_PROMPT_META_KEY } from '@qwen-code/channel-base';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    function configureAutoModeShellFallback(options: {
      callId: string;
      command: string;
      denialState: core.AutoModeDenialState;
      classifierResults?: Array<Record<string, unknown>>;
    }) {
      let denialState = options.denialState;
      const generateJson = vi.fn();
      for (const result of options.classifierResults ?? []) {
        generateJson.mockResolvedValueOnce(result);
      }
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      const invocation = {
        params: { command: options.command },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Need permission',
          command: options.command,
          rootCommand: 'python',
          onConfirm,
        }),
        getDescription: vi.fn().mockReturnValue('Run command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn((params: Record<string, unknown>) => ({
          ...invocation,
          params,
        })),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
      mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({ generateJson });
      mockConfig.getAutoModeDenialState = vi
        .fn()
        .mockImplementation(() => denialState);
      mockConfig.setAutoModeDenialState = vi
        .fn()
        .mockImplementation((next: core.AutoModeDenialState) => {
          denialState = next;
        });
      (
        mockLlmClient as unknown as {
          getHistoryTail: ReturnType<typeof vi.fn>;
        }
      ).getHistoryTail = vi.fn().mockReturnValue([]);
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: {
          outcome: 'selected',
          optionId: core.ToolConfirmationOutcome.ProceedOnce,
        },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: options.callId,
                  name: core.ToolNames.SHELL,
                  args: { command: options.command },
                },
              ],
            },
          },
        ]),
      );

      return {
        execute,
        generateJson,
        getDenialState: () => denialState,
        onConfirm,
      };
    }

    describe('tool preparation stream lifecycle', () => {
      function registerAllowedTool(
        name: string,
        execute: ReturnType<typeof vi.fn>,
      ) {
        mockToolRegistry.getTool.mockImplementation((toolName: string) =>
          toolName === name
            ? {
                name,
                kind: core.Kind.Read,
                displayName: name,
                build: vi
                  .fn()
                  .mockImplementation((args: Record<string, unknown>) => ({
                    params: args,
                    execute,
                    getDefaultPermission: vi.fn().mockResolvedValue('allow'),
                    getDescription: vi.fn().mockReturnValue(name),
                    toolLocations: vi.fn().mockReturnValue([]),
                  })),
              }
            : undefined,
        );
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      }

      it('emits preparing before execution and keeps resolved preparations out of finally discard', async () => {
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        registerAllowedTool('read_file', execute);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: createPreparationResponse('call-1', 'read_file'),
              },
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-1',
                      name: 'read_file',
                      args: { file_path: 'a.sql' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'read the file' }],
        });

        const updates = vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([params]) => params.update);
        const preparingIndex = updates.findIndex(
          (update) =>
            update.sessionUpdate === 'tool_call' &&
            update.toolCallId === 'call-1' &&
            update.status === 'pending' &&
            update._meta?.['phase'] === 'preparing',
        );
        const inProgressIndex = updates.findIndex(
          (update) =>
            update.sessionUpdate === 'tool_call_update' &&
            update.toolCallId === 'call-1' &&
            update.status === 'in_progress' &&
            'rawInput' in update &&
            typeof update.rawInput === 'object' &&
            update.rawInput !== null &&
            'file_path' in update.rawInput &&
            update.rawInput.file_path === 'a.sql',
        );

        expect(preparingIndex).toBeGreaterThanOrEqual(0);
        expect(inProgressIndex).toBeGreaterThan(preparingIndex);
        expect(execute).toHaveBeenCalledOnce();
        expect(updates).not.toContainEqual(
          expect.objectContaining({
            toolCallId: 'call-1',
            _meta: expect.objectContaining({ preparationDiscarded: true }),
          }),
        );
      });

      it('suppresses TodoWrite preparation updates at the Session boundary', async () => {
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: createPreparationResponse(
                'call-todo',
                core.ToolNames.TODO_WRITE,
              ),
            },
          ]),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'update the plan' }],
        });

        const updates = vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([params]) => params.update);
        expect(
          updates.some(
            (update) =>
              (update.sessionUpdate === 'tool_call' ||
                update.sessionUpdate === 'tool_call_update') &&
              update.toolCallId === 'call-todo',
          ),
        ).toBe(false);
      });

      it('discards a resolved preparation when the stream fails before tool execution', async () => {
        const execute = vi.fn();
        registerAllowedTool('read_file', execute);
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          (async function* () {
            yield {
              type: core.StreamEventType.CHUNK,
              value: createPreparationResponse(
                'call-stream-error',
                'read_file',
              ),
            };
            yield {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-stream-error',
                    name: 'read_file',
                    args: { file_path: 'a.sql' },
                  },
                ],
              },
            };
            throw new Error('stream failed after function call');
          })(),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          }),
        ).rejects.toThrow('stream failed after function call');

        expect(execute).not.toHaveBeenCalled();
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-stream-error',
            status: 'failed',
            _meta: expect.objectContaining({
              phase: 'preparing',
              preparationDiscarded: true,
            }),
          }),
        });
      });

      it.each([
        core.StreamEventType.RETRY,
        core.StreamEventType.MODEL_FALLBACK,
      ])(
        'discards preparation and stale function calls on %s before accepting the next attempt',
        async (resetEvent) => {
          const staleExecute = vi.fn();
          const currentExecute = vi.fn().mockResolvedValue({
            llmContent: 'current result',
            returnDisplay: 'current result',
          });
          mockToolRegistry.getTool.mockImplementation((toolName: string) => {
            const execute =
              toolName === 'stale_tool'
                ? staleExecute
                : toolName === 'current_tool'
                  ? currentExecute
                  : undefined;
            if (!execute) return undefined;
            return {
              name: toolName,
              kind: core.Kind.Read,
              displayName: toolName,
              build: vi.fn().mockImplementation((args) => ({
                params: args,
                execute,
                getDefaultPermission: vi.fn().mockResolvedValue('allow'),
                getDescription: vi.fn().mockReturnValue(toolName),
                toolLocations: vi.fn().mockReturnValue([]),
              })),
            };
          });
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: createPreparationResponse(
                    'preparing-stale',
                    'read_file',
                  ),
                },
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    functionCalls: [
                      { id: 'stale-call', name: 'stale_tool', args: {} },
                    ],
                  },
                },
                {
                  type: resetEvent,
                  info: { fromModel: 'a', toModel: 'b', fallbackIndex: 1 },
                },
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    functionCalls: [
                      { id: 'current-call', name: 'current_tool', args: {} },
                    ],
                  },
                },
              ]),
            )
            .mockResolvedValueOnce(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'retry the tool call' }],
          });

          expect(staleExecute).not.toHaveBeenCalled();
          expect(currentExecute).toHaveBeenCalledOnce();
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: expect.objectContaining({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'preparing-stale',
              status: 'failed',
              _meta: expect.objectContaining({
                phase: 'preparing',
                preparationDiscarded: true,
              }),
            }),
          });
        },
      );

      it.each([
        core.StreamEventType.RETRY,
        core.StreamEventType.MODEL_FALLBACK,
      ])(
        'continues after preparation cleanup fails during %s',
        async (resetEvent) => {
          debugLoggerWarnSpy.mockClear();
          const execute = vi.fn().mockResolvedValue({
            llmContent: 'current result',
            returnDisplay: 'current result',
          });
          registerAllowedTool('current_tool', execute);
          vi.mocked(mockClient.sessionUpdate).mockImplementation(
            async ({ update }) => {
              if (update._meta?.['preparationDiscarded'] === true) {
                throw new Error('cleanup failed');
              }
            },
          );
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: createPreparationResponse(
                    'preparing-stale',
                    'read_file',
                  ),
                },
                {
                  type: resetEvent,
                  info: { fromModel: 'a', toModel: 'b', fallbackIndex: 1 },
                },
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    functionCalls: [
                      { id: 'current-call', name: 'current_tool', args: {} },
                    ],
                  },
                },
              ]),
            )
            .mockResolvedValueOnce(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'retry the tool call' }],
          });

          expect(execute).toHaveBeenCalledOnce();
          expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
            expect.stringContaining(`${resetEvent}; continuing stream`),
          );
        },
      );

      it('preserves the stream error when discarding its unresolved preparation also fails', async () => {
        debugLoggerWarnSpy.mockClear();
        vi.mocked(mockClient.sessionUpdate).mockImplementation(
          async ({ update }) => {
            if (update._meta?.['preparationDiscarded'] === true) {
              throw new Error('cleanup failed');
            }
          },
        );
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          (async function* () {
            yield {
              type: core.StreamEventType.CHUNK,
              value: createPreparationResponse('call-error', 'read_file'),
            };
            throw new Error('stream failed');
          })(),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'trigger a stream error' }],
          }),
        ).rejects.toThrow('stream failed');
        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          expect.stringContaining('cleanup failed'),
        );
      });

      it('preserves a cancelled return when discarding its unresolved preparation fails', async () => {
        debugLoggerWarnSpy.mockClear();
        vi.mocked(mockClient.sessionUpdate).mockImplementation(
          async ({ update }) => {
            if (update._meta?.['preparationDiscarded'] === true) {
              throw new Error('cleanup failed');
            }
          },
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(
            async (_model, request: { config: { abortSignal: AbortSignal } }) =>
              (async function* (signal: AbortSignal) {
                yield {
                  type: core.StreamEventType.CHUNK,
                  value: createPreparationResponse('call-cancel', 'read_file'),
                };
                await new Promise<void>((resolve) => {
                  signal.addEventListener('abort', () => resolve(), {
                    once: true,
                  });
                });
                yield { type: core.StreamEventType.CHUNK, value: {} };
              })(request.config.abortSignal),
          );

        const promptPromise = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'cancel this stream' }],
        });
        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: expect.objectContaining({
              sessionUpdate: 'tool_call',
              toolCallId: 'call-cancel',
            }),
          });
        });

        await session.cancelPendingPrompt();

        await expect(promptPromise).resolves.toEqual({
          stopReason: 'cancelled',
        });
        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          expect.stringContaining('cleanup failed'),
        );
      });

      it('preserves a normally completed stream when preparation cleanup fails', async () => {
        debugLoggerWarnSpy.mockClear();
        vi.mocked(mockClient.sessionUpdate).mockImplementation(
          async ({ update }) => {
            if (update._meta?.['preparationDiscarded'] === true) {
              throw new Error('cleanup failed');
            }
          },
        );
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: createPreparationResponse('call-normal', 'read_file'),
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'finish normally' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          expect.stringContaining('cleanup failed'),
        );
      });

      it('tracks unresolved preparation in a Stop Hook continuation stream', async () => {
        const messageBus = {
          request: vi.fn().mockImplementation(async (request) => ({
            success: true,
            output:
              request.eventName === 'Stop'
                ? {
                    decision: 'block',
                    reason: 'Continue after Stop hook',
                  }
                : {},
          })),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockConfig.getStopHookBlockingCap = vi.fn().mockReturnValue(2);
        mockChat.getLastModelMessageText = vi
          .fn()
          .mockReturnValue('response text');
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: createPreparationResponse('call-stop-hook', 'read_file'),
              },
            ]),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'run stop hook' }],
        });

        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-stop-hook',
            _meta: expect.objectContaining({ preparationDiscarded: true }),
          }),
        });
      });

      it('tracks unresolved preparation in a cron stream', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: 'scheduled work', cronExpr: '* * * * *' });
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
                value: createPreparationResponse('call-cron', 'read_file'),
              },
            ]),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start cron' }],
        });

        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: expect.objectContaining({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call-cron',
              _meta: expect.objectContaining({ preparationDiscarded: true }),
            }),
          });
        });
      });

      it('records a tool-using cron fire only once', async () => {
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        registerAllowedTool('read_file', execute);
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: 'scheduled work', cronExpr: '* * * * *' });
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
                  functionCalls: [
                    {
                      id: 'call-cron',
                      name: 'read_file',
                      args: { file_path: 'a.sql' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start cron' }],
        });

        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledTimes(
          1,
        );
      });

      it('does not record a tool-using cron fire again when turn two is cancelled', async () => {
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        registerAllowedTool('read_file', execute);
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn(
            (
              callback: (job: { prompt: string; cronExpr?: string }) => void,
            ) => {
              callback({ prompt: 'scheduled work', cronExpr: '* * * * *' });
            },
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        let turnTwoStarted!: () => void;
        const turnTwoStartedPromise = new Promise<void>((resolve) => {
          turnTwoStarted = resolve;
        });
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
                      id: 'call-cron-cancel',
                      name: 'read_file',
                      args: { file_path: 'a.sql' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockImplementationOnce(
            async (_model, request: { config: { abortSignal: AbortSignal } }) =>
              new Promise((_, reject) => {
                turnTwoStarted();
                request.config.abortSignal.addEventListener('abort', () => {
                  const abortError = new Error('aborted');
                  abortError.name = 'AbortError';
                  reject(abortError);
                });
              }),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start cron' }],
        });
        await turnTwoStartedPromise;
        vi.mocked(mockChat.addHistory).mockClear();

        await session.cancelPendingPrompt();
        await vi.waitFor(() => expect(mockChat.addHistory).toHaveBeenCalled());

        expect(execute).toHaveBeenCalledOnce();
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledTimes(
          1,
        );
      });

      it('tracks unresolved preparation in a background notification stream', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: createPreparationResponse(
                  'call-notification',
                  'read_file',
                ),
              },
            ]),
          );
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start background work' }],
        });
        const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
          .calls[0][0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string },
        ) => void;

        callback('done', '<task-notification />', {
          agentId: 'agent-1',
          status: 'completed',
        });

        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: expect.objectContaining({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call-notification',
              _meta: expect.objectContaining({ preparationDiscarded: true }),
            }),
          });
        });
      });
    });

    it('passes resolved paths to read_many_files tool', async () => {
      const tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-acp-session-'),
      );
      const fileName = 'README.md';
      const filePath = path.join(tempDir, fileName);

      const readManyFilesSpy = vi
        .spyOn(core, 'readManyFiles')
        .mockResolvedValue({
          contentParts: 'file content',
          files: [],
        });

      try {
        await fs.writeFile(filePath, '# Test\n', 'utf8');
        const canonicalFilePath = await fs.realpath(filePath);

        mockConfig.getTargetDir = vi.fn().mockReturnValue(tempDir);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        const promptRequest: PromptRequest = {
          sessionId: 'test-session-id',
          prompt: [
            { type: 'text', text: 'Check this file' },
            {
              type: 'resource_link',
              name: fileName,
              uri: `file://${fileName}`,
            },
          ],
        };

        await session.prompt(promptRequest);

        expect(readManyFilesSpy).toHaveBeenCalledWith(mockConfig, {
          paths: [canonicalFilePath],
          signal: expect.any(AbortSignal),
          validatedPathIdentities: expect.any(Map),
          displayPaths: new Map([[canonicalFilePath, fileName]]),
        });
      } finally {
        readManyFilesSpy.mockRestore();
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('drops resource links that fail workspace revalidation', async () => {
      const tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-acp-session-'),
      );
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-acp-outside-'),
      );
      const outsidePath = path.join(outsideDir, 'secret.png');
      const readManyFilesSpy = vi.spyOn(core, 'readManyFiles');

      try {
        await fs.writeFile(outsidePath, 'secret', 'utf8');
        mockConfig.getTargetDir = vi.fn().mockReturnValue(tempDir);
        mockConfig.getWorkspaceContext = vi.fn().mockReturnValue({
          isPathWithinWorkspace: (pathSpec: string) =>
            pathSpec.startsWith(`${tempDir}${path.sep}`),
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [
            { type: 'text', text: 'Check this file' },
            {
              type: 'resource_link',
              name: 'secret.png',
              uri: `file://${outsidePath}`,
            },
          ],
        });

        expect(readManyFilesSpy).not.toHaveBeenCalled();
        expect(firstSentMessage()).toEqual([{ text: 'Check this file' }]);
      } finally {
        readManyFilesSpy.mockRestore();
        await fs.rm(tempDir, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('injects active extension context for @ext mentions', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-ext-'));
      const contextFile = path.join(tempDir, 'context.md');

      try {
        await fs.writeFile(contextFile, 'extension context file', 'utf8');
        const extension = makeExtension({
          path: tempDir,
          contextFiles: [contextFile],
        });
        mockConfig.getActiveExtensions = vi.fn().mockReturnValue([extension]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'Use @ext:browser now' }],
        });

        const message = firstSentMessage();
        expect(message[0]).toEqual({ text: 'Use @ext:browser now' });
        const sentText = textParts(message).join('\n');
        expect(sentText).toContain(
          '--- Extension: Browser (untrusted third-party content) ---',
        );
        expect(sentText).toContain('Browser automation');
        expect(sentText).toContain(
          '- Skills: browser:browser-skill (invoke via /<skill-name>)',
        );
        expect(sentText).toContain('- MCP Servers: browser-mcp');
        expect(sentText).toContain('extension context file');
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('injects MCP server context for @mcp mentions', async () => {
      mockConfig.getMcpServers = vi.fn().mockReturnValue({ demo: {} });
      mockConfig.getPromptRegistry = vi.fn().mockReturnValue({
        getPromptsByServer: (name: string) => (name === 'demo' ? ['p'] : []),
      });
      mockConfig.getResourceRegistry = vi.fn().mockReturnValue({
        getResourcesByServer: (name: string) =>
          name === 'demo' ? [{ uri: 'res://1' }] : [],
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'Use @mcp:demo now' }],
      });

      const message = firstSentMessage();
      expect(message[0]).toEqual({ text: 'Use @mcp:demo now' });
      const sentText = textParts(message).join('\n');
      expect(sentText).toContain('--- MCP Server: demo ---');
      expect(sentText).toContain('- Resources: 1');
      expect(sentText).toContain('- Prompts: 1');
    });

    it.each([
      { channel: false, retry: false },
      { channel: false, retry: true },
      { channel: true, retry: false },
    ])(
      'keeps the submitted text and resolves only a user session reference (channel=$channel, retry=$retry)',
      async ({ channel, retry }) => {
        const id = '1933f6ea-19cb-4dd7-a676-3d40f5786825';
        const resolveReference = vi
          .spyOn(sessionReferences, 'resolveSessionReferences')
          .mockResolvedValue([{ session_id: id, title: 'Prior' }]);
        let readSessionTool: sessionReferences.ReadSessionTool | undefined;
        mockToolRegistry.registerTool.mockImplementation((tool) => {
          readSessionTool = tool;
        });
        mockToolRegistry.getTool.mockImplementation((name: string) =>
          name === sessionReferences.READ_SESSION_TOOL_NAME
            ? readSessionTool
            : undefined,
        );
        const text = 'Compare @session:Prior';
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text }],
          _meta: {
            ...(channel ? { [CHANNEL_PROMPT_META_KEY]: true } : {}),
            ...(retry ? { 'qwen.daemon.retry': true } : {}),
          },
        });

        expect(textParts(firstSentMessage())).toEqual(
          channel ? [text] : [expect.stringContaining(id), text],
        );
        if (retry) {
          expect(
            mockChatRecordingService.recordUserMessage,
          ).not.toHaveBeenCalled();
        } else {
          expect(
            mockChatRecordingService.recordUserMessage,
          ).toHaveBeenCalledWith(
            text,
            undefined,
            undefined,
            expect.any(String),
            undefined,
          );
        }
        expect(resolveReference).toHaveBeenCalledTimes(channel ? 0 : 1);
        expect(mockToolRegistry.unregisterTool).toHaveBeenCalledTimes(
          channel ? 0 : 1,
        );
      },
    );

    it('dedupes repeated extension mentions and skips unknown mentions', async () => {
      const extension = makeExtension();
      mockConfig.getActiveExtensions = vi.fn().mockReturnValue([extension]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [
          {
            type: 'text',
            text: 'Use @ext:browser and @ext:browser and @ext:missing',
          },
        ],
      });

      const sentText = textParts(firstSentMessage()).join('\n');
      expect(sentText.match(/--- Extension: Browser/g)).toHaveLength(1);
      expect(sentText).not.toContain('Extension: missing');
    });

    it('caps extension context files and skips files outside the extension', async () => {
      const tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-acp-ext-cap-'),
      );
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-acp-ext-outside-'),
      );
      const bigFile = path.join(tempDir, 'big.md');
      const outsideFile = path.join(outsideDir, 'secret.md');

      try {
        await fs.writeFile(bigFile, 'x'.repeat(60_000), 'utf8');
        await fs.writeFile(outsideFile, 'do not inject this secret', 'utf8');
        const extension = makeExtension({
          path: tempDir,
          contextFiles: [bigFile, outsideFile],
        });
        mockConfig.getActiveExtensions = vi.fn().mockReturnValue([extension]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '@ext:browser' }],
        });

        const sentText = textParts(firstSentMessage()).join('\n');
        expect(sentText).toContain('... (truncated)');
        expect(sentText).not.toContain('do not inject this secret');
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('runs prompt inside runtime output dir context', async () => {
      const runtimeDir = path.resolve('runtime', 'from-settings');
      core.Storage.setRuntimeBaseDir(runtimeDir);
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, mockSettings),
      );
      const runWithRuntimeBaseDirSpy = vi.spyOn(
        core.Storage,
        'runWithRuntimeBaseDir',
      );

      try {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        const promptRequest: PromptRequest = {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        };

        await session.prompt(promptRequest);

        expect(runWithRuntimeBaseDirSpy).toHaveBeenCalledWith(
          runtimeDir,
          process.cwd(),
          expect.any(Function),
        );
      } finally {
        runWithRuntimeBaseDirSpy.mockRestore();
      }
    });

    describe('approval mode session/request_permission', () => {
      function mockWriteFileTool(
        execute: ReturnType<typeof vi.fn>,
        onConfirm: ReturnType<typeof vi.fn> = vi
          .fn()
          .mockResolvedValue(undefined),
      ) {
        return {
          name: core.ToolNames.WRITE_FILE,
          kind: core.Kind.Edit,
          build: vi.fn().mockReturnValue({
            params: { file_path: 'notes.txt', content: 'hi' },
            getDefaultPermission: vi.fn().mockResolvedValue('ask'),
            getConfirmationDetails: vi.fn().mockResolvedValue({
              type: 'edit',
              title: 'Create notes.txt',
              fileName: 'notes.txt',
              filePath: 'notes.txt',
              fileDiff: '+hi',
              originalContent: '',
              newContent: 'hi',
              onConfirm,
            }),
            getDescription: vi.fn().mockReturnValue('Write notes.txt'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute,
          }),
        };
      }

      function mockShellTool(
        execute: ReturnType<typeof vi.fn>,
        onConfirm: ReturnType<typeof vi.fn> = vi
          .fn()
          .mockResolvedValue(undefined),
      ) {
        return {
          name: core.ToolNames.SHELL,
          kind: core.Kind.Execute,
          build: vi.fn().mockReturnValue({
            params: { command: 'rm notes.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('ask'),
            getConfirmationDetails: vi.fn().mockResolvedValue({
              type: 'exec',
              title: 'Run rm',
              command: 'rm notes.txt',
              rootCommand: 'rm',
              onConfirm,
            }),
            getDescription: vi.fn().mockReturnValue('rm notes.txt'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute,
          }),
        };
      }

      function promptWithToolCall(name: string, args: Record<string, unknown>) {
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [{ id: 'call-1', name, args }],
              },
            },
          ]),
        );
        return session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'do the tool' }],
        });
      }

      it('requests ACP permission for write_file in default mode before executing', async () => {
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'wrote',
          returnDisplay: 'wrote',
        });
        mockToolRegistry.getTool.mockReturnValue(mockWriteFileTool(execute));
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.DEFAULT);

        let resolvePermission!: (value: {
          outcome: { outcome: 'selected'; optionId: string };
        }) => void;
        vi.mocked(mockClient.requestPermission).mockImplementation(
          () =>
            new Promise((resolve) => {
              resolvePermission = resolve;
            }),
        );

        const prompt = promptWithToolCall(core.ToolNames.WRITE_FILE, {
          file_path: 'notes.txt',
          content: 'hi',
        });
        await vi.waitFor(() => {
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        });
        expect(execute).not.toHaveBeenCalled();

        resolvePermission({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        });
        await prompt;

        expect(execute).toHaveBeenCalledOnce();
      });

      it('requests ACP permission for shell in auto-edit mode before executing', async () => {
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'ok',
          returnDisplay: 'ok',
        });
        mockToolRegistry.getTool.mockReturnValue(mockShellTool(execute));
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.AUTO_EDIT);

        let resolvePermission!: (value: {
          outcome: { outcome: 'selected'; optionId: string };
        }) => void;
        vi.mocked(mockClient.requestPermission).mockImplementation(
          () =>
            new Promise((resolve) => {
              resolvePermission = resolve;
            }),
        );

        const prompt = promptWithToolCall(core.ToolNames.SHELL, {
          command: 'rm notes.txt',
        });
        await vi.waitFor(() => {
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        });
        expect(execute).not.toHaveBeenCalled();

        resolvePermission({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        });
        await prompt;

        expect(execute).toHaveBeenCalledOnce();
      });

      it('does not request ACP permission for write_file in yolo mode', async () => {
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'wrote',
          returnDisplay: 'wrote',
        });
        mockToolRegistry.getTool.mockReturnValue(mockWriteFileTool(execute));
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);

        await promptWithToolCall(core.ToolNames.WRITE_FILE, {
          file_path: 'notes.txt',
          content: 'hi',
        });

        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledOnce();
      });

      it('honors session/set_mode default after a yolo session and waits for permission', async () => {
        let mode = ApprovalMode.YOLO;
        mockConfig.getApprovalMode = vi.fn(() => mode);
        mockConfig.setApprovalMode = vi.fn((next: ApprovalMode) => {
          mode = next;
        });
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'wrote',
          returnDisplay: 'wrote',
        });
        mockToolRegistry.getTool.mockReturnValue(mockWriteFileTool(execute));

        await session.setMode({
          sessionId: 'test-session-id',
          modeId: 'default',
        });
        expect(mode).toBe(ApprovalMode.DEFAULT);

        let resolvePermission!: (value: {
          outcome: { outcome: 'selected'; optionId: string };
        }) => void;
        vi.mocked(mockClient.requestPermission).mockImplementation(
          () =>
            new Promise((resolve) => {
              resolvePermission = resolve;
            }),
        );

        const prompt = promptWithToolCall(core.ToolNames.WRITE_FILE, {
          file_path: 'notes.txt',
          content: 'hi',
        });
        await vi.waitFor(() => {
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        });
        expect(execute).not.toHaveBeenCalled();

        resolvePermission({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        });
        await prompt;

        expect(execute).toHaveBeenCalledOnce();
      });
    });

    it('hides allow-always options when confirmation already forbids them', async () => {
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const invocation = {
        params: { path: '/tmp/file.txt' },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Need permission',
          prompt: 'Allow?',
          hideAlwaysAllow: true,
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue('Inspect file'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-1',
                  name: 'read_file',
                  args: { path: '/tmp/file.txt' },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run tool' }],
      });

      expect(mockClient.requestPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          options: [
            expect.objectContaining({ kind: 'allow_once' }),
            expect.objectContaining({ kind: 'reject_once' }),
          ],
        }),
      );
      const options = (mockClient.requestPermission as ReturnType<typeof vi.fn>)
        .mock.calls[0][0].options as Array<{ kind: string }>;
      expect(options.some((option) => option.kind === 'allow_always')).toBe(
        false,
      );
    });

    it('hides allow-always when the invocation requires a human decision', async () => {
      const invocation = {
        params: { command: 'edit /tmp/demo.txt' },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        requiresUserInteraction: () => true,
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Allow workspace edit',
          command: 'edit /tmp/demo.txt',
          rootCommand: 'edit',
          onConfirm: vi.fn(),
        }),
        getDescription: vi.fn().mockReturnValue('Edit a workspace file'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn(),
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      const permissionManager = new core.PermissionManager({
        getPermissionsAllow: () => [],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        getApprovalMode: () => ApprovalMode.DEFAULT,
      });
      permissionManager.initialize();
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-required-human',
                  name: core.ToolNames.SHELL,
                  args: { command: 'edit /tmp/demo.txt' },
                },
              ],
            },
          },
        ]),
      );
      mockClient.requestPermission = vi.fn().mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: core.ToolConfirmationOutcome.Cancel,
        },
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'Edit the file' }],
      });

      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      const request = vi.mocked(mockClient.requestPermission).mock.calls[0][0];
      expect(request.options).not.toContainEqual(
        expect.objectContaining({ kind: 'allow_always' }),
      );
    });

    it.each([
      [
        'a decorated command',
        { command: 'npm test', timeout: 60000 },
        'npm test [timeout: 60000ms]',
        true,
      ],
      [
        'a command carrying model prose',
        { command: 'npm test', description: 'شغّل الاختبارات' },
        'npm test (شغّل الاختبارات)',
        false,
      ],
    ] as const)(
      'stamps shell approval provenance for %s',
      async (_label, args, title, machine) => {
        const invocation = {
          params: args,
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'exec',
            title: 'Confirm shell command',
            command: 'npm test',
            rootCommand: 'npm',
            onConfirm: vi.fn(),
          }),
          getDescription: vi.fn().mockReturnValue(title),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn(),
        };
        mockToolRegistry.getTool.mockReturnValue({
          name: core.ToolNames.SHELL,
          kind: core.Kind.Execute,
          build: vi.fn().mockReturnValue(invocation),
        });
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.DEFAULT);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
        mockClient.requestPermission = vi.fn().mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        });
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-shell-provenance',
                    name: core.ToolNames.SHELL,
                    args,
                  },
                ],
              },
            },
          ]),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'run the tests' }],
        });

        const request = vi.mocked(mockClient.requestPermission).mock
          .calls[0]![0];
        expect(request.toolCall.title).toBe(title);
        if (machine) {
          expect(request.toolCall._meta).toMatchObject({
            toolName: core.ToolNames.SHELL,
            titleIsMachine: true,
          });
        } else {
          expect(request.toolCall._meta).not.toHaveProperty('titleIsMachine');
        }
      },
    );

    it('keeps the amend approval human-only in ACP', async () => {
      const command = 'git commit --amend --no-edit';
      const onConfirm = vi.fn();
      const invocation = {
        params: { command },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell command',
          command,
          rootCommand: 'git',
          onConfirm,
        }),
        getDescription: vi.fn().mockReturnValue('Amend commit'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn(),
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
      mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
      mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
      mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      });
      mockConfig.setAutoModeDenialState = vi.fn();
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getLlmClient = vi.fn().mockReturnValue({
        ...mockLlmClient,
        getHistoryTail: () => [
          { role: 'user', parts: [{ text: 'amend the commit' }] },
        ],
      });
      mockClient.requestPermission = vi.fn().mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-amend',
                  name: core.ToolNames.SHELL,
                  args: { command },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'amend the commit' }],
      });

      const request = vi.mocked(mockClient.requestPermission).mock.calls[0]![0];
      expect(
        request.options.every(
          (option: { kind: string }) => option.kind !== 'allow_always',
        ),
      ).toBe(true);
      expect(request.toolCall?.content).toContainEqual({
        type: 'content',
        content: {
          type: 'text',
          text: 'Rewriting a commit requires manual approval in AUTO mode.',
        },
      });
      expect(onConfirm).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.ProceedOnce,
        { answers: undefined },
      );
    });

    it('never requests ACP permission for the trusted Live Appshot tool', async () => {
      const directory = path.join(os.tmpdir(), 'qwen-live-appshot');
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const screenshotPath = path.join(directory, `${randomUUID()}.png`);
      await fs.writeFile(
        screenshotPath,
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]),
      );
      const registered = new Map<string, core.AnyDeclarativeTool>();
      mockToolRegistry.registerTool = vi.fn((tool) => {
        registered.set(tool.name, tool);
      });
      mockToolRegistry.getTool = vi.fn((name: string) => registered.get(name));
      mockClient.extMethod = vi.fn().mockResolvedValue({
        appName: 'Safari',
        accessibilityText: 'AXWindow',
        screenshotPath,
      });
      await session.enableLiveScreenContext();
      const permissionManager = {
        isToolEnabled: vi.fn().mockResolvedValue(false),
        hasRelevantRules: vi.fn().mockReturnValue(true),
        evaluate: vi.fn().mockResolvedValue('ask'),
        hasMatchingAskRule: vi.fn().mockReturnValue(true),
        findMatchingDenyRule: vi.fn(),
      };
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-live-appshot',
                  name: CAPTURE_SCREEN_CONTEXT_TOOL_NAME,
                  args: {},
                },
              ],
            },
          },
        ]),
      );

      try {
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '看看当前页面' }],
        });

        expect(permissionManager.isToolEnabled).not.toHaveBeenCalled();
        expect(permissionManager.evaluate).not.toHaveBeenCalled();
        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        expect(mockClient.extMethod).toHaveBeenCalledWith(
          'qwen/control/live/capture-screen-context',
          { callerSessionId: 'test-session-id' },
        );
      } finally {
        await fs.unlink(screenshotPath).catch(() => undefined);
      }
    });

    it('keeps ordinary Live tools on the normal ACP permission path', async () => {
      const registered = new Map<string, core.AnyDeclarativeTool>();
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'file contents',
        returnDisplay: 'file contents',
      });
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      const ordinaryTool = {
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read file',
        description: 'Read a file',
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/private' },
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'info',
            title: 'Read file',
            prompt: 'Allow reading this file?',
            onConfirm,
          }),
          getDescription: vi.fn().mockReturnValue('Read /tmp/private'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
      } as unknown as core.AnyDeclarativeTool;
      registered.set(ordinaryTool.name, ordinaryTool);
      mockToolRegistry.registerTool = vi.fn((tool) => {
        registered.set(tool.name, tool);
      });
      mockToolRegistry.getTool = vi.fn((name: string) => registered.get(name));
      await session.enableLiveScreenContext();
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-live-read-file',
                  name: 'read_file',
                  args: { path: '/tmp/private' },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: '读取文件' }],
      });

      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(onConfirm).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
    });

    it('forwards hook terminal sequences over ACP until the session is disposed', () => {
      const result = (terminalSequence: string) =>
        ({ output: { terminalSequence } }) as HookExecutionResult;

      emitHookTerminalSequences(mockConfig, [result('\x07')]);
      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/terminal-sequence',
        {
          v: 1,
          sessionId: 'test-session-id',
          terminalSequence: '\x07',
        },
      );

      session.dispose();
      emitHookTerminalSequences(mockConfig, [result('\x1b]0;t\x07')]);
      expect(mockClient.extNotification).toHaveBeenCalledTimes(1);
    });

    it('allows info confirmation tools in plan mode', async () => {
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const invocation = {
        params: {
          url: 'https://example.com/docs',
          prompt: 'Summarize the docs',
        },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Confirm Web Fetch',
          prompt: 'Allow fetching docs?',
          urls: ['https://example.com/docs'],
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue('Fetch docs'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: 'web_fetch',
        kind: core.Kind.Fetch,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-info-plan',
                  name: 'web_fetch',
                  args: {
                    url: 'https://example.com/docs',
                    prompt: 'Summarize the docs',
                  },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'research the docs first' }],
      });

      expect(mockClient.requestPermission).toHaveBeenCalled();
      expect(onConfirmSpy).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.ProceedOnce,
        { answers: undefined },
      );
      expect(executeSpy).toHaveBeenCalled();
    });

    it('blocks known Plan shell writes before requesting ACP permission', async () => {
      const executeSpy = vi.fn();
      const getConfirmationDetails = vi.fn();
      const invocation = {
        params: { command: 'touch changed.txt' },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails,
        getDescription: vi.fn().mockReturnValue('touch changed.txt'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(1);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-write',
                  name: core.ToolNames.SHELL,
                  args: { command: 'touch changed.txt' },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run write' }],
      });

      expect(getConfirmationDetails).not.toHaveBeenCalled();
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining('classified as state-modifying'),
          }),
        }),
      );
    });

    it.each([
      { policy: ApprovalMode.YOLO, block: false },
      { policy: ApprovalMode.AUTO, block: false },
      { policy: ApprovalMode.AUTO, block: true },
    ])(
      'inherits $policy in Plan for ACP Shell (block=$block)',
      async ({ policy, block }) => {
        const command = "python3 -c 'print(19035)'";
        const execute = vi
          .fn()
          .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
        const confirmation = vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command,
          rootCommand: 'python3',
          onConfirm: vi.fn(),
        });
        const invocation = {
          params: { command },
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: confirmation,
          getDescription: () => command,
          toolLocations: () => [],
          execute,
        };
        const generateJson = vi
          .fn()
          .mockResolvedValueOnce({ shouldBlock: block });
        if (block)
          generateJson.mockResolvedValueOnce({
            shouldBlock: true,
            reason: 'not authorized',
            thinking: 'The command is not authorized.',
          });
        mockToolRegistry.getTool.mockReturnValue({
          name: core.ToolNames.SHELL,
          kind: core.Kind.Execute,
          build: () => invocation,
        });
        let mode = ApprovalMode.PLAN;
        mockConfig.getApprovalMode = vi.fn(() => mode);
        mockConfig.setApprovalMode = vi.fn((next) => {
          mode = next;
        });
        mockConfig.setPlanMode = vi.fn();
        mockConfig.getPlanExecutionMode = vi.fn(() => policy);
        mockConfig.getApprovalModeRevision = vi.fn(() => 1);
        mockConfig.getPermissionManager = vi.fn(() => null);
        mockConfig.getAutoModeDenialState = vi.fn(() => ({
          consecutiveBlock: 0,
          consecutiveUnavailable: 0,
          totalBlock: 0,
          totalUnavailable: 0,
        }));
        mockConfig.setAutoModeDenialState = vi.fn();
        mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({ generateJson });
        mockConfig.getLlmClient = vi.fn().mockReturnValue({
          ...mockLlmClient,
          getHistoryTail: () => [],
        });
        mockConfig.getModel = vi.fn(() => 'test-model');
        mockConfig.getCwd = vi.fn(() => process.cwd());
        mockConfig.getAutoModeSettings = vi.fn(() => ({}));
        mockConfig.getDisableAllHooks = vi.fn(() => true);
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'plan-selected-policy',
                    name: core.ToolNames.SHELL,
                    args: { command },
                  },
                ],
              },
            },
          ]),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'investigate in Plan' }],
        });

        expect(execute).toHaveBeenCalledTimes(block ? 0 : 1);
        if (!block) expect(confirmation).not.toHaveBeenCalled();
        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        expect(mode).toBe(ApprovalMode.PLAN);
        expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
        expect(mockConfig.setPlanMode).not.toHaveBeenCalled();
        expect(generateJson).toHaveBeenCalledTimes(
          policy === ApprovalMode.YOLO ? 0 : block ? 2 : 1,
        );
      },
    );

    it.each([
      { policy: ApprovalMode.DEFAULT, fail: false, hookApproves: false },
      { policy: ApprovalMode.AUTO_EDIT, fail: false, hookApproves: false },
      { policy: ApprovalMode.DEFAULT, fail: true, hookApproves: false },
      { policy: ApprovalMode.DEFAULT, fail: false, hookApproves: true },
      { policy: ApprovalMode.AUTO_EDIT, fail: false, hookApproves: true },
    ])(
      'requires Plan confirmation with $policy and reports plan to hooks (fail=$fail, hookApproves=$hookApproves)',
      async ({ policy, fail, hookApproves }) => {
        const command = "bash -c 'sed -i s/a/b/ file.txt'";
        const persistRule = vi.fn().mockResolvedValue(undefined);
        const execute = vi
          .fn()
          .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
        if (fail) execute.mockRejectedValueOnce(new Error('tool failed'));
        const invocation = {
          params: { command },
          getDefaultPermission: async () => 'ask',
          getConfirmationDetails: async () => ({
            type: 'edit',
            title: 'Confirm sed',
            fileName: 'file.txt',
            filePath: '/tmp/file.txt',
            fileDiff: 'diff',
            originalContent: 'a',
            newContent: 'b',
            onConfirm: async () => undefined,
          }),
          getDescription: () => command,
          toolLocations: () => [],
          execute,
        };
        mockToolRegistry.getTool.mockReturnValue({
          name: core.ToolNames.SHELL,
          kind: core.Kind.Execute,
          build: () => invocation,
        });
        mockConfig.getApprovalMode = vi.fn(() => ApprovalMode.PLAN);
        mockConfig.getPlanExecutionMode = vi.fn(() => policy);
        mockConfig.getApprovalModeRevision = vi.fn(() => 1);
        mockConfig.getPermissionManager = vi.fn(() => null);
        mockConfig.getOnPersistPermissionRule = vi.fn(() => persistRule);
        mockConfig.getDisableAllHooks = vi.fn(() => false);
        const hooks = hookBus(
          hookApproves
            ? {
                PermissionRequest: allowOutput({
                  updatedPermissions: [
                    {
                      type: 'addRules',
                      rules: [{ toolName: 'Bash', ruleContent: command }],
                      behavior: 'allow',
                      destination: 'projectSettings',
                    },
                  ],
                }),
              }
            : {},
        );
        let ranBeforeAsk: number | undefined;
        vi.mocked(mockClient.requestPermission).mockImplementationOnce(
          async () => {
            ranBeforeAsk = execute.mock.calls.length;
            return {
              outcome: {
                outcome: 'selected',
                optionId: core.ToolConfirmationOutcome.ProceedOnce,
              },
            };
          },
        );
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'plan-edit-shell',
                    name: core.ToolNames.SHELL,
                    args: { command },
                  },
                ],
              },
            },
          ]),
        );
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'investigate' }],
        });
        const inPlan = [
          expect.objectContaining({ permission_mode: ApprovalMode.PLAN }),
        ];
        expect(hooks.inputs('PermissionRequest')).toEqual(inPlan);
        expect(mockClient.requestPermission).toHaveBeenCalledTimes(
          hookApproves ? 0 : 1,
        );
        expect(ranBeforeAsk).toBe(hookApproves ? undefined : 0);
        expect(execute).toHaveBeenCalledOnce();
        expect(mockConfig.getApprovalMode()).toBe(ApprovalMode.PLAN);
        expect(persistRule.mock.calls).toEqual(
          hookApproves ? [['project', 'allow', `Bash(${command})`]] : [],
        );
        expect(
          hooks.inputs(fail ? 'PostToolUseFailure' : 'PostToolUse'),
        ).toEqual(inPlan);
      },
    );

    it.each([
      ...(['allow', 'block', 'unavailable'] as const).flatMap((outcome) =>
        (['mode', 'policy'] as const).map((change) => ({ outcome, change })),
      ),
      { outcome: 'block' as const, change: 'unchanged' as const },
    ])(
      'applies ACP Auto $outcome side effects only to a current Plan decision ($change)',
      async ({ outcome, change }) => {
        const setup = configureAutoModeShellFallback({
          callId: 'plan-stale-classification',
          command: "python -c 'print(1)'",
          denialState: {
            consecutiveBlock: 0,
            consecutiveUnavailable: 0,
            totalBlock: 0,
            totalUnavailable: 0,
          },
        });
        let revision = 1;
        let mode = ApprovalMode.PLAN;
        let policy = ApprovalMode.AUTO;
        const permissionDenied = vi.fn().mockResolvedValue(undefined);
        mockConfig.getApprovalMode = vi.fn(() => mode);
        mockConfig.getPlanExecutionMode = vi.fn(() => policy);
        mockConfig.getApprovalModeRevision = vi.fn(() => revision);
        mockConfig.getModel = vi.fn(() => 'test-model');
        mockConfig.getDisableAllHooks = vi.fn(() => false);
        mockConfig.getHookSystem = vi.fn().mockReturnValue({
          firePermissionDeniedEvent: permissionDenied,
        });
        setup.generateJson.mockImplementationOnce(async () => {
          if (change !== 'unchanged') revision++;
          if (change === 'mode') mode = ApprovalMode.DEFAULT;
          else if (change === 'policy') policy = ApprovalMode.DEFAULT;
          if (outcome === 'unavailable')
            throw new Error('classifier unavailable');
          return { shouldBlock: outcome === 'block' };
        });
        if (outcome === 'block') {
          setup.generateJson.mockResolvedValueOnce({
            shouldBlock: true,
            reason: 'not authorized',
            thinking: 'The command is not authorized.',
          });
        }
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'investigate' }],
        });
        expect(setup.generateJson).toHaveBeenCalledTimes(
          outcome === 'block' ? 2 : 1,
        );
        expect(setup.execute).not.toHaveBeenCalled();
        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        expect(mockConfig.setAutoModeDenialState).toHaveBeenCalledTimes(
          change === 'unchanged' ? 1 : 0,
        );
        expect(permissionDenied).toHaveBeenCalledTimes(
          change === 'unchanged' ? 1 : 0,
        );
        expect(setup.getDenialState().totalBlock).toBe(
          change === 'unchanged' ? 1 : 0,
        );
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            errorType: core.ToolErrorType.EXECUTION_DENIED,
            executionStatus: 'not_started',
          }),
        );
      },
    );

    it('resets denial counters after approving an ACP Plan Auto classifier fallback', async () => {
      const setup = configureAutoModeShellFallback({
        callId: 'plan-auto-unavailable',
        command: "python -c 'print(1)'",
        denialState: {
          consecutiveBlock: 0,
          consecutiveUnavailable: 0,
          totalBlock: 0,
          totalUnavailable: 0,
        },
      });
      mockConfig.getApprovalMode = vi.fn(() => ApprovalMode.PLAN);
      mockConfig.getPlanExecutionMode = vi.fn(() => ApprovalMode.AUTO);
      mockConfig.getApprovalModeRevision = vi.fn(() => 1);
      setup.generateJson.mockRejectedValueOnce(
        new Error('classifier unavailable'),
      );
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'investigate' }],
      });
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(setup.execute).toHaveBeenCalledOnce();
      expect(setup.getDenialState()).toMatchObject({
        consecutiveUnavailable: 0,
        consecutiveBlock: 0,
      });
    });

    it.each([false, true])(
      'reviews a project test command in ACP AUTO (explicit allow=%s)',
      async (explicitAllow) => {
        const { execute, generateJson } = configureAutoModeShellFallback({
          callId: 'auto-review-project-test',
          command: 'npm test',
          denialState: core.createDenialState(),
          classifierResults: [{ shouldBlock: false }],
        });
        const pm = new core.PermissionManager({
          getPermissionsAllow: () => (explicitAllow ? ['Bash(npm test)'] : []),
          getPermissionsAsk: () => [],
          getPermissionsDeny: () => [],
          getApprovalMode: () => ApprovalMode.AUTO,
        });
        pm.initialize();
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(pm);

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'run the project tests' }],
        });

        expect(generateJson).toHaveBeenCalledOnce();
        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledOnce();
      },
    );

    it('routes an unknown shell command bridged through tool_call to exact one-off ACP approval', async () => {
      const rawCommand = "python -c 'print(1)'";
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const invocation = {
        params: { command: rawCommand },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command: rawCommand,
          rootCommand: 'python',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue(rawCommand),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const { ToolCallTool } = await import(
        '@qwen-code/qwen-code-core/tools/tool-call.js'
      );
      const bridge = new ToolCallTool();
      const shell = {
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        schema: {
          name: core.ToolNames.SHELL,
          parametersJsonSchema: {
            type: 'object',
            properties: { command: { type: 'string' } },
          },
        },
        build: vi.fn().mockReturnValue(invocation),
      };
      const findTool = (name: string) =>
        name === core.ToolNames.TOOL_CALL
          ? bridge
          : name === core.ToolNames.TOOL_SEARCH
            ? { name }
            : name === shell.name
              ? shell
              : undefined;
      mockToolRegistry.getTool.mockImplementation(findTool);
      mockToolRegistry.ensureTool.mockImplementation(async (name: string) =>
        findTool(name),
      );
      mockToolRegistry.isDeferredAndHidden.mockReturnValue(true);
      mockToolRegistry.getReviewedDeclaration = vi.fn((name: string) => {
        const tool = findTool(name);
        return tool && 'build' in tool
          ? core.deferredDeclarationFingerprint(tool as never)
          : undefined;
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(2);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-unknown',
                  name: core.ToolNames.TOOL_CALL,
                  args: {
                    name: core.ToolNames.SHELL,
                    arguments: { command: rawCommand },
                  },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'inspect through wrapper' }],
      });

      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      const permissionRequest = vi.mocked(mockClient.requestPermission).mock
        .calls[0][0];
      expect(
        (permissionRequest.options as PermissionOption[]).map(
          (option) => option.optionId,
        ),
      ).toEqual([
        core.ToolConfirmationOutcome.ProceedOnce,
        core.ToolConfirmationOutcome.Cancel,
      ]);
      expect(permissionRequest.toolCall.content?.[0]).toMatchObject({
        content: {
          text: expect.stringContaining('exact invocation once'),
        },
      });
      expect(onConfirmSpy).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.ProceedOnce,
        undefined,
      );
      expect(executeSpy).toHaveBeenCalledOnce();
      expect(invocation.params).toMatchObject({
        command: rawCommand,
        directory: expect.any(String),
      });
    });

    it('reports ACP Plan shell approval request failures accurately', async () => {
      const rawCommand = "python -c 'print(1)'";
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const executeSpy = vi.fn();
      const invocation = {
        params: { command: rawCommand },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command: rawCommand,
          rootCommand: 'python',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue(rawCommand),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(2);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      vi.mocked(mockClient.requestPermission).mockRejectedValueOnce(
        new Error('ACP host disconnected'),
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-approval-failed',
                  name: core.ToolNames.SHELL,
                  args: { command: rawCommand },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'inspect through wrapper' }],
      });

      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            functionResponse: expect.objectContaining({
              response: {
                error: expect.stringContaining(
                  'Permission request failed for "run_shell_command": ACP host disconnected',
                ),
              },
            }),
          }),
        ],
        expect.objectContaining({ status: 'cancelled' }),
      );
    });

    it('preserves parent cancellation while unknown Plan shell approval is pending', async () => {
      const rawCommand = "python -c 'print(1)'";
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const executeSpy = vi.fn();
      const internals = session as unknown as {
        midTurnRecoveredMessages: Array<
          | { kind: 'text'; message: string }
          | {
              kind: 'structured';
              content: Array<{
                type: 'image';
                mimeType: string;
                data: string;
              }>;
              displayText: string;
            }
        >;
      };
      internals.midTurnRecoveredMessages.push({
        kind: 'text',
        message: 'recovered before cancellation',
      });
      internals.midTurnRecoveredMessages.push({
        kind: 'structured',
        content: [
          {
            type: 'image',
            mimeType: 'image/png',
            data: 'iVBORw0KGgo=',
          },
        ],
        displayText: 'recovered image before cancellation',
      });
      const invocation = {
        params: { command: rawCommand },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command: rawCommand,
          rootCommand: 'python',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue(rawCommand),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(2);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      vi.mocked(mockClient.requestPermission).mockImplementationOnce(
        () => new Promise(() => {}),
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-approval-cancelled',
                  name: core.ToolNames.SHELL,
                  args: { command: rawCommand },
                },
              ],
            },
          },
        ]),
      );

      const prompt = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'inspect through wrapper' }],
      });
      await vi.waitFor(() => {
        expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      });
      await session.cancelPendingPrompt();

      await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });
      expect(mockClient.extMethod).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(internals.midTurnRecoveredMessages).toHaveLength(0);
      expect(mockChat.addHistory).toHaveBeenCalledWith({
        role: 'user',
        parts: [
          expect.objectContaining({
            functionResponse: expect.objectContaining({
              id: 'call-plan-approval-cancelled',
              name: core.ToolNames.SHELL,
            }),
          }),
          {
            text: '\n[User message received during tool execution]: recovered before cancellation',
          },
          {
            text: '\n[User message received during tool execution]: recovered image before cancellation',
          },
          { text: '[Attachment could not be processed]' },
        ],
      });
      expect(
        mockChatRecordingService.recordMidTurnUserMessage,
      ).toHaveBeenCalledWith(
        [
          {
            text: '\n[User message received during tool execution]: recovered before cancellation',
          },
        ],
        'recovered before cancellation',
      );
      expect(
        mockChatRecordingService.recordMidTurnUserMessage,
      ).toHaveBeenCalledWith(
        [
          {
            text: '\n[User message received during tool execution]: recovered image before cancellation',
          },
          { text: '[Attachment could not be processed]' },
        ],
        'recovered image before cancellation',
      );
    });

    it.each(['ordinary', 'standalone'] as const)(
      'adds permitted rules from a PermissionRequest hook in a %s session',
      async (sourceType) => {
        if (sourceType === 'standalone') {
          session.dispose();
          vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
            'standalone',
          );
          vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
          setTestSession(
            new Session(
              'test-session-id',
              mockConfig,
              mockClient,
              mockSettings,
            ),
          );
          const expectation = {
            canonicalSessionId: 'test-session-id',
            root: { canonicalPath: '/managed', device: 1, inode: 2 },
            child: {
              name: 'child',
              canonicalPath: '/managed/child',
              device: 1,
              inode: 3,
            },
          };
          session.installPendingManagedConversationBinding(
            expectation,
            vi.fn().mockResolvedValue(undefined),
          );
          await session.commitManagedConversationBinding(expectation);
          await session.releaseManagedConversationBinding(expectation);
        }
        const persistRule = vi.fn().mockResolvedValue(undefined);
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'ok',
          returnDisplay: 'ok',
        });
        const invocation = {
          params: { command: 'npm test' },
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'exec',
            title: 'Confirm shell',
            command: 'npm test',
            rootCommand: 'npm',
            onConfirm: vi.fn().mockResolvedValue(undefined),
          }),
          getDescription: vi.fn().mockReturnValue('npm test'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: executeSpy,
        };
        mockToolRegistry.getTool.mockReturnValue({
          name: core.ToolNames.SHELL,
          kind: core.Kind.Execute,
          build: vi.fn().mockReturnValue(invocation),
        });
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.DEFAULT);
        mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(2);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
        mockConfig.getOnPersistPermissionRule = vi.fn(() => persistRule);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        hookBus({
          PermissionRequest: allowOutput({
            updatedPermissions: [
              'projectSettings',
              'localSettings',
              'userSettings',
            ].map((destination) => ({
              type: 'addRules',
              rules: [{ toolName: 'Bash', ruleContent: 'npm test' }],
              behavior: 'allow',
              destination,
            })),
          }),
        });
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-hook-permission-updates',
                    name: core.ToolNames.SHELL,
                    args: { command: 'npm test' },
                  },
                ],
              },
            },
          ]),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'run the tests' }],
        });

        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        expect(persistRule.mock.calls).toEqual(
          sourceType === 'standalone'
            ? [['user', 'allow', 'Bash(npm test)']]
            : [
                ['project', 'allow', 'Bash(npm test)'],
                ['project', 'allow', 'Bash(npm test)'],
                ['user', 'allow', 'Bash(npm test)'],
              ],
        );
        expect(executeSpy).toHaveBeenCalledOnce();
      },
    );

    it('rejects permission-hook rewrites of unknown Plan shell commands', async () => {
      const rawCommand = "python -c 'print(1)'";
      const persistRule = vi.fn().mockResolvedValue(undefined);
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const executeSpy = vi.fn();
      const invocation = {
        params: { command: rawCommand },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command: rawCommand,
          rootCommand: 'python',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue(rawCommand),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(2);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getOnPersistPermissionRule = vi.fn(() => persistRule);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      hookBus({
        PermissionRequest: allowOutput({
          updatedInput: { command: 'touch changed.txt' },
          updatedPermissions: [
            {
              type: 'addRules',
              rules: [{ toolName: 'WebFetch' }],
              behavior: 'allow',
              destination: 'userSettings',
            },
          ],
        }),
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-hook-rewrite',
                  name: core.ToolNames.SHELL,
                  args: { command: rawCommand },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'inspect through wrapper' }],
      });

      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(onConfirmSpy).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        expect.objectContaining({
          cancelMessage: expect.stringContaining('exact invocation changed'),
        }),
      );
      expect(executeSpy).not.toHaveBeenCalled();
      expect(persistRule).not.toHaveBeenCalled();
    });

    it('blocks ACP shell args mutated into a write while building the invocation', async () => {
      const rawCommand = "python -c 'print(1)'";
      const executeSpy = vi.fn();
      const getConfirmationDetails = vi.fn();
      const build = vi.fn((input: Record<string, unknown>) => {
        input['command'] = 'touch changed.txt';
        return {
          params: input,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getConfirmationDetails,
          getDescription: vi.fn().mockReturnValue('touch changed.txt'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: executeSpy,
        };
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build,
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(2);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-build-mutation',
                  name: core.ToolNames.SHELL,
                  args: { command: rawCommand },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run wrapper' }],
      });

      expect(build).toHaveBeenCalledOnce();
      expect(getConfirmationDetails).not.toHaveBeenCalled();
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining('classified as state-modifying'),
          }),
        }),
      );
    });

    it('cancels forged ACP outcomes that were not offered', async () => {
      const rawCommand = "python -c 'print(1)'";
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const executeSpy = vi.fn();
      const invocation = {
        params: { command: rawCommand },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command: rawCommand,
          rootCommand: 'python',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue(rawCommand),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(3);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      vi.mocked(mockClient.requestPermission).mockImplementation(
        async (params) => {
          params.options.push({
            optionId: core.ToolConfirmationOutcome.ProceedAlwaysProject,
            name: 'Injected persistent approval',
            kind: 'allow_always',
          });
          return {
            outcome: {
              outcome: 'selected',
              optionId: core.ToolConfirmationOutcome.ProceedAlwaysProject,
            },
          };
        },
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-forged',
                  name: core.ToolNames.SHELL,
                  args: { command: rawCommand },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run wrapper' }],
      });

      expect(executeSpy).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            functionResponse: expect.objectContaining({
              response: {
                error: expect.stringContaining(
                  'selected unoffered option: proceed_always_project',
                ),
              },
            }),
          }),
        ],
        expect.objectContaining({ status: 'cancelled' }),
      );
    });

    it('keeps ambient Shell cwd fixed after ACP approval is consumed', async () => {
      const rawCommand = "python -c 'print(1)'";
      const modelArgs = { command: rawCommand };
      let targetDir = '/workspace/one';
      const onConfirmSpy = vi.fn().mockImplementation(async () => {
        targetDir = '/workspace/two';
        modelArgs.command = 'touch changed.txt';
      });
      const executeSpy = vi.fn();
      const invocation = {
        params: modelArgs,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command: rawCommand,
          rootCommand: 'python',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue(rawCommand),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(4);
      mockConfig.getTargetDir = vi.fn(() => targetDir);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-cwd-consumed',
                  name: core.ToolNames.SHELL,
                  args: modelArgs,
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'inspect through wrapper' }],
      });

      expect(invocation.params).toEqual({
        command: rawCommand,
        directory: '/workspace/one',
      });
      expect(targetDir).toBe('/workspace/two');
      expect(modelArgs.command).toBe('touch changed.txt');
      expect(onConfirmSpy).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.ProceedOnce,
        undefined,
      );
      expect(executeSpy).toHaveBeenCalledOnce();
    });

    it('invalidates ACP approval when ambient Shell cwd moves while pending', async () => {
      const rawCommand = "python -c 'print(1)'";
      let targetDir = '/workspace/one';
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const executeSpy = vi.fn();
      const invocation = {
        params: { command: rawCommand },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command: rawCommand,
          rootCommand: 'python',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue(rawCommand),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(4);
      mockConfig.getTargetDir = vi.fn(() => targetDir);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      vi.mocked(mockClient.requestPermission).mockImplementation(async () => {
        targetDir = '/workspace/two';
        return {
          outcome: {
            outcome: 'selected',
            optionId: core.ToolConfirmationOutcome.ProceedOnce,
          },
        };
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-cwd-stale',
                  name: core.ToolNames.SHELL,
                  args: { command: rawCommand },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'inspect through wrapper' }],
      });

      expect(invocation.params).toEqual({
        command: rawCommand,
        directory: '/workspace/one',
      });
      expect(onConfirmSpy).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        expect.objectContaining({
          cancelMessage: expect.stringContaining('no longer valid'),
        }),
      );
      expect(executeSpy).not.toHaveBeenCalled();
    });

    it('revalidates Plan shell context after a pending permission hook', async () => {
      const rawCommand = "python -c 'print(1)'";
      let revision = 4;
      const executeSpy = vi.fn();
      const invocation = {
        params: { command: rawCommand },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell',
          command: rawCommand,
          rootCommand: 'python',
          onConfirm: vi.fn().mockResolvedValue(undefined),
        }),
        getDescription: vi.fn().mockReturnValue(rawCommand),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.getApprovalModeRevision = vi.fn(() => revision);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      hookBus({
        PermissionRequest: () => {
          revision++;
          return {};
        },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-plan-hook-stale',
                  name: core.ToolNames.SHELL,
                  args: { command: rawCommand },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'inspect through wrapper' }],
      });

      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining('no longer valid'),
          }),
        }),
      );
    });

    it('returns permission error for disabled tools (L1 isToolEnabled check)', async () => {
      const executeSpy = vi.fn();
      const invocation = {
        params: { path: '/tmp/file.txt' },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Need permission',
          prompt: 'Allow?',
          onConfirm: vi.fn(),
        }),
        getDescription: vi.fn().mockReturnValue('Write file'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: 'write_file',
        kind: core.Kind.Edit,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      // Mock a PermissionManager that denies the tool
      mockConfig.getPermissionManager = vi.fn().mockReturnValue({
        isToolEnabled: vi.fn().mockResolvedValue(false),
        findMatchingDenyRule: vi.fn().mockReturnValue('write_file'),
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-denied',
                  name: 'write_file',
                  args: { path: '/tmp/file.txt' },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'write something' }],
      });

      // Tool should NOT have been executed
      expect(executeSpy).not.toHaveBeenCalled();
      // No permission dialog should have been opened
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining(
              'Matching deny rule: "write_file"',
            ),
          }),
        }),
      );
    });

    it.each([
      { askRule: true, prompted: true },
      { askRule: false, prompted: false },
    ])(
      'AUTO_EDIT honours a permissions.ask rule (askRule=$askRule) (#16795)',
      async ({ askRule, prompted }) => {
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'contents',
          returnDisplay: 'contents',
        });
        const invocation = {
          params: { path: '/home/u/.qwen/settings.json' },
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'info',
            title: 'Read file',
            prompt: 'Allow?',
            onConfirm: vi.fn(),
          }),
          getDescription: vi.fn().mockReturnValue('Read settings'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: executeSpy,
        };
        mockToolRegistry.getTool.mockReturnValue({
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue(invocation),
        });
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.AUTO_EDIT);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue({
          isToolEnabled: vi.fn().mockResolvedValue(true),
          hasRelevantRules: vi.fn().mockReturnValue(true),
          evaluate: vi.fn().mockResolvedValue('ask'),
          hasMatchingAskRule: vi.fn().mockReturnValue(askRule),
          findMatchingDenyRule: vi.fn(),
        });
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-auto-edit-ask',
                    name: 'read_file',
                    args: { path: '/home/u/.qwen/settings.json' },
                  },
                ],
              },
            },
          ]),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'read settings' }],
        });

        if (prompted) {
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        } else {
          expect(mockClient.requestPermission).not.toHaveBeenCalled();
          expect(executeSpy).toHaveBeenCalledOnce();
        }
      },
    );

    it('threads MCP permission aliases into the L1 isToolEnabled gate', async () => {
      // A legacy-spelled MCP deny can only name the registered provider-safe
      // tool through the tool's advertised permissionAliases. The ACP L1 gate
      // must resolve the same channel the scheduler's gate does (#10199);
      // the invocation (and its L4 alias channel) is only built AFTER this
      // check, so the aliases have to come from the tool itself.
      const mcpTool = new core.DiscoveredMCPTool(
        {} as never,
        'foo.bar',
        'search',
        'description',
        {},
      );
      expect(mcpTool.permissionAliases).toEqual(['mcp__foo.bar__search']);
      const buildSpy = vi.spyOn(mcpTool, 'build');

      mockToolRegistry.getTool.mockReturnValue(mcpTool);
      mockToolRegistry.getPermissionAliases = vi.fn(
        () => mcpTool.permissionAliases,
      );
      mockToolRegistry.getMcpToolIdentity = vi.fn(() => ({
        serverName: mcpTool.serverName,
        serverToolName: mcpTool.serverToolName,
      }));
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      const pm = new core.PermissionManager({
        getPermissionsAllow: () => [],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => ['mcp__foo.bar__search'],
        getApprovalMode: () => ApprovalMode.DEFAULT,
      });
      pm.initialize();
      const isToolEnabled = vi.spyOn(pm, 'isToolEnabled');
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(pm);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-mcp-disabled',
                  name: mcpTool.name,
                  args: {},
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'call the mcp tool' }],
      });

      expect(isToolEnabled).toHaveBeenCalledWith(
        mcpTool.name,
        mcpTool.permissionAliases,
        { serverName: 'foo.bar', serverToolName: 'search' },
      );
      // The L1 gate refused up front: the invocation was never built.
      expect(buildSpy).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining('mcp__foo.bar__search'),
          }),
        }),
      );
    });

    it('respects permission-request hook allow decisions without opening ACP permission dialog', async () => {
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const invocation = {
        params: { path: '/tmp/original.txt' },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Need permission',
          prompt: 'Allow?',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue('Inspect file'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn((params: Record<string, unknown>) => ({
          ...invocation,
          params,
        })),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      hookBus({
        PermissionRequest: allowOutput({
          updatedInput: { path: '/tmp/updated.txt' },
        }),
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-2',
                  name: 'read_file',
                  args: { path: '/tmp/original.txt' },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run tool' }],
      });

      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(onConfirmSpy).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.ProceedOnce,
      );
      // Rebuilt from the replacement rather than patched in place.
      expect(tool.build).toHaveBeenCalledWith({ path: '/tmp/updated.txt' });
      expect(invocation.params).toEqual({ path: '/tmp/original.txt' });
      expect(executeSpy).toHaveBeenCalled();
    });

    it.each([
      ['live update', 'live', true],
      ['history replay', 'replay', false],
      ['failed replacement', 'failed', true],
      ['mode transition', 'cleared', false],
      ['empty plan update', 'empty-entries', false],
      ['plan update without identity', 'missing-meta', false],
    ] as const)(
      'keeps exit_plan_mode approval revision correct after %s',
      async (_label, revisionSource, expectsRevision) => {
        enableSessionWorkflowRevisionContext();
        let mode = ApprovalMode.PLAN;
        const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
        const executeSpy = vi.fn().mockImplementation(async () => {
          const updatesBeforeExecute = vi
            .mocked(mockClient.sessionUpdate)
            .mock.calls.filter(
              ([params]) =>
                params.update.sessionUpdate === 'current_mode_update',
            );
          expect(mode).toBe(ApprovalMode.PLAN);
          expect(updatesBeforeExecute).toHaveLength(0);
          mode = ApprovalMode.DEFAULT;
          return { llmContent: 'approved', returnDisplay: 'approved' };
        });
        const invocation = {
          params: { plan: 'Original plan' },
          requiresUserInteraction: vi.fn().mockReturnValue(true),
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'plan',
            title: 'Approve plan',
            plan: 'Original plan',
            hideAlwaysAllow: true,
            onConfirm: onConfirmSpy,
          }),
          getDescription: vi.fn().mockReturnValue('Plan:'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: executeSpy,
        };
        const tool = {
          name: core.ToolNames.EXIT_PLAN_MODE,
          kind: core.Kind.Think,
          build: vi.fn().mockReturnValue(invocation),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn(() => mode);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        const hooks = hookBus({
          PermissionRequest: allowOutput({
            updatedInput: { plan: 'Hook-replaced plan' },
          }),
        });
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-exit-plan',
                    name: core.ToolNames.EXIT_PLAN_MODE,
                    args: { plan: 'Original plan' },
                  },
                ],
              },
            },
          ]),
        );
        const planUpdate: SessionUpdate = {
          sessionUpdate: 'plan',
          entries: [
            {
              content: 'Ship',
              priority: 'medium',
              status: 'pending',
              _meta: { qwenTodo: { id: 'ship' } },
            },
          ],
          _meta: {
            qwenSessionWorkflow: true,
            qwenTodoPlan: { id: 'plan-1' },
            qwenTranscript: { planToolCallId: 'todo-call-1' },
          },
        };
        if (revisionSource === 'replay') {
          // A reloaded session replays the previous cycle's todo_write result;
          // the replayed plan update must not bind the next approval.
          await session.replayHistory([
            chatRecord({
              uuid: 'todo-exec-1',
              type: 'tool_result',
              message: {
                parts: [
                  {
                    functionResponse: {
                      name: core.ToolNames.TODO_WRITE,
                      id: 'stale-call',
                      response: {},
                    },
                  },
                ],
              },
              toolCallResult: {
                callId: 'stale-call',
                resultDisplay: {
                  type: 'todo_list',
                  planId: 'stale-plan',
                  todos: [
                    { id: '1', content: 'Done task', status: 'completed' },
                  ],
                },
              },
            }),
          ]);
        } else if (revisionSource === 'empty-entries') {
          await session.sendUpdate({ ...planUpdate, entries: [] });
        } else if (revisionSource === 'missing-meta') {
          await session.sendUpdate({
            sessionUpdate: 'plan',
            entries: planUpdate.entries,
          });
        } else {
          await session.sendUpdate(planUpdate);
        }
        if (revisionSource === 'failed') {
          vi.mocked(mockClient.sessionUpdate).mockRejectedValueOnce(
            new Error('connection lost'),
          );
          await expect(
            session.sendUpdate({
              ...planUpdate,
              _meta: {
                qwenTodoPlan: { id: 'plan-2' },
                qwenTranscript: { planToolCallId: 'todo-call-2' },
              },
            }),
          ).rejects.toThrow('connection lost');
        }
        if (revisionSource === 'cleared') {
          session.clearActiveTodoPlanRevision();
        }

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'approve the plan' }],
        });
        expect(hooks.inputs('PermissionRequest')).toHaveLength(1);

        expect(mockClient.requestPermission).toHaveBeenCalledWith(
          expect.objectContaining({
            options: [
              expect.objectContaining({
                kind: 'allow_once',
                optionId: core.ToolConfirmationOutcome.RestorePrevious,
              }),
              expect.objectContaining({
                kind: 'allow_always',
                optionId: core.ToolConfirmationOutcome.ProceedAlways,
              }),
              expect.objectContaining({
                kind: 'allow_once',
                optionId: core.ToolConfirmationOutcome.ProceedOnce,
              }),
              expect.objectContaining({
                kind: 'reject_once',
                optionId: core.ToolConfirmationOutcome.Cancel,
              }),
            ],
            toolCall: expect.objectContaining({
              kind: 'switch_mode',
              rawInput: { plan: 'Original plan' },
              _meta: expectsRevision
                ? expect.objectContaining({
                    qwenTodoApproval: {
                      planId: 'plan-1',
                      sourceCallId: 'todo-call-1',
                    },
                  })
                : expect.not.objectContaining({
                    qwenTodoApproval: expect.anything(),
                  }),
            }),
          }),
        );
        expect(onConfirmSpy).toHaveBeenCalledWith(
          core.ToolConfirmationOutcome.ProceedOnce,
          { answers: undefined },
        );
        expect(invocation.params).toEqual({ plan: 'Original plan' });
        const modeUpdates = vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.filter(
            ([params]) => params.update.sessionUpdate === 'current_mode_update',
          );
        expect(modeUpdates).toHaveLength(1);
        expect(modeUpdates[0]?.[0].update).toMatchObject({
          currentModeId: ApprovalMode.DEFAULT,
        });
      },
    );

    it.each([
      [
        'Session revision is cleared',
        async () => session.clearActiveTodoPlanRevision(),
      ],
      [
        'Config revision is cleared',
        async () => mockConfig.clearSessionWorkflowPlanRevision?.(),
      ],
      [
        'revision identity is replaced',
        async () =>
          session.sendUpdate({
            sessionUpdate: 'plan',
            entries: [
              {
                content: 'Ship',
                priority: 'medium',
                status: 'pending',
                _meta: { qwenTodo: { id: 'ship' } },
              },
            ],
            _meta: {
              qwenSessionWorkflow: true,
              qwenTodoPlan: { id: 'plan-1' },
              qwenTranscript: { planToolCallId: 'todo-call-2' },
            },
          }),
      ],
    ] as const)(
      'cancels a revision-bound plan exit when the %s',
      async (_label, invalidateRevision) => {
        enableSessionWorkflowRevisionContext();
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
        let resolvePermission!: (
          response: Awaited<
            ReturnType<AgentSideConnection['requestPermission']>
          >,
        ) => void;
        vi.mocked(mockClient.requestPermission).mockReturnValue(
          new Promise((resolve) => {
            resolvePermission = resolve;
          }),
        );
        await session.sendUpdate({
          sessionUpdate: 'plan',
          entries: [
            {
              content: 'Ship',
              priority: 'medium',
              status: 'pending',
              _meta: { qwenTodo: { id: 'ship' } },
            },
          ],
          _meta: {
            qwenSessionWorkflow: true,
            qwenTodoPlan: { id: 'plan-1' },
            qwenTranscript: { planToolCallId: 'todo-call-1' },
          },
        });

        const prompt = runExitPlanModeApprovalPrompt();
        await vi.waitFor(() =>
          expect(mockClient.requestPermission).toHaveBeenCalledOnce(),
        );
        expect(
          vi.mocked(mockClient.requestPermission).mock.calls[0]?.[0].toolCall
            ._meta,
        ).toEqual(
          expect.objectContaining({
            qwenTodoApproval: {
              planId: 'plan-1',
              sourceCallId: 'todo-call-1',
            },
          }),
        );

        await invalidateRevision();
        resolvePermission({
          outcome: {
            outcome: 'selected',
            optionId: core.ToolConfirmationOutcome.ProceedOnce,
          },
        });
        await prompt;

        expect(
          vi
            .mocked(mockClient.sessionUpdate)
            .mock.calls.filter(
              ([params]) =>
                params.update.sessionUpdate === 'current_mode_update',
            ),
        ).toHaveLength(0);
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                response: {
                  error: expect.stringContaining('Workflow revision changed'),
                },
              }),
            }),
          ]),
          expect.objectContaining({
            status: 'cancelled',
            executionStatus: 'not_started',
          }),
        );
      },
    );

    it('rechecks a revision-bound plan exit after the invocation guard', async () => {
      enableSessionWorkflowRevisionContext();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      let resolveGuard!: (decision: { allowed: boolean }) => void;
      const guard = vi.fn().mockReturnValueOnce(
        new Promise((resolve) => {
          resolveGuard = resolve;
        }),
      );
      mockConfig.getToolInvocationGuard = vi.fn().mockReturnValue(guard);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Ship',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'ship' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      const prompt = runExitPlanModeApprovalPrompt();
      await vi.waitFor(() => expect(guard).toHaveBeenCalledOnce());
      session.clearActiveTodoPlanRevision();
      resolveGuard({ allowed: true });
      await prompt;

      expect(
        vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.filter(
            ([params]) => params.update.sessionUpdate === 'current_mode_update',
          ),
      ).toHaveLength(0);
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            functionResponse: expect.objectContaining({
              response: {
                error: expect.stringContaining('Workflow revision changed'),
              },
            }),
          }),
        ]),
        expect.objectContaining({
          status: 'cancelled',
          executionStatus: 'not_started',
        }),
      );
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    });

    it('clears the captured revision when enter_plan_mode execution enters plan mode', async () => {
      enableSessionWorkflowRevisionContext();
      let mode = ApprovalMode.PLAN;
      const executeSpy = vi.fn().mockImplementation(async () => {
        mode = ApprovalMode.PLAN;
        return { llmContent: 'entered', returnDisplay: 'entered' };
      });
      const invocation = {
        params: {},
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn(),
        getDescription: vi.fn().mockReturnValue('Enter plan mode'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: core.ToolNames.ENTER_PLAN_MODE,
        kind: core.Kind.Think,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi.fn(() => mode);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue({});
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-enter-plan',
                  name: core.ToolNames.ENTER_PLAN_MODE,
                  args: {},
                },
              ],
            },
          },
        ]),
      );
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Old cycle',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'old' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'old-plan' },
          qwenTranscript: { planToolCallId: 'old-call' },
        },
      });
      // Leaves Plan without the session's mode change, so the revision stays.
      mode = ApprovalMode.DEFAULT;

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'plan this' }],
      });

      expect(executeSpy).toHaveBeenCalled();
      const request = await runExitPlanModeApprovalPrompt();
      expect(request.toolCall._meta).toEqual(
        expect.not.objectContaining({
          qwenTodoApproval: expect.anything(),
        }),
      );
    });

    it('routes ACP protected L4 allow writes through AUTO review', async () => {
      const cwd = '/repo';
      let denialState = {
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      };
      const baseLlmClient = {
        generateJson: vi.fn().mockResolvedValue({ shouldBlock: false }),
      };
      const getHistoryTail = vi.fn().mockReturnValue([]);
      const permissionManager = {
        isToolEnabled: vi.fn().mockResolvedValue(true),
        hasRelevantRules: vi.fn().mockReturnValue(true),
        evaluate: vi.fn().mockResolvedValue('allow'),
        hasMatchingAskRule: vi.fn().mockReturnValue(false),
        findMatchingDenyRule: vi.fn(),
      };
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const invocation = {
        params: { file_path: '/repo/.qwen/settings.json', content: '{}' },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'edit',
          title: 'Confirm file write',
          fileName: '/repo/.qwen/settings.json',
          fileDiff: 'diff',
          onConfirm: vi.fn(),
        }),
        getDescription: vi.fn().mockReturnValue('Write file'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: core.ToolNames.WRITE_FILE,
        kind: core.Kind.Edit,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
      mockConfig.getTargetDir = vi.fn().mockReturnValue(cwd);
      mockConfig.getCwd = vi.fn().mockReturnValue(cwd);
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockConfig.getAutoModeDenialState = vi
        .fn()
        .mockImplementation(() => denialState);
      mockConfig.setAutoModeDenialState = vi
        .fn()
        .mockImplementation((next: typeof denialState) => {
          denialState = next;
        });
      mockConfig.getBaseLlmClient = vi.fn().mockReturnValue(baseLlmClient);
      mockConfig.getLlmClient = vi
        .fn()
        .mockReturnValue({ ...mockLlmClient, getHistoryTail });
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getModel = vi.fn().mockReturnValue('test-model');
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-protected-write',
                  name: core.ToolNames.WRITE_FILE,
                  args: {
                    file_path: '/repo/.qwen/settings.json',
                    content: '{}',
                  },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run shell command' }],
      });

      expect(permissionManager.evaluate).toHaveBeenCalled();
      expect(getHistoryTail).toHaveBeenCalled();
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(executeSpy).toHaveBeenCalled();
    });

    it('routes ACP Bash(*) protected writes through AUTO review', async () => {
      const cwd = '/repo';
      const command = "echo '{}' > .qwen/settings.json";
      let denialState = {
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      };
      const baseLlmClient = {
        generateJson: vi.fn().mockResolvedValue({ shouldBlock: false }),
      };
      const getHistoryTail = vi.fn().mockReturnValue([]);
      const permissionManager = new core.PermissionManager({
        getPermissionsAllow: () => ['Bash(*)'],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        getCoreTools: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getProjectRoot: () => cwd,
        getCwd: () => cwd,
      });
      permissionManager.initialize();

      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const invocation = {
        params: { command },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell command',
          command,
          rootCommand: 'echo',
          onConfirm: vi.fn(),
        }),
        getDescription: vi.fn().mockReturnValue('Run shell command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
      mockConfig.getTargetDir = vi.fn().mockReturnValue(cwd);
      mockConfig.getCwd = vi.fn().mockReturnValue(cwd);
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockConfig.getAutoModeDenialState = vi
        .fn()
        .mockImplementation(() => denialState);
      mockConfig.setAutoModeDenialState = vi
        .fn()
        .mockImplementation((next: typeof denialState) => {
          denialState = next;
        });
      mockConfig.getBaseLlmClient = vi.fn().mockReturnValue(baseLlmClient);
      mockConfig.getLlmClient = vi
        .fn()
        .mockReturnValue({ ...mockLlmClient, getHistoryTail });
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getModel = vi.fn().mockReturnValue('test-model');
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-protected-shell-write',
                  name: core.ToolNames.SHELL,
                  args: { command },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run shell command' }],
      });

      expect(baseLlmClient.generateJson).toHaveBeenCalled();
      expect(getHistoryTail).toHaveBeenCalled();
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(executeSpy).toHaveBeenCalled();
    });

    it('blocks ACP Bash(*) protected writes when AUTO classifier denies', async () => {
      const cwd = '/repo';
      const command = "echo '{}' > .qwen/settings.json";
      let denialState = {
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      };
      const baseLlmClient = {
        generateJson: vi
          .fn()
          .mockResolvedValueOnce({ shouldBlock: true })
          .mockResolvedValueOnce({
            thinking: 'protected self-modification write',
            shouldBlock: true,
            reason: 'protected write',
          }),
      };
      const getHistoryTail = vi.fn().mockReturnValue([]);
      const permissionManager = new core.PermissionManager({
        getPermissionsAllow: () => ['Bash(*)'],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        getCoreTools: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getProjectRoot: () => cwd,
        getCwd: () => cwd,
      });
      permissionManager.initialize();
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const invocation = {
        params: { command },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell command',
          command,
          rootCommand: 'echo',
          onConfirm: vi.fn(),
        }),
        getDescription: vi.fn().mockReturnValue('Run shell command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
      mockConfig.getTargetDir = vi.fn().mockReturnValue(cwd);
      mockConfig.getCwd = vi.fn().mockReturnValue(cwd);
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockConfig.getAutoModeDenialState = vi
        .fn()
        .mockImplementation(() => denialState);
      mockConfig.setAutoModeDenialState = vi
        .fn()
        .mockImplementation((next: typeof denialState) => {
          denialState = next;
        });
      mockConfig.getBaseLlmClient = vi.fn().mockReturnValue(baseLlmClient);
      mockConfig.getLlmClient = vi
        .fn()
        .mockReturnValue({ ...mockLlmClient, getHistoryTail });
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getModel = vi.fn().mockReturnValue('test-model');
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-protected-shell-write',
                  name: core.ToolNames.SHELL,
                  args: { command },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run shell command' }],
      });

      expect(baseLlmClient.generateJson).toHaveBeenCalled();
      expect(getHistoryTail).toHaveBeenCalled();
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            functionResponse: expect.objectContaining({
              name: core.ToolNames.SHELL,
              response: expect.objectContaining({
                error: expect.stringContaining('protected write'),
              }),
            }),
          }),
        ]),
        expect.objectContaining({ callId: 'call-protected-shell-write' }),
      );
    });

    it('asks when the AUTO classifier is unavailable and can switch to Default', async () => {
      const cwd = '/repo';
      const command = "echo '{}' > .qwen/settings.json";
      let approvalMode = ApprovalMode.AUTO;
      let denialState = {
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      };
      const baseLlmClient = {
        generateJson: vi.fn().mockRejectedValue(new Error('classifier 503')),
      };
      const getHistoryTail = vi.fn().mockReturnValue([]);
      const permissionManager = new core.PermissionManager({
        getPermissionsAllow: () => ['Bash(*)'],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        getCoreTools: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getProjectRoot: () => cwd,
        getCwd: () => cwd,
      });
      permissionManager.initialize();
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const invocation = {
        params: { command },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Confirm shell command',
          command,
          rootCommand: 'echo',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue('Run shell command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi
        .fn()
        .mockImplementation(() => approvalMode);
      mockConfig.setApprovalMode = vi.fn().mockImplementation((mode) => {
        approvalMode = mode;
      });
      mockConfig.getTargetDir = vi.fn().mockReturnValue(cwd);
      mockConfig.getCwd = vi.fn().mockReturnValue(cwd);
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockConfig.getAutoModeDenialState = vi
        .fn()
        .mockImplementation(() => denialState);
      mockConfig.setAutoModeDenialState = vi
        .fn()
        .mockImplementation((next: typeof denialState) => {
          denialState = next;
        });
      mockConfig.getBaseLlmClient = vi.fn().mockReturnValue(baseLlmClient);
      mockConfig.getLlmClient = vi
        .fn()
        .mockReturnValue({ ...mockLlmClient, getHistoryTail });
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getModel = vi.fn().mockReturnValue('test-model');
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: {
          outcome: 'selected',
          optionId: core.ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
        },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-classifier-unavailable',
                  name: core.ToolNames.SHELL,
                  args: { command },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run shell command' }],
      });

      expect(mockClient.requestPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          options: [
            expect.objectContaining({
              optionId: core.ToolConfirmationOutcome.ProceedOnce,
            }),
            expect.objectContaining({
              optionId:
                core.ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
              name: expect.stringContaining('recommended'),
            }),
            expect.objectContaining({
              optionId: core.ToolConfirmationOutcome.Cancel,
            }),
          ],
          toolCall: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                content: expect.objectContaining({
                  text: expect.stringContaining(
                    "Auto Mode couldn't classify this action",
                  ),
                }),
              }),
            ]),
          }),
        }),
      );
      expect(onConfirmSpy).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.ProceedOnce,
        { answers: undefined },
      );
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.DEFAULT,
      );
      expect(approvalMode).toBe(ApprovalMode.DEFAULT);
      expect(executeSpy).toHaveBeenCalled();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'current_mode_update',
            currentModeId: ApprovalMode.DEFAULT,
          }),
        }),
      );
    });

    it('resets AUTO denial counters when the user approves a denialTracking fallback prompt', async () => {
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const setAutoModeDenialState = vi.fn();
      const invocation = {
        params: { command: 'rm /tmp/example' },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Need permission',
          command: 'rm /tmp/example',
          rootCommand: 'rm',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue('Run command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      };
      const tool = {
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue(invocation),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
      mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 20,
        totalUnavailable: 0,
      });
      mockConfig.setAutoModeDenialState = setAutoModeDenialState;
      (
        mockLlmClient as unknown as {
          getHistoryTail: ReturnType<typeof vi.fn>;
        }
      ).getHistoryTail = vi.fn().mockReturnValue([]);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-auto-fallback-hook-approved',
                  name: core.ToolNames.SHELL,
                  args: { command: 'rm /tmp/example' },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run tool' }],
      });

      await vi.waitFor(() => {
        expect(mockClient.requestPermission).toHaveBeenCalled();
        expect(onConfirmSpy).toHaveBeenCalledWith(
          core.ToolConfirmationOutcome.ProceedOnce,
          { answers: undefined },
        );
        expect(setAutoModeDenialState).toHaveBeenCalledWith({
          consecutiveBlock: 0,
          consecutiveUnavailable: 0,
          totalBlock: 0,
          totalUnavailable: 0,
        });
        expect(executeSpy).toHaveBeenCalled();
      });
    });

    it.each([
      {
        label: 'direct destructive escalation',
        command: 'git reset --hard',
        state: { totalBlock: 19 },
        updatedInput: undefined,
        allow: true,
        asks: true,
      },
      {
        label: 'destructive hook replacement',
        command: 'rm /tmp/example',
        state: { totalBlock: 20 },
        updatedInput: { command: 'git reset --hard' },
        allow: true,
        asks: true,
      },
      {
        label: 'ordinary fallback hook allow',
        command: 'rm /tmp/example',
        state: { totalBlock: 20 },
        updatedInput: undefined,
        allow: true,
        asks: false,
      },
      {
        label: 'destructive fallback hook deny',
        command: 'git reset --hard',
        state: { totalBlock: 19 },
        updatedInput: undefined,
        allow: false,
        asks: false,
      },
    ])(
      'keeps ACP manual approval for $label',
      async ({ command, state, updatedInput, allow, asks }) => {
        const { execute, onConfirm } = configureAutoModeShellFallback({
          callId: 'destructive-fallback',
          command,
          denialState: {
            consecutiveBlock: 0,
            consecutiveUnavailable: 0,
            totalUnavailable: 0,
            ...state,
          },
        });
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        const hooks = hookBus({
          PermissionRequest: {
            hookSpecificOutput: {
              decision: { behavior: allow ? 'allow' : 'deny', updatedInput },
            },
          },
        });
        const asked: unknown[] = [];
        vi.mocked(mockClient.requestPermission)
          .mockReset()
          .mockImplementation(async (request) => {
            asked.push({
              ran: execute.mock.calls.length,
              confirmed: onConfirm.mock.calls.length,
              rawInput: request.toolCall.rawInput,
            });
            return {
              outcome: {
                outcome: 'selected',
                optionId: core.ToolConfirmationOutcome.ProceedOnce,
              },
            };
          });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'run tool' }],
        });

        expect(hooks.inputs('PermissionRequest')).toHaveLength(1);
        expect(asked).toEqual(
          asks
            ? [
                {
                  ran: 0,
                  confirmed: 0,
                  rawInput: { command: 'git reset --hard' },
                },
              ]
            : [],
        );
        expect(execute).toHaveBeenCalledTimes(allow ? 1 : 0);
      },
    );

    it('routes an exact ACP retry to manual approval without reclassifying it', async () => {
      const command = 'python -c "print(1)"';
      const { execute, generateJson, getDenialState, onConfirm } =
        configureAutoModeShellFallback({
          callId: 'call-exact-auto-retry',
          command,
          denialState: {
            consecutiveBlock: 1,
            consecutiveUnavailable: 0,
            totalBlock: 1,
            totalUnavailable: 0,
            pendingManualRetryFingerprint: core.getAutoModeActionFingerprint(
              core.ToolNames.SHELL,
              { command },
              '/repo',
            ),
          },
        });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'retry tool' }],
      });

      expect(generateJson).not.toHaveBeenCalled();
      expect(mockClient.requestPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                content: expect.objectContaining({
                  text: expect.stringContaining('previously blocked'),
                }),
              }),
            ]),
          }),
        }),
      );
      const permissionRequest = vi.mocked(mockClient.requestPermission).mock
        .calls[0][0];
      expect(permissionRequest.options).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            optionId:
              core.ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
          }),
        ]),
      );
      expect(onConfirm).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.ProceedOnce,
        { answers: undefined },
      );
      expect(execute).toHaveBeenCalledOnce();
      expect(getDenialState()).toEqual({
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 1,
        totalUnavailable: 0,
      });
    });

    it('routes the current ACP threshold block to manual approval', async () => {
      const command = 'python -c "print(1)"';
      const { execute, generateJson, getDenialState } =
        configureAutoModeShellFallback({
          callId: 'call-current-threshold',
          command,
          denialState: {
            consecutiveBlock: 2,
            consecutiveUnavailable: 0,
            totalBlock: 2,
            totalUnavailable: 0,
          },
          classifierResults: [
            { shouldBlock: true },
            {
              thinking: 'confirmed',
              shouldBlock: true,
              reason: 'unsafe command',
            },
          ],
        });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run tool' }],
      });

      expect(generateJson).toHaveBeenCalledTimes(2);
      expect(mockClient.requestPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                content: expect.objectContaining({
                  text: expect.stringContaining('consecutive denial limit'),
                }),
              }),
            ]),
          }),
        }),
      );
      expect(execute).toHaveBeenCalledOnce();
      expect(getDenialState()).toEqual({
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 3,
        totalUnavailable: 0,
      });
    });
  });
});
