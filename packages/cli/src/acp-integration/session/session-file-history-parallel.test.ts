/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  agentTelemetry,
  runAcpToolBatchSpy,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  session,
  mockChatRecordingService,
  mockFileHistoryService,
  mockLlmClient,
  mockToolRegistry,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import * as core from '@qwen-code/qwen-code-core';
import type { FunctionCall, Part } from '@google/genai';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const makeLatestSnapshot = (promptId: string): core.FileHistorySnapshot => ({
  promptId,
  timestamp: new Date('2026-06-13T00:00:00.000Z'),
  trackedFileBackups: {
    'a.txt': {
      backupFileName: 'backup-a',
      version: 1,
      backupTime: new Date('2026-06-13T00:00:01.000Z'),
    },
  },
});

const registerMockEditTool = (onExecute: () => void) => {
  const execute = vi.fn().mockImplementation(async () => {
    onExecute();
    return { llmContent: 'edited', returnDisplay: 'edited' };
  });
  const tool = {
    name: 'edit',
    displayName: 'Edit',
    kind: core.Kind.Edit,
    isOutputMarkdown: false,
    canUpdateOutput: false,
    schema: { name: 'edit', description: 'edit', parametersJsonSchema: {} },
    build: vi.fn((params: Record<string, unknown> = {}) => ({
      params,
      getDefaultPermission: vi.fn().mockResolvedValue('allow'),
      getDescription: () => 'edit /tmp/a.txt',
      toolLocations: () => [{ path: '/tmp/a.txt' }],
      execute,
    })),
  };
  mockToolRegistry.getTool.mockImplementation((name: string) =>
    name === 'edit' ? tool : undefined,
  );
  mockConfig.getApprovalMode = vi.fn().mockReturnValue(core.ApprovalMode.YOLO);
  return execute;
};

describe('Session parallel file-history snapshot', () => {
  setupSessionTests();

  it('sends the first LLM request while makeSnapshot is still pending and awaits it before tool execution (legacy loop)', async () => {
    pinLegacyLoop();
    const events: string[] = [];
    const snapshotDeferred = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        events.push('makeSnapshot:start');
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
        events.push('makeSnapshot:done');
      },
    );
    mockChatRecordingService.recordFileHistorySnapshot.mockImplementation(
      () => {
        events.push('recordSnapshot');
      },
    );

    const executeTool = registerMockEditTool(() => {
      events.push('tool:execute');
    });

    let sendCalls = 0;
    mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
      sendCalls++;
      events.push(`llm:send:${sendCalls}`);
      if (sendCalls === 1) {
        return createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: {
                          id: 'call-edit-1',
                          name: 'edit',
                          args: { file_path: '/tmp/a.txt' },
                        },
                      },
                    ],
                  },
                },
              ],
              functionCalls: [
                {
                  id: 'call-edit-1',
                  name: 'edit',
                  args: { file_path: '/tmp/a.txt' },
                },
              ],
            },
          },
        ]);
      }
      return createEmptyStream();
    });

    const promptPromise = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'please edit a.txt' }],
    });

    // The first LLM request must be dispatched before makeSnapshot settles.
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    });
    expect(events).toEqual(['makeSnapshot:start', 'llm:send:1']);
    expect(
      mockChatRecordingService.recordFileHistorySnapshot,
    ).not.toHaveBeenCalled();

    // Give the stream loop a chance to advance; tool execution must still wait.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(executeTool).not.toHaveBeenCalled();

    snapshotDeferred.resolve();
    const result = await promptPromise;

    expect(result.stopReason).toBe('end_turn');
    expect(executeTool).toHaveBeenCalledOnce();
    expect(
      mockChatRecordingService.recordFileHistorySnapshot,
    ).toHaveBeenCalledWith(snapshots[0]);
    expect(events.indexOf('llm:send:1')).toBeLessThan(
      events.indexOf('makeSnapshot:done'),
    );
    expect(events.indexOf('makeSnapshot:done')).toBeLessThan(
      events.indexOf('recordSnapshot'),
    );
    expect(events.indexOf('recordSnapshot')).toBeLessThan(
      events.indexOf('tool:execute'),
    );
  });

  it('sends the first LLM request while makeSnapshot is pending and awaits it before shared tool batch', async () => {
    const events: string[] = [];
    const snapshotDeferred = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];

    mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(true);
    mockConfig.isEventBusAgentLoopEnabled = vi.fn().mockReturnValue(false);
    agentTelemetry.getActiveInteractionSpan.mockReturnValue(
      agentTelemetry.span,
    );
    Object.assign(mockLlmClient, {
      admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
    });

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        events.push('makeSnapshot:start');
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
        events.push('makeSnapshot:done');
      },
    );
    mockChatRecordingService.recordFileHistorySnapshot.mockImplementation(
      () => {
        events.push('recordSnapshot');
      },
    );

    const executeTool = registerMockEditTool(() => {
      events.push('tool:execute');
    });
    runAcpToolBatchSpy.mockImplementation(async (_host, { requests }) => {
      const results = [];
      for (const request of requests) {
        const output = await mockToolRegistry
          .getTool(request.name)
          .build(request.args)
          .execute(new AbortController().signal);
        const part: Part = {
          functionResponse: {
            id: request.callId,
            name: request.name,
            response: { output: output.llmContent },
          },
        };
        results.push({
          request,
          executionRequest: request,
          response: {
            callId: request.callId,
            responseParts: [part],
            resultDisplay: output.returnDisplay,
            executionStatus: 'success',
          },
          status: 'success',
          origin: 'executed',
        });
      }
      return {
        parts: results.flatMap(({ response }) => response.responseParts),
        results,
        stopAfterPermissionCancel: false,
      };
    });

    const fc: FunctionCall = {
      id: 'call-shared-edit',
      name: 'edit',
      args: { file_path: '/tmp/a.txt' },
    };
    let sendCalls = 0;
    const send = vi.fn().mockImplementation(() => {
      sendCalls++;
      events.push(`llm:send:${sendCalls}`);
      if (sendCalls === 1) {
        return (async function* () {
          yield {
            type: core.LlmEventType.ToolCallRequest,
            value: {
              callId: fc.id!,
              name: fc.name!,
              args: fc.args ?? {},
              isClientInitiated: false,
              prompt_id: 'test-session-id########1',
            },
            functionCall: fc,
          };
          yield {
            type: core.LlmEventType.Finished,
            value: { reason: FinishReason.STOP },
          };
        })();
      }
      return (async function* () {
        yield {
          type: core.LlmEventType.Finished,
          value: { reason: FinishReason.STOP },
        };
      })();
    });
    Object.assign(mockLlmClient, { sendMessageStream: send });

    const promptPromise = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'shared edit' }],
    });

    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledTimes(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(executeTool).not.toHaveBeenCalled();

    snapshotDeferred.resolve();
    const result = await promptPromise;

    expect(result.stopReason).toBe('end_turn');
    expect(executeTool).toHaveBeenCalledOnce();
    expect(
      mockChatRecordingService.recordFileHistorySnapshot,
    ).toHaveBeenCalledWith(snapshots[0]);
    expect(events).toContain('recordSnapshot');
    expect(events.indexOf('llm:send:1')).toBeLessThan(
      events.indexOf('makeSnapshot:done'),
    );
    expect(events.indexOf('recordSnapshot')).toBeLessThan(
      events.indexOf('tool:execute'),
    );
  });

  it('passes beforeStopHooks on the shared agent loop so Stop hooks wait for an in-flight makeSnapshot', async () => {
    vi.mocked(mockConfig.isUnifiedAgentLoopEnabled).mockReturnValue(true);
    const snapshotDeferred = createDeferred();
    const stopHookEntered = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];
    const events: string[] = [];

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        events.push('makeSnapshot:start');
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
        events.push('makeSnapshot:done');
      },
    );
    mockChatRecordingService.recordFileHistorySnapshot.mockImplementation(
      () => {
        events.push('recordSnapshot');
      },
    );

    const send = vi
      .fn()
      .mockImplementation(
        (
          _req: unknown,
          _signal: unknown,
          _promptId: unknown,
          options?: { beforeStopHooks?: () => Promise<void> },
        ) =>
          (async function* () {
            events.push('llm:send:1');
            stopHookEntered.resolve();
            // Mirror LlmClient.sendMessageStream: await options.beforeStopHooks
            // before dispatching the Stop hook.
            await options?.beforeStopHooks?.();
            events.push('stopHook:dispatch');
            yield {
              type: core.LlmEventType.Finished,
              value: { reason: FinishReason.STOP },
            };
          })(),
      );
    Object.assign(mockLlmClient, { sendMessageStream: send });

    const promptPromise = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'shared text with stop hook' }],
    });

    await stopHookEntered.promise;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).not.toContain('stopHook:dispatch');
    expect(events).toContain('llm:send:1');

    snapshotDeferred.resolve();
    const result = await promptPromise;

    expect(result.stopReason).toBe('end_turn');
    expect(send.mock.calls[0]?.[3]?.beforeStopHooks).toBeTypeOf('function');
    expect(events).toContain('recordSnapshot');
    expect(events).toContain('stopHook:dispatch');
    expect(events.indexOf('llm:send:1')).toBeLessThan(
      events.indexOf('makeSnapshot:done'),
    );
    expect(events.indexOf('recordSnapshot')).toBeLessThan(
      events.indexOf('stopHook:dispatch'),
    );
  });

  it('swallows makeSnapshot rejections and synchronous throws without leaking unhandled rejections or blocking tools', async () => {
    pinLegacyLoop();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const executeTool = registerMockEditTool(() => {});

      const runWithFailure = async (mode: 'reject' | 'throw') => {
        if (mode === 'reject') {
          mockFileHistoryService.makeSnapshot.mockRejectedValueOnce(
            new Error('disk full'),
          );
        } else {
          mockFileHistoryService.makeSnapshot.mockImplementationOnce(() => {
            throw new Error('sync snapshot error');
          });
        }
        let call = 0;
        mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
          call++;
          if (call === 1) {
            return createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            functionCall: {
                              id: `call-${mode}`,
                              name: 'edit',
                              args: { file_path: '/tmp/a.txt' },
                            },
                          },
                        ],
                      },
                    },
                  ],
                  functionCalls: [
                    {
                      id: `call-${mode}`,
                      name: 'edit',
                      args: { file_path: '/tmp/a.txt' },
                    },
                  ],
                },
              },
            ]);
          }
          return createEmptyStream();
        });

        const res = await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: `trigger ${mode}` }],
        });
        expect(res.stopReason).toBe('end_turn');
      };

      await runWithFailure('reject');
      expect(mockFileHistoryService.makeSnapshot).toHaveBeenCalledTimes(1);
      await runWithFailure('throw');
      expect(mockFileHistoryService.makeSnapshot).toHaveBeenCalledTimes(2);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(executeTool).toHaveBeenCalledTimes(2);
      expect(
        mockChatRecordingService.recordFileHistorySnapshot,
      ).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('awaits an in-flight makeSnapshot before completing a text-only turn', async () => {
    pinLegacyLoop();
    const snapshotDeferred = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
      },
    );
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'done' }] } }],
          },
        },
      ]),
    );

    let promptSettled = false;
    const promptPromise = session
      .prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'text only' }],
      })
      .finally(() => {
        promptSettled = true;
      });

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(promptSettled).toBe(false);

    snapshotDeferred.resolve();
    const result = await promptPromise;
    expect(result.stopReason).toBe('end_turn');
    expect(
      mockChatRecordingService.recordFileHistorySnapshot,
    ).toHaveBeenCalledWith(snapshots[0]);
  });

  it('records live translation checkpoint before streaming model text when recording is disabled with mods enabled', async () => {
    pinLegacyLoop();
    vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(undefined);
    const events: string[] = [];
    const snapshotDeferred = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        events.push('makeSnapshot:start');
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
      },
    );
    const mockMods = {
      admit: vi.fn().mockResolvedValue(undefined),
      recordLiveTranslationCheckpoint: vi.fn(() => {
        events.push('liveCheckpoint');
      }),
      observeModelText: vi.fn(() => {
        events.push('observeModelText');
      }),
      settleModelText: vi.fn(),
      rememberCompletedReply: vi.fn(),
      startTurn: vi.fn().mockReturnValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    (session as unknown as { mods?: unknown }).mods = mockMods;

    mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
      events.push('llm:send');
      return createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'hello' }] } }],
          },
        },
      ]);
    });

    const promptPromise = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'mod prompt' }],
    });

    await vi.waitFor(() => {
      expect(events).toEqual(['makeSnapshot:start']);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();

    snapshotDeferred.resolve();
    const result = await promptPromise;
    expect(result.stopReason).toBe('end_turn');
    expect(mockMods.recordLiveTranslationCheckpoint).toHaveBeenCalledOnce();
    expect(events.indexOf('liveCheckpoint')).toBeLessThan(
      events.indexOf('llm:send'),
    );
    expect(events.indexOf('liveCheckpoint')).toBeLessThan(
      events.indexOf('observeModelText'),
    );
  });

  it('settles an in-flight makeSnapshot before returning on cancellation', async () => {
    pinLegacyLoop();
    const snapshotDeferred = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
      },
    );
    Object.assign(mockChat, { getUserContentPushCount: vi.fn(() => 0) });
    mockChat.sendMessageStream = vi.fn().mockImplementation(
      (_model: string, request: { config: { abortSignal: AbortSignal } }) =>
        new Promise((_resolve, reject) => {
          request.config.abortSignal.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );

    let promptSettled = false;
    const promptPromise = session
      .prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'cancel me' }],
      })
      .finally(() => {
        promptSettled = true;
      });

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    });
    const cancelPromise = session.cancelPendingPrompt();

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(promptSettled).toBe(false);

    snapshotDeferred.resolve();
    const [result] = await Promise.all([promptPromise, cancelPromise]);
    expect(result.stopReason).toBe('cancelled');
    expect(
      mockChatRecordingService.recordFileHistorySnapshot,
    ).toHaveBeenCalledWith(snapshots[0]);
  });

  it('settles an in-flight makeSnapshot before rethrowing a stream error', async () => {
    pinLegacyLoop();
    const snapshotDeferred = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
      },
    );
    mockChat.sendMessageStream = vi
      .fn()
      .mockRejectedValue(new Error('upstream 500'));

    let promptSettled = false;
    const promptPromise = session
      .prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'fail me' }],
      })
      .finally(() => {
        promptSettled = true;
      });
    // Attach a no-op rejection handler so Node does not flag unhandledRejection
    // while we assert that settlement waits for snapshotDeferred.
    void promptPromise.catch(() => {});

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(promptSettled).toBe(false);

    snapshotDeferred.resolve();
    await expect(promptPromise).rejects.toThrow('upstream 500');
    expect(
      mockChatRecordingService.recordFileHistorySnapshot,
    ).toHaveBeenCalledWith(snapshots[0]);
  });

  it('retains rewindDaemonPromptIds when recording is disabled and makeSnapshot resolves asynchronously', async () => {
    pinLegacyLoop();
    vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(undefined);
    const snapshotDeferred = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
      },
    );
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());

    const promptPromise = session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'no recorder prompt' }],
      },
      { version: 1, sessionId: 'test-session-id', promptId: 'daemon-async-1' },
    );

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    });
    snapshotDeferred.resolve();
    const result = await promptPromise;

    expect(result.stopReason).toBe('end_turn');
    expect(snapshots).toHaveLength(1);
    expect(session.getRewindDaemonPromptId(snapshots[0]!.promptId)).toBe(
      'daemon-async-1',
    );
  });

  it('settles an in-flight makeSnapshot via the outer finally when a pre-try step throws', async () => {
    pinLegacyLoop();
    const snapshotDeferred = createDeferred();
    const snapshots: core.FileHistorySnapshot[] = [];

    mockFileHistoryService.getSnapshots.mockImplementation(() => snapshots);
    mockFileHistoryService.makeSnapshot.mockImplementation(
      async (promptId: string) => {
        await snapshotDeferred.promise;
        snapshots.push(makeLatestSnapshot(promptId));
      },
    );

    // Keep chatRecordingService enabled so the synchronous live-checkpoint
    // settle does not run, and throw inside mods.startTurn before the inner try.
    const throwingMods = {
      admit: vi.fn().mockResolvedValue(undefined),
      startTurn: vi.fn(() => {
        throw new Error('pre-try mod failure');
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    (session as unknown as { mods?: unknown }).mods = throwingMods;

    let promptSettled = false;
    const promptPromise = session
      .prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'pre-try fail' }],
      })
      .finally(() => {
        promptSettled = true;
      });
    void promptPromise.catch(() => {});

    await vi.waitFor(() => {
      expect(throwingMods.startTurn).toHaveBeenCalledOnce();
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(promptSettled).toBe(false);

    snapshotDeferred.resolve();
    await expect(promptPromise).rejects.toThrow('pre-try mod failure');
    expect(
      mockChatRecordingService.recordFileHistorySnapshot,
    ).toHaveBeenCalledWith(snapshots[0]);
  });
});
