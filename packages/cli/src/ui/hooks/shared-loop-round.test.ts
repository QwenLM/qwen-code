/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ApprovalMode,
  BaseDeclarativeTool,
  BaseToolInvocation,
  Config,
  FileReadCache,
  Kind,
  SendMessageType,
  ToolNames,
  ToolRegistry,
  type LlmClient,
  type ToolCallRequestInfo,
  type ToolInvocation,
  type ToolResult,
} from '@qwen-code/qwen-code-core';
import { getToolCallFingerprint } from '@qwen-code/qwen-code-core/core/toolCallIdUtils.js';
import {
  createSchedulerExecutor,
  type AgentLoopToolExecutor,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import * as interactiveModSession from '../../services/interactive-mod-session.js';
import {
  startInkSharedLoopRound,
  startSharedLoopRound,
  type SharedLoopRoundOptions,
} from './shared-loop-round.js';

const call = (callId: string) => ({
  type: 'tool_call_request',
  value: {
    callId,
    providerCallId: callId,
    name: 'read_file',
    args: {},
    isClientInitiated: false,
    prompt_id: 'p1',
  },
});

const clientYielding = (events: Array<Record<string, unknown> | Error>) =>
  ({
    sendMessageStream: vi.fn(async function* () {
      for (const event of events) {
        if (event instanceof Error) throw event;
        yield event;
      }
    }),
    recordCompletedToolCall: vi.fn(),
  }) as unknown as LlmClient;

const config = {
  getSessionId: () => 'session',
  getToolOutputBatchBudget: () => Number.POSITIVE_INFINITY,
  getChatRecordingService: () => undefined,
} as unknown as Config;

const round = {
  parts: [{ text: 'hi' }],
  promptId: 'p1',
  options: { type: SendMessageType.UserQuery },
};

/** An executor that runs each call to an `ok` result. */
const okExecutor = () => {
  const run = vi.fn(
    async (
      requests: ToolCallRequestInfo[],
      _signal: AbortSignal,
      hooks: Parameters<AgentLoopToolExecutor['run']>[2],
    ) =>
      requests.flatMap((request) =>
        hooks.beforeLaunch(request, [])
          ? [
              {
                status: 'success' as const,
                request,
                response: {
                  callId: request.callId,
                  responseParts: [
                    {
                      functionResponse: {
                        id: request.callId,
                        name: request.name,
                        response: { output: 'ok' },
                      },
                    },
                  ],
                  resultDisplay: 'ok',
                  error: undefined,
                  errorType: undefined,
                },
              },
            ]
          : [],
      ),
  );
  return { run };
};

describe.each([false, true])('startSharedLoopRound (kernel=%s)', (kernel) => {
  const start = (
    client: LlmClient,
    extra: Partial<SharedLoopRoundOptions> = {},
  ) =>
    startSharedLoopRound(client, round, {
      config,
      signal: new AbortController().signal,
      toolSignal: new AbortController().signal,
      deferRecording: true,
      useEventBus: kernel,
      onModelEvent: () => {},
      ...extra,
    });

  it("runs the round's batch on what the turn hands it, under the tool signal", async () => {
    const toolSignal = new AbortController().signal;
    const shared = start(clientYielding([call('fresh'), call('replayed')]), {
      toolSignal,
    });
    expect((await shared.model).calls.map(({ callId }) => callId)).toEqual([
      'fresh',
      'replayed',
    ]);
    const executor = okExecutor();
    const results: string[] = [];
    const batch = await shared.runBatch({
      executor,
      handled: new Map([['replayed', getToolCallFingerprint('read_file', {})]]),
      responded: new Set(),
      onToolResult: ({ request, origin }) => {
        results.push(`${request.callId}:${origin}`);
      },
    });
    // The handled call is answered as a replay; only the other one runs.
    expect(executor.run).toHaveBeenCalledOnce();
    expect(executor.run.mock.calls[0][0].map(({ callId }) => callId)).toEqual([
      'fresh',
    ]);
    expect(executor.run.mock.calls[0][1]).toBe(toolSignal);
    expect(results).toEqual(['replayed:replayed', 'fresh:executed']);
    expect(batch.responses?.map(({ callId }) => callId)).toEqual([
      'fresh',
      'replayed',
    ]);
  });

  it('runs the tools under the signal the batch brings, behind its launch check', async () => {
    const toolSignal = new AbortController().signal;
    const shared = start(clientYielding([call('first'), call('second')]), {
      deferRecording: false,
    });
    await shared.model;
    const executor = okExecutor();
    const results: string[] = [];
    const batch = await shared.runBatch({
      executor,
      handled: new Map(),
      responded: new Set(),
      toolSignal,
      beforeToolLaunch: ({ callId }) => callId === 'first',
      onToolResult: ({ request, origin }) => {
        results.push(`${request.callId}:${origin}`);
      },
    });
    expect(executor.run.mock.calls[0][1]).toBe(toolSignal);
    expect(results).toEqual(['first:executed', 'second:skipped']);
    // The batch recorded its results instead of leaving them to the turn.
    expect(batch.responses?.map(({ record }) => record)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('runs the tools in the async context the batch was handed over in', async () => {
    const turn = new AsyncLocalStorage<string>();
    const shared = start(clientYielding([call('c1')]));
    await shared.model;
    const executor = okExecutor();
    const contexts: Array<string | undefined> = [];
    await turn.run('batch', () =>
      shared.runBatch({
        executor: {
          run: (requests, signal, hooks) => {
            contexts.push(turn.getStore());
            return executor.run(requests, signal, hooks);
          },
        },
        handled: new Map(),
        responded: new Set(),
        onToolResult: () => {},
      }),
    );
    expect(contexts).toEqual(['batch']);
  });

  it('skips the batch, replays included, when the turn closes the round', async () => {
    const responded = new Set<string>();
    const onToolResult = vi.fn();
    const shared = start(clientYielding([call('c1')]));
    await shared.model;
    await shared.close();
    // A batch handed over after the close finds the run already ended.
    const executor = okExecutor();
    await expect(
      shared.runBatch({
        executor,
        handled: new Map(),
        responded,
        onToolResult,
      }),
    ).resolves.toEqual({ parts: [], stop: 'surface_ended' });
    expect(executor.run).not.toHaveBeenCalled();
    expect(onToolResult).not.toHaveBeenCalled();
    expect(responded.size).toBe(0);
  });

  it("rejects the round's model with the failure of its request", async () => {
    const shared = start(
      clientYielding([{ type: 'content', value: 'a' }, new Error('down')]),
    );
    await expect(shared.model).rejects.toThrow('down');
    await expect(shared.close()).resolves.toBeUndefined();
  });

  it('ends without a batch for a round with no calls', async () => {
    const shared = start(clientYielding([{ type: 'content', value: 'a' }]));
    expect(await shared.model).toEqual({ calls: [] });
    await expect(
      shared.runBatch({
        executor: okExecutor(),
        handled: new Map(),
        responded: new Set(),
        onToolResult: () => {},
      }),
    ).resolves.toEqual({ parts: [] });
  });
});

describe('startSharedLoopRound streaming tool dispatch (ALS handoff + close cleanup)', () => {
  class CountingReadTool extends BaseDeclarativeTool<
    { file_path: string },
    ToolResult
  > {
    constructor(
      private readonly cfg: Config,
      private readonly onExecute: (
        filePath: string,
        signal: AbortSignal,
      ) => Promise<ToolResult>,
    ) {
      super(ToolNames.READ_FILE, 'ReadFile', 'Counting read tool', Kind.Read, {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      });
    }

    protected createInvocation(params: {
      file_path: string;
    }): ToolInvocation<{ file_path: string }, ToolResult> {
      const { cfg, onExecute } = this;
      return new (class extends BaseToolInvocation<
        { file_path: string },
        ToolResult
      > {
        override getDescription(): string {
          return params.file_path;
        }
        override async getDefaultPermission() {
          return 'allow' as const;
        }
        async execute(signal: AbortSignal): Promise<ToolResult> {
          const result = await onExecute(params.file_path, signal);
          if (!signal.aborted && !result.error) {
            cfg
              .getFileReadCache()
              .recordRead(params.file_path, statSync(params.file_path), {
                full: true,
                cacheable: true,
              });
          }
          return result;
        }
      })(params);
    }
  }

  function makeRealConfig(dir: string, cache: FileReadCache): Config {
    const cfg = new Config({
      sessionId: 'shared-loop-stream-test',
      targetDir: dir,
      cwd: dir,
      debugMode: false,
      approvalMode: ApprovalMode.DEFAULT,
      chatRecording: false,
      streamingToolDispatch: true,
    });
    vi.spyOn(cfg, 'getFileReadCache').mockReturnValue(cache);
    return cfg;
  }

  it('preserves streaming dispatch context across runBatch AsyncLocalStorage.snapshot so CoreToolScheduler claims the early read without re-running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-shared-loop-stream-'));
    try {
      const fileA = join(dir, 'a.txt');
      writeFileSync(fileA, 'hello', 'utf8');
      const cache = new FileReadCache();
      const realConfig = makeRealConfig(dir, cache);
      let execCount = 0;
      let streamDone = false;
      let startedBeforeStreamDone = false;

      const registry = new ToolRegistry(realConfig);
      registry.registerTool(
        new CountingReadTool(realConfig, async () => {
          execCount++;
          if (!streamDone) startedBeforeStreamDone = true;
          return { llmContent: 'early-payload', returnDisplay: 'early' };
        }),
      );
      vi.spyOn(realConfig, 'getToolRegistry').mockReturnValue(registry);

      const client = {
        sendMessageStream: vi.fn(async function* () {
          yield {
            type: 'tool_call_request',
            value: {
              callId: 'c1',
              providerCallId: 'c1',
              name: ToolNames.READ_FILE,
              args: { file_path: fileA },
              isClientInitiated: false,
              prompt_id: 'p1',
              streamingReady: true,
            },
          };
          await vi.waitFor(() => {
            expect(execCount).toBe(1);
          });
          // Shared cache stays untouched until runBatch accepts the call.
          expect(cache.check(statSync(fileA)).state).toBe('unknown');
          streamDone = true;
        }),
        getHistoryToolCallFingerprints: () => new Map<string, string>(),
        recordCompletedToolCall: vi.fn(),
      } as unknown as LlmClient;

      const turnContext = new AsyncLocalStorage<string>();
      const shared = startSharedLoopRound(
        client,
        {
          parts: [{ text: 'hi' }],
          promptId: 'p1',
          options: { type: SendMessageType.UserQuery },
        },
        {
          config: realConfig,
          signal: new AbortController().signal,
          deferRecording: true,
          useEventBus: true,
          streamingToolDispatch: true,
          onModelEvent: () => {},
        },
      );

      await shared.model;
      expect(startedBeforeStreamDone).toBe(true);
      expect(execCount).toBe(1);

      let seenTurnCtx: string | undefined;
      const baseExecutor = createSchedulerExecutor(realConfig, {
        onToolCallsUpdate: () => {
          seenTurnCtx ??= turnContext.getStore();
        },
      });
      const batch = await turnContext.run('acp-turn', () =>
        shared.runBatch({
          executor: baseExecutor,
          handled: new Map(),
          responded: new Set(),
          onToolResult: () => {},
        }),
      );

      // Both the turn ALS context AND the streaming dispatch context survived.
      expect(seenTurnCtx).toBe('acp-turn');
      expect(execCount).toBe(1);
      expect(JSON.stringify(batch.parts)).toContain('early-payload');
      expect(cache.check(statSync(fileA)).state).toBe('fresh');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts in-flight early reads and discards staged cache when close() ends the round without runBatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-shared-loop-close-'));
    try {
      const fileA = join(dir, 'a.txt');
      writeFileSync(fileA, 'hello', 'utf8');
      const cache = new FileReadCache();
      const realConfig = makeRealConfig(dir, cache);
      let execStarted = false;
      let aborted = false;

      const registry = new ToolRegistry(realConfig);
      registry.registerTool(
        new CountingReadTool(realConfig, async (_fp, signal) => {
          execStarted = true;
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              aborted = true;
              resolve();
              return;
            }
            signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return { llmContent: 'abandoned', returnDisplay: 'abandoned' };
        }),
      );
      vi.spyOn(realConfig, 'getToolRegistry').mockReturnValue(registry);

      const client = {
        sendMessageStream: vi.fn(async function* () {
          yield {
            type: 'tool_call_request',
            value: {
              callId: 'c-close',
              providerCallId: 'c-close',
              name: ToolNames.READ_FILE,
              args: { file_path: fileA },
              isClientInitiated: false,
              prompt_id: 'p1',
              streamingReady: true,
            },
          };
          await vi.waitFor(() => {
            expect(execStarted).toBe(true);
          });
        }),
        getHistoryToolCallFingerprints: () => new Map<string, string>(),
        recordCompletedToolCall: vi.fn(),
      } as unknown as LlmClient;

      const shared = startSharedLoopRound(
        client,
        {
          parts: [{ text: 'hi' }],
          promptId: 'p1',
          options: { type: SendMessageType.UserQuery },
        },
        {
          config: realConfig,
          signal: new AbortController().signal,
          deferRecording: true,
          useEventBus: true,
          streamingToolDispatch: true,
          onModelEvent: () => {},
        },
      );

      await shared.model;
      await shared.close();

      expect(aborted).toBe(true);
      expect(cache.check(statSync(fileA)).state).toBe('unknown');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('startInkSharedLoopRound dispatches early when Mod tool hooks are absent and stays on end-of-stream when active', async () => {
    for (const hasToolHooks of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-ink-round-stream-'));
      const modSpy = vi
        .spyOn(interactiveModSession, 'getInteractiveModSession')
        .mockReturnValue(
          hasToolHooks
            ? ({
                hasToolHooks: true,
              } as unknown as interactiveModSession.InteractiveModSession)
            : undefined,
        );
      try {
        const fileA = join(dir, 'a.txt');
        writeFileSync(fileA, 'hello', 'utf8');
        const cache = new FileReadCache();
        const realConfig = makeRealConfig(dir, cache);
        let execCount = 0;
        let streamDone = false;
        let startedBeforeStreamDone = false;

        const registry = new ToolRegistry(realConfig);
        registry.registerTool(
          new CountingReadTool(realConfig, async () => {
            execCount++;
            if (!streamDone) startedBeforeStreamDone = true;
            return { llmContent: 'ink-payload', returnDisplay: 'ink' };
          }),
        );
        vi.spyOn(realConfig, 'getToolRegistry').mockReturnValue(registry);

        const client = {
          sendMessageStream: vi.fn(async function* () {
            yield {
              type: 'tool_call_request',
              value: {
                callId: 'ink-c1',
                providerCallId: 'ink-c1',
                name: ToolNames.READ_FILE,
                args: { file_path: fileA },
                isClientInitiated: false,
                prompt_id: 'p1',
                streamingReady: true,
              },
            };
            if (!hasToolHooks) {
              await vi.waitFor(() => {
                expect(execCount).toBe(1);
              });
            } else {
              await new Promise((r) => setTimeout(r, 30));
            }
            streamDone = true;
          }),
          getHistoryToolCallFingerprints: () => new Map<string, string>(),
          recordCompletedToolCall: vi.fn(),
        } as unknown as LlmClient;

        const signal = new AbortController().signal;
        const shared = startInkSharedLoopRound({
          client,
          round: {
            parts: [{ text: 'hi' }],
            promptId: 'p1',
            options: { type: SendMessageType.UserQuery },
          },
          config: realConfig,
          signal,
          toolSignal: signal,
          onModelEvent: () => {},
        });

        await shared.model;
        expect(startedBeforeStreamDone).toBe(!hasToolHooks);
        const batch = await shared.runBatch({
          executor: createSchedulerExecutor(realConfig, {}),
          handled: new Map(),
          responded: new Set(),
          onToolResult: () => {},
        });
        expect(execCount).toBe(1);
        expect(JSON.stringify(batch.parts)).toContain('ink-payload');
      } finally {
        modSpy.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
