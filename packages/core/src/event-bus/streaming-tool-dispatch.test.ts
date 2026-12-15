/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { runAgentLoop } from '../core/agent-loop.js';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
  type ToolCallRequestInfo,
  type Turn,
} from '../core/turn.js';
import { SendMessageType, type LlmClient } from '../core/client.js';
import { FileReadCache } from '../services/fileReadCache.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from '../tools/tools.js';
import { ToolNames } from '../tools/tool-names.js';
import { ReadFileTool } from '../tools/read-file.js';
import { EditTool } from '../tools/edit.js';
import { GrepTool } from '../tools/grep.js';
import { EnterPlanModeTool } from '../tools/enterPlanMode.js';
import { recordGrepResultFileReads } from '../tools/grepReadTracking.js';
import {
  DEFAULT_STREAMING_CLEANUP_TIMEOUT_MS,
  StreamingToolDispatchController,
} from './streaming-tool-dispatch.js';
import { CoreToolScheduler } from '../core/coreToolScheduler.js';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class DelayedReadTool extends BaseDeclarativeTool<
  { file_path: string },
  ToolResult
> {
  constructor(
    private readonly config: Config,
    private readonly hooks: {
      onExecute: (
        params: { file_path: string },
        signal: AbortSignal,
      ) => Promise<ToolResult>;
      defaultPermission?: 'allow' | 'ask' | 'deny';
    },
  ) {
    super(ToolNames.READ_FILE, 'ReadFile', 'Test read_file tool', Kind.Read, {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path'],
    });
  }

  protected createInvocation(params: {
    file_path: string;
  }): ToolInvocation<{ file_path: string }, ToolResult> {
    const { hooks, config } = this;
    return new (class extends BaseToolInvocation<
      { file_path: string },
      ToolResult
    > {
      override getDescription(): string {
        return `Read ${params.file_path}`;
      }

      override async getDefaultPermission() {
        return hooks.defaultPermission ?? 'allow';
      }

      async execute(signal: AbortSignal): Promise<ToolResult> {
        const result = await hooks.onExecute(params, signal);
        if (!signal.aborted && !result.error) {
          const stats = statSync(params.file_path);
          config.getFileReadCache().recordRead(params.file_path, stats, {
            full: true,
            cacheable: true,
          });
        }
        return result;
      }
    })(params);
  }
}

class SimpleShellTool extends BaseDeclarativeTool<
  { command: string; is_background?: boolean },
  ToolResult
> {
  constructor(
    private readonly onExecute: (
      params: { command: string; is_background?: boolean },
      signal: AbortSignal,
    ) => Promise<ToolResult>,
  ) {
    super(ToolNames.SHELL, 'Shell', 'Test shell tool', Kind.Execute, {
      type: 'object',
      properties: {
        command: { type: 'string' },
        is_background: { type: 'boolean' },
      },
      required: ['command'],
    });
  }

  protected createInvocation(params: {
    command: string;
    is_background?: boolean;
  }): ToolInvocation<{ command: string; is_background?: boolean }, ToolResult> {
    const onExecute = this.onExecute;
    return new (class extends BaseToolInvocation<
      { command: string; is_background?: boolean },
      ToolResult
    > {
      override getDescription(): string {
        return params.command;
      }

      override async getDefaultPermission() {
        return 'allow' as const;
      }

      async execute(signal: AbortSignal): Promise<ToolResult> {
        return onExecute(params, signal);
      }
    })(params);
  }
}

class SimpleEditTool extends BaseDeclarativeTool<
  { file_path: string; content: string },
  ToolResult
> {
  constructor(
    private readonly config: Config,
    private readonly onExecute: (params: {
      file_path: string;
      content: string;
    }) => Promise<ToolResult>,
  ) {
    super(ToolNames.EDIT, 'Edit', 'Test edit tool', Kind.Edit, {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['file_path', 'content'],
    });
  }

  protected createInvocation(params: {
    file_path: string;
    content: string;
  }): ToolInvocation<{ file_path: string; content: string }, ToolResult> {
    const { config, onExecute } = this;
    return new (class extends BaseToolInvocation<
      { file_path: string; content: string },
      ToolResult
    > {
      override getDescription(): string {
        return `Edit ${params.file_path}`;
      }

      override async getDefaultPermission() {
        return 'allow' as const;
      }

      async execute(): Promise<ToolResult> {
        const statsBefore = statSync(params.file_path);
        const check = config.getFileReadCache().check(statsBefore);
        if (check.state !== 'fresh') {
          return {
            llmContent: `Prior read required for ${params.file_path} (state=${check.state})`,
            returnDisplay: 'Prior read required',
            error: { message: `Prior read required (${check.state})` },
          };
        }
        return onExecute(params);
      }
    })(params);
  }
}

function makeRequest(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  extra: Partial<ToolCallRequestInfo> = {},
): ToolCallRequestInfo {
  return {
    callId,
    name,
    args,
    isClientInitiated: false,
    prompt_id: 'p1',
    streamingReady: true,
    ...extra,
  };
}

function makeTestConfig(opts: {
  cwd: string;
  tools: Map<string, BaseDeclarativeTool<Record<string, unknown>, ToolResult>>;
  streamingEnabled?: boolean;
  approvalMode?: ApprovalMode;
  hooks?: ReadonlySet<string>;
  hasHooksThrows?: boolean;
  executionEngine?: 'managed';
  fileReadCache?: FileReadCache;
}): Config {
  const config = makeFakeConfig({
    cwd: opts.cwd,
    targetDir: opts.cwd,
    approvalMode: opts.approvalMode ?? ApprovalMode.DEFAULT,
    chatRecording: false,
    streamingToolDispatch: opts.streamingEnabled ?? true,
  });
  const registry = new ToolRegistry(config);
  for (const tool of opts.tools.values()) {
    registry.registerTool(tool);
  }
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  if (opts.fileReadCache) {
    vi.spyOn(config, 'getFileReadCache').mockReturnValue(opts.fileReadCache);
  }
  if (opts.executionEngine) {
    vi.spyOn(config, 'getSessionExecutionEngine').mockReturnValue(
      opts.executionEngine,
    );
  }
  if (opts.hooks || opts.hasHooksThrows) {
    vi.spyOn(config, 'hasHooksForEvent').mockImplementation(
      (eventName: string) => {
        if (opts.hasHooksThrows) throw new Error('hook config broken');
        return opts.hooks?.has(eventName) ?? false;
      },
    );
  }
  return config;
}

function emptyStream(): AsyncGenerator<ServerLlmStreamEvent, Turn | undefined> {
  return {
    async next() {
      return { done: true as const, value: undefined };
    },
    async return(value?: Turn) {
      return { done: true as const, value };
    },
    async throw(err?: unknown) {
      throw err;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  } as unknown as AsyncGenerator<ServerLlmStreamEvent, Turn | undefined>;
}

function makeScriptedClient(
  rounds: Array<
    (
      signal: AbortSignal,
    ) => AsyncGenerator<ServerLlmStreamEvent, Turn | undefined>
  >,
): LlmClient {
  let index = 0;
  return {
    sendMessageStream: (_parts: unknown, signal: AbortSignal) => {
      const factory = rounds[index++];
      if (!factory) {
        return emptyStream();
      }
      return factory(signal);
    },
    getHistoryToolCallFingerprints: () => new Map<string, string>(),
    recordCompletedToolCall: () => {},
  } as unknown as LlmClient;
}

const tempDirs: string[] = [];
function makeWorkspace(): { dir: string; fileA: string; fileB: string } {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-stream-dispatch-'));
  tempDirs.push(dir);
  const fileA = join(dir, 'a.txt');
  const fileB = join(dir, 'b.txt');
  writeFileSync(fileA, 'alpha-content\n', 'utf8');
  writeFileSync(fileB, 'beta-content\n', 'utf8');
  return { dir, fileA, fileB };
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('streaming tool dispatch on the event-bus kernel', () => {
  it('starts eligible read-only tools before the model stream ends, executes each once, preserves order, and commits staged FileReadCache on acceptance', async () => {
    const { dir, fileA, fileB } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const releaseStreamEnd = deferred<void>();
    const started: string[] = [];
    let streamFinished = false;
    let startedBeforeStreamEnd = 0;
    let cacheStateDuringStream: string | undefined;

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async ({ file_path }) => {
          started.push(file_path);
          if (!streamFinished) startedBeforeStreamEnd++;
          return {
            llmContent: `content:${file_path}`,
            returnDisplay: file_path,
          };
        },
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      approvalMode: ApprovalMode.AUTO,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });

    const settledOrder: string[] = [];
    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('c1', ToolNames.READ_FILE, { file_path: fileA }),
        };
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('c2', ToolNames.READ_FILE, { file_path: fileB }),
        };
        // Wait until both early reads have actually executed while stream is open.
        await vi.waitFor(() => {
          expect(started).toHaveLength(2);
        });
        // Staged cache updates must NOT leak into the shared FileReadCache before acceptance.
        cacheStateDuringStream = fileReadCache.check(statSync(fileA)).state;
        releaseStreamEnd.resolve();
        await releaseStreamEnd.promise;
        streamFinished = true;
        return undefined;
      },
      async function* () {
        yield { type: LlmEventType.Content, value: 'all done' };
        return undefined;
      },
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'read both' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        onToolResult: ({ request }) => {
          settledOrder.push(request.callId);
        },
      },
    });

    expect(result.reason).toBe('completed');
    expect(startedBeforeStreamEnd).toBe(2);
    // Executed exactly once each (claimed by CoreToolScheduler, never re-run).
    expect(started).toEqual([fileA, fileB]);
    expect(settledOrder).toEqual(['c1', 'c2']);
    expect(cacheStateDuringStream).toBe('unknown');
    // Committed to shared FileReadCache once accepted by settlement.
    expect(fileReadCache.check(statSync(fileA)).state).toBe('fresh');
    expect(fileReadCache.check(statSync(fileB)).state).toBe('fresh');
  });

  it('does not start any tools early when experimental.streamingToolDispatch is off or useEventBus is false', async () => {
    for (const scenario of [
      { streamingEnabled: false, useEventBus: true },
      { streamingEnabled: true, useEventBus: false },
    ]) {
      const { dir, fileA } = makeWorkspace();
      let streamFinished = false;
      let startedBeforeStreamEnd = 0;
      const readTool = new DelayedReadTool(
        { getFileReadCache: () => new FileReadCache() } as unknown as Config,
        {
          onExecute: async () => {
            if (!streamFinished) startedBeforeStreamEnd++;
            return { llmContent: 'ok', returnDisplay: 'ok' };
          },
        },
      );
      const config = makeTestConfig({
        cwd: dir,
        tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
        streamingEnabled: scenario.streamingEnabled,
      });
      const client = makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('c1', ToolNames.READ_FILE, { file_path: fileA }),
          };
          await new Promise((r) => setTimeout(r, 30));
          streamFinished = true;
          return undefined;
        },
        emptyStream,
      ]);

      const result = await runAgentLoop({
        client,
        config,
        signal: new AbortController().signal,
        first: {
          parts: [{ text: 'hi' }],
          promptId: 'p1',
          options: { type: SendMessageType.UserQuery },
        },
        useEventBus: scenario.useEventBus,
      });

      expect(result.reason).toBe('completed');
      expect(startedBeforeStreamEnd).toBe(0);
    }
  });

  it('keeps non-authoritative (e.g. Chat Completions, streamingReady=false) calls on the end-of-stream path', async () => {
    const { dir, fileA } = makeWorkspace();
    let streamFinished = false;
    let startedBeforeStreamEnd = 0;
    const readTool = new DelayedReadTool(
      { getFileReadCache: () => new FileReadCache() } as unknown as Config,
      {
        onExecute: async () => {
          if (!streamFinished) startedBeforeStreamEnd++;
          return { llmContent: 'ok', returnDisplay: 'ok' };
        },
      },
    );
    const config = makeTestConfig({
      cwd: dir,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });
    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest(
            'c1',
            ToolNames.READ_FILE,
            { file_path: fileA },
            { streamingReady: undefined },
          ),
        };
        await new Promise((r) => setTimeout(r, 30));
        streamFinished = true;
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'hi' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });

    expect(result.reason).toBe('completed');
    expect(startedBeforeStreamEnd).toBe(0);
  });

  it('enforces prefix-only dispatch: stops early dispatch at a write barrier and commits the early read cache before the edit runs', async () => {
    const { dir, fileA, fileB } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    let streamFinished = false;
    const executionEvents: Array<{
      tool: string;
      path: string;
      beforeEnd: boolean;
    }> = [];

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async ({ file_path }) => {
          executionEvents.push({
            tool: 'read',
            path: file_path,
            beforeEnd: !streamFinished,
          });
          return { llmContent: `read:${file_path}`, returnDisplay: file_path };
        },
      },
    );
    const editTool = new SimpleEditTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      async ({ file_path, content }) => {
        executionEvents.push({
          tool: 'edit',
          path: file_path,
          beforeEnd: !streamFinished,
        });
        writeFileSync(file_path, content, 'utf8');
        fileReadCache.recordWrite(file_path, statSync(file_path));
        return { llmContent: 'edited', returnDisplay: 'edited' };
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([
        [ToolNames.READ_FILE, readTool as never],
        [ToolNames.EDIT, editTool as never],
      ]),
      streamingEnabled: true,
    });

    const settledErrors: Array<string | undefined> = [];
    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('c1', ToolNames.READ_FILE, { file_path: fileA }),
        };
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('c2', ToolNames.EDIT, {
            file_path: fileA,
            content: 'updated\n',
          }),
        };
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('c3', ToolNames.READ_FILE, { file_path: fileB }),
        };
        await vi.waitFor(() => {
          expect(executionEvents).toHaveLength(1);
        });
        // Give time to confirm neither edit nor trailing read jumps the barrier.
        await new Promise((r) => setTimeout(r, 30));
        expect(executionEvents).toHaveLength(1);
        streamFinished = true;
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'read edit read' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        onToolResult: ({ response }) => {
          settledErrors.push(response.error?.message);
        },
      },
    });

    expect(result.reason).toBe('completed');
    expect(settledErrors).toEqual([undefined, undefined, undefined]);
    expect(executionEvents).toEqual([
      { tool: 'read', path: fileA, beforeEnd: true },
      { tool: 'edit', path: fileA, beforeEnd: false },
      { tool: 'read', path: fileB, beforeEnd: false },
    ]);
  });

  it('never starts background shell, AUTO-mode shell, approval-gated reads, or calls when tool lifecycle hooks exist', async () => {
    const { dir, fileA } = makeWorkspace();
    let streamFinished = false;
    let earlyCount = 0;

    const shellTool = new SimpleShellTool(async () => {
      if (!streamFinished) earlyCount++;
      return { llmContent: 'ok', returnDisplay: 'ok' };
    });
    const askReadTool = new DelayedReadTool(
      { getFileReadCache: () => new FileReadCache() } as unknown as Config,
      {
        defaultPermission: 'ask',
        onExecute: async () => {
          if (!streamFinished) earlyCount++;
          return { llmContent: 'ok', returnDisplay: 'ok' };
        },
      },
    );

    // 1. Background shell + AUTO-mode shell stay off streaming dispatch
    const shellConfig = makeTestConfig({
      cwd: dir,
      approvalMode: ApprovalMode.AUTO,
      tools: new Map([[ToolNames.SHELL, shellTool as never]]),
      streamingEnabled: true,
    });
    await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('s1', ToolNames.SHELL, {
              command: 'ls',
              is_background: true,
            }),
          };
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('s2', ToolNames.SHELL, {
              command: 'git status',
            }),
          };
          await new Promise((r) => setTimeout(r, 30));
          streamFinished = true;
          return undefined;
        },
        emptyStream,
      ]),
      config: shellConfig,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'shell' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });
    expect(earlyCount).toBe(0);

    // 2. Approval-gated read_file (defaultPermission === 'ask') never starts early
    streamFinished = false;
    const askConfig = makeTestConfig({
      cwd: dir,
      approvalMode: ApprovalMode.YOLO,
      tools: new Map([[ToolNames.READ_FILE, askReadTool as never]]),
      streamingEnabled: true,
    });
    await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('r1', ToolNames.READ_FILE, { file_path: fileA }),
          };
          await new Promise((r) => setTimeout(r, 30));
          streamFinished = true;
          return undefined;
        },
        emptyStream,
      ]),
      config: askConfig,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'ask read' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });
    expect(earlyCount).toBe(0);

    // 3. Any tool lifecycle hook disables streaming dispatch
    for (const hookName of [
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'PostToolBatch',
      'PermissionRequest',
      'PermissionDenied',
    ]) {
      streamFinished = false;
      const allowReadTool = new DelayedReadTool(
        { getFileReadCache: () => new FileReadCache() } as unknown as Config,
        {
          onExecute: async () => {
            if (!streamFinished) earlyCount++;
            return { llmContent: 'ok', returnDisplay: 'ok' };
          },
        },
      );
      const hookConfig = makeTestConfig({
        cwd: dir,
        tools: new Map([[ToolNames.READ_FILE, allowReadTool as never]]),
        streamingEnabled: true,
        hooks: new Set([hookName]),
      });
      await runAgentLoop({
        client: makeScriptedClient([
          async function* () {
            yield {
              type: LlmEventType.ToolCallRequest,
              value: makeRequest('h1', ToolNames.READ_FILE, {
                file_path: fileA,
              }),
            };
            await new Promise((r) => setTimeout(r, 20));
            streamFinished = true;
            return undefined;
          },
          emptyStream,
        ]),
        config: hookConfig,
        signal: new AbortController().signal,
        first: {
          parts: [{ text: 'hooked' }],
          promptId: 'p1',
          options: { type: SendMessageType.UserQuery },
        },
        useEventBus: true,
      });
      expect(earlyCount, `hook ${hookName} must disable early dispatch`).toBe(
        0,
      );
    }
  });

  it('cancels an in-flight call on Retry that reuses the same callId, discards its staged cache, and settles with the retry attempt result', async () => {
    const { dir, fileA, fileB } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const attempt0Started = deferred<void>();
    const attempt0Aborted = deferred<void>();
    let attempt0Execs = 0;
    let attempt1Execs = 0;

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async ({ file_path }, signal) => {
          if (file_path === fileA) {
            attempt0Execs++;
            attempt0Started.resolve();
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                attempt0Aborted.resolve();
                resolve();
                return;
              }
              signal.addEventListener(
                'abort',
                () => {
                  attempt0Aborted.resolve();
                  resolve();
                },
                { once: true },
              );
            });
            return {
              llmContent: 'stale-attempt-0-A',
              returnDisplay: 'stale',
            };
          }
          attempt1Execs++;
          return {
            llmContent: 'fresh-attempt-1-B',
            returnDisplay: 'fresh',
          };
        },
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });

    const outputs: string[] = [];
    const client = makeScriptedClient([
      async function* () {
        // Attempt 0 starts call 'reused-id' reading fileA
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('reused-id', ToolNames.READ_FILE, {
            file_path: fileA,
          }),
        };
        await attempt0Started.promise;
        // Retry abandons attempt 0 and reuses the EXACT same callId for fileB
        yield { type: LlmEventType.Retry };
        await attempt0Aborted.promise;
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('reused-id', ToolNames.READ_FILE, {
            file_path: fileB,
          }),
        };
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'retry' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        onToolResult: ({ response }) => {
          const text = JSON.stringify(response.responseParts);
          outputs.push(text);
        },
      },
    });

    expect(result.reason).toBe('completed');
    expect(attempt0Execs).toBe(1);
    expect(attempt1Execs).toBe(1);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toContain('fresh-attempt-1-B');
    expect(outputs[0]).not.toContain('stale-attempt-0-A');
    // Abandoned attempt 0 must not pollute FileReadCache; attempt 1 must commit.
    expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
    expect(fileReadCache.check(statSync(fileB)).state).toBe('fresh');
  });

  it('re-runs the read when FileReadCache is invalidated during the attempt before settlement', async () => {
    const { dir, fileA } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    let execCount = 0;

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async () => {
          execCount++;
          return {
            llmContent: `read-v${execCount}`,
            returnDisplay: `v${execCount}`,
          };
        },
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });

    const outputs: string[] = [];
    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('c1', ToolNames.READ_FILE, { file_path: fileA }),
        };
        await vi.waitFor(() => {
          expect(execCount).toBe(1);
        });
        // Invalidate cache while attempt is still streaming.
        fileReadCache.invalidate(statSync(fileA));
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'invalidation' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        onToolResult: ({ response }) => {
          outputs.push(JSON.stringify(response.responseParts));
        },
      },
    });

    expect(result.reason).toBe('completed');
    // Stale pre-dispatched result must be discarded and re-executed cleanly.
    expect(execCount).toBe(2);
    expect(outputs[0]).toContain('read-v2');
  });

  it('discards early results and staged cache when skipped by selectCalls or refused by beforeToolLaunch', async () => {
    const { dir, fileA, fileB } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const ran: string[] = [];

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async ({ file_path }) => {
          ran.push(file_path);
          return { llmContent: `ok:${file_path}`, returnDisplay: 'ok' };
        },
      },
    );
    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });

    const settled: Array<{ callId: string; origin: string }> = [];
    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('c1', ToolNames.READ_FILE, { file_path: fileA }),
        };
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('c2', ToolNames.READ_FILE, { file_path: fileB }),
        };
        await vi.waitFor(() => {
          expect(ran).toHaveLength(2);
        });
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'select and refuse' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        // Drop c1 via selectCalls; refuse c2 via beforeToolLaunch.
        selectCalls: (calls) => calls.filter((c) => c.callId === 'c2'),
        beforeToolLaunch: (request) => request.callId !== 'c2',
        onToolResult: ({ request, origin }) => {
          settled.push({ callId: request.callId, origin });
        },
      },
    });

    expect(result.reason).toBe('completed');
    expect(settled).toEqual([
      { callId: 'c1', origin: 'skipped' },
      { callId: 'c2', origin: 'skipped' },
    ]);
    // Neither skipped nor refused call may pollute the shared FileReadCache.
    expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
    expect(fileReadCache.check(statSync(fileB)).state).toBe('unknown');
  });

  it('preserves the original thrown request error and bounds terminal cleanup even with a live run signal and an executor ignoring cancellation', async () => {
    expect(DEFAULT_STREAMING_CLEANUP_TIMEOUT_MS).toBe(10_000);

    const { dir, fileA } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const execStarted = deferred<void>();
    const lateFinish = deferred<void>();
    let signalAbortedObserved = false;

    const hangingReadTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async (_params, signal) => {
          signal.addEventListener(
            'abort',
            () => {
              signalAbortedObserved = true;
            },
            { once: true },
          );
          execStarted.resolve();
          // Deliberately ignore abort until after the cleanup deadline fires.
          await lateFinish.promise;
          return { llmContent: 'late-result', returnDisplay: 'late' };
        },
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([[ToolNames.READ_FILE, hangingReadTool as never]]),
      streamingEnabled: true,
    });

    const originalError = new Error('provider stream exploded');
    const liveController = new AbortController();
    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('hang-1', ToolNames.READ_FILE, {
            file_path: fileA,
          }),
        };
        await execStarted.promise;
        throw originalError;
      },
    ]);

    const t0 = Date.now();
    await expect(
      runAgentLoop({
        client,
        config,
        signal: liveController.signal,
        first: {
          parts: [{ text: 'boom' }],
          promptId: 'p1',
          options: { type: SendMessageType.UserQuery },
        },
        useEventBus: true,
        streamingCleanupTimeoutMs: 80,
      }),
    ).rejects.toBe(originalError);
    const elapsed = Date.now() - t0;

    expect(liveController.signal.aborted).toBe(false);
    expect(signalAbortedObserved).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(60);
    expect(elapsed).toBeLessThan(1500);

    // Late resolution after the cleanup deadline must not pollute FileReadCache.
    lateFinish.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
  });

  it('aborts in-flight early calls immediately on run abort and drops their staged cache', async () => {
    const { dir, fileA } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const execStarted = deferred<void>();
    const execAborted = deferred<void>();

    const slowReadTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async (_params, signal) => {
          execStarted.resolve();
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              execAborted.resolve();
              resolve();
              return;
            }
            signal.addEventListener(
              'abort',
              () => {
                execAborted.resolve();
                resolve();
              },
              { once: true },
            );
          });
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        },
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([[ToolNames.READ_FILE, slowReadTool as never]]),
      streamingEnabled: true,
    });

    const controller = new AbortController();
    const client = makeScriptedClient([
      async function* (signal) {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('abort-1', ToolNames.READ_FILE, {
            file_path: fileA,
          }),
        };
        await execStarted.promise;
        controller.abort();
        await execAborted.promise;
        if (signal.aborted) {
          yield { type: LlmEventType.UserCancelled };
        }
        return undefined;
      },
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: controller.signal,
      first: {
        parts: [{ text: 'abort me' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });

    expect(result.reason).toBe('cancelled');
    expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
  });

  it('respects canDispatchToolEarly (e.g. AgentCore undeclared/disallowed tool checks) and managed engine opt-out', async () => {
    const { dir, fileA } = makeWorkspace();
    let streamFinished = false;
    let earlyRuns = 0;

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => new FileReadCache() } as unknown as Config,
      {
        onExecute: async () => {
          if (!streamFinished) earlyRuns++;
          return { llmContent: 'ok', returnDisplay: 'ok' };
        },
      },
    );

    // Disallowed by surface predicate (AgentCore undeclared/disallowed)
    const config = makeTestConfig({
      cwd: dir,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });
    await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('u1', ToolNames.READ_FILE, { file_path: fileA }),
          };
          await new Promise((r) => setTimeout(r, 25));
          streamFinished = true;
          return undefined;
        },
        emptyStream,
      ]),
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'undeclared' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      canDispatchToolEarly: () => false,
    });
    expect(earlyRuns).toBe(0);

    // Managed remote execution engine disables streaming dispatch
    streamFinished = false;
    const managedConfig = makeTestConfig({
      cwd: dir,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
      executionEngine: 'managed',
    });
    await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('m1', ToolNames.READ_FILE, { file_path: fileA }),
          };
          await new Promise((r) => setTimeout(r, 25));
          streamFinished = true;
          return undefined;
        },
        emptyStream,
      ]),
      config: managedConfig,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'managed' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });
    expect(earlyRuns).toBe(0);
  });

  it('enforces QWEN_CODE_MAX_TOOL_CONCURRENCY ceiling across qualifying early reads', async () => {
    vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '2');
    const { dir, fileA } = makeWorkspace();
    let active = 0;
    let maxActive = 0;
    let completed = 0;

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => new FileReadCache() } as unknown as Config,
      {
        onExecute: async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 25));
          active--;
          completed++;
          return { llmContent: 'ok', returnDisplay: 'ok' };
        },
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });

    const client = makeScriptedClient([
      async function* () {
        for (let i = 1; i <= 5; i++) {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest(`c${i}`, ToolNames.READ_FILE, {
              file_path: fileA,
            }),
          };
        }
        await vi.waitFor(() => {
          expect(completed).toBe(5);
        });
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'five reads' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });

    expect(result.reason).toBe('completed');
    expect(completed).toBe(5);
    expect(maxActive).toBe(2);
  });

  it('does not claim pre-dispatched execution when CoreToolScheduler has modToolCheck active', async () => {
    const { dir, fileA } = makeWorkspace();
    let execCount = 0;
    const readTool = new DelayedReadTool(
      { getFileReadCache: () => new FileReadCache() } as unknown as Config,
      {
        onExecute: async () => {
          execCount++;
          return { llmContent: `run-${execCount}`, returnDisplay: 'ok' };
        },
      },
    );
    const config = makeTestConfig({
      cwd: dir,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });
    const modCheck = vi.fn(async (_input, verdict) => verdict);

    const controller = new StreamingToolDispatchController({
      config,
      runSignal: new AbortController().signal,
      toolSignal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });
    const req = makeRequest('mod-1', ToolNames.READ_FILE, { file_path: fileA });
    controller.onToolCall(0, 0, req);
    await vi.waitFor(() => {
      expect(execCount).toBe(1);
    });

    const settled: string[] = [];
    await controller.runBatchWithAttempt(0, 0, new Set(['mod-1']), async () => {
      const scheduler = new CoreToolScheduler({
        config,
        getPreferredEditor: () => undefined,
        onEditorClose: () => {},
        modToolCheck: modCheck,
        onAllToolCallsComplete: async (calls) => {
          for (const c of calls) {
            settled.push(JSON.stringify(c.response.responseParts));
          }
        },
      });
      await scheduler.schedule([req], new AbortController().signal);
    });

    expect(modCheck).toHaveBeenCalledTimes(1);
    expect(execCount).toBe(2);
    expect(settled[0]).toContain('run-2');
    await controller.waitForCleanup();
  });

  it('works with real ReadFileTool + real EditTool end-to-end (real staged FileReadCache satisfies priorReadEnforcement in same-batch YOLO and next-round AUTO_EDIT)', async () => {
    // 1. Same-batch [read_file, edit] under YOLO commits staged read cache
    //    before sequential EditTool executes.
    const { dir, fileA, fileB } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    let streamEnded = false;
    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      approvalMode: ApprovalMode.YOLO,
      tools: new Map(),
      streamingEnabled: true,
    });
    const realRead = new ReadFileTool(config);
    const readBuildSpy = vi.spyOn(realRead, 'build');
    const realEdit = new EditTool(config);
    const registry = config.getToolRegistry();
    registry.registerTool(realRead);
    registry.registerTool(realEdit);

    const settled: Array<{ name: string; error?: string }> = [];
    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('real-r1', ToolNames.READ_FILE, {
            file_path: fileA,
          }),
        };
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('real-e1', ToolNames.EDIT, {
            file_path: fileA,
            old_string: 'alpha-content',
            new_string: 'omega-content',
          }),
        };
        await vi.waitFor(() => {
          expect(readBuildSpy).toHaveBeenCalledTimes(1);
        });
        await new Promise((r) => setTimeout(r, 30));
        // Real FileReadCache is untouched until acceptance.
        expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
        streamEnded = true;
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'real read+edit' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        onToolResult: ({ request, response }) => {
          settled.push({
            name: request.name,
            error: response.error?.message,
          });
        },
      },
    });

    expect(streamEnded).toBe(true);
    expect(result.reason).toBe('completed');
    expect(settled).toEqual([
      { name: ToolNames.READ_FILE, error: undefined },
      { name: ToolNames.EDIT, error: undefined },
    ]);
    expect(fileReadCache.check(statSync(fileA)).state).toBe('fresh');

    // 2. Two-round read_file -> edit under AUTO_EDIT satisfies EditTool's
    //    confirmation-phase priorReadEnforcement on round 2.
    const autoEditCache = new FileReadCache();
    const autoEditConfig = makeTestConfig({
      cwd: dir,
      fileReadCache: autoEditCache,
      approvalMode: ApprovalMode.AUTO_EDIT,
      tools: new Map(),
      streamingEnabled: true,
    });
    const autoRead = new ReadFileTool(autoEditConfig);
    const autoEdit = new EditTool(autoEditConfig);
    autoEditConfig.getToolRegistry().registerTool(autoRead);
    autoEditConfig.getToolRegistry().registerTool(autoEdit);
    const autoSettled: Array<{ name: string; error?: string }> = [];

    const twoRoundResult = await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('ae-r1', ToolNames.READ_FILE, {
              file_path: fileB,
            }),
          };
          return undefined;
        },
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('ae-e1', ToolNames.EDIT, {
              file_path: fileB,
              old_string: 'beta-content',
              new_string: 'gamma-content',
            }),
          };
          return undefined;
        },
        emptyStream,
      ]),
      config: autoEditConfig,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'read then edit' }],
        promptId: 'p2',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        onToolResult: ({ request, response }) => {
          autoSettled.push({
            name: request.name,
            error: response.error?.message,
          });
        },
      },
    });

    expect(twoRoundResult.reason).toBe('completed');
    expect(autoSettled).toEqual([
      { name: ToolNames.READ_FILE, error: undefined },
      { name: ToolNames.EDIT, error: undefined },
    ]);
  });

  it('cancels early calls and discards staged cache on ModelFallback', async () => {
    const { dir, fileA, fileB } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const aStarted = deferred<void>();
    const aAborted = deferred<void>();

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async ({ file_path }, signal) => {
          if (file_path === fileA) {
            aStarted.resolve();
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                aAborted.resolve();
                resolve();
                return;
              }
              signal.addEventListener(
                'abort',
                () => {
                  aAborted.resolve();
                  resolve();
                },
                { once: true },
              );
            });
            return { llmContent: 'abandoned-A', returnDisplay: 'A' };
          }
          return { llmContent: 'fallback-B', returnDisplay: 'B' };
        },
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });

    const outputs: string[] = [];
    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('fb-1', ToolNames.READ_FILE, { file_path: fileA }),
        };
        await aStarted.promise;
        yield {
          type: LlmEventType.ModelFallback,
          fromModel: 'primary',
          toModel: 'secondary',
          fallbackIndex: 0,
        };
        await aAborted.promise;
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('fb-2', ToolNames.READ_FILE, { file_path: fileB }),
        };
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'fallback' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        onToolResult: ({ response }) => {
          outputs.push(JSON.stringify(response.responseParts));
        },
      },
    });

    expect(result.reason).toBe('completed');
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toContain('fallback-B');
    expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
    expect(fileReadCache.check(statSync(fileB)).state).toBe('fresh');
  });

  it('discards early sibling read and staged cache when enter_plan_mode is in the same batch', async () => {
    const { dir, fileA } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    let earlyExecs = 0;

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async () => {
          earlyExecs++;
          return { llmContent: 'sibling-read', returnDisplay: 'read' };
        },
      },
    );
    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      approvalMode: ApprovalMode.YOLO,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });
    config.getToolRegistry().registerTool(new EnterPlanModeTool(config));

    const client = makeScriptedClient([
      async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('r1', ToolNames.READ_FILE, { file_path: fileA }),
        };
        await vi.waitFor(() => {
          expect(earlyExecs).toBe(1);
        });
        yield {
          type: LlmEventType.ToolCallRequest,
          value: makeRequest('epm-1', ToolNames.ENTER_PLAN_MODE, {}),
        };
        return undefined;
      },
      emptyStream,
    ]);

    const result = await runAgentLoop({
      client,
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'plan mode' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });

    expect(result.reason).toBe('completed');
    // The early sibling read was skipped by enter_plan_mode and must not commit its cache.
    expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
  });

  it('stages real GrepTool recordGrepResultFileReads until batch acceptance and discards on Retry', async () => {
    const { dir, fileA } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map(),
      streamingEnabled: true,
    });
    const grepTool = new GrepTool(config);
    const grepBuildSpy = vi.spyOn(grepTool, 'build');
    config.getToolRegistry().registerTool(grepTool);

    // 1. Retry abandons the early grep: FileReadCache must stay clean.
    await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('g-retry', ToolNames.GREP, {
              pattern: 'alpha-content',
              path: dir,
            }),
          };
          await vi.waitFor(() => {
            expect(grepBuildSpy).toHaveBeenCalledTimes(1);
          });
          // Wait briefly for the real grep execution to finish staging.
          await new Promise((r) => setTimeout(r, 50));
          expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
          yield { type: LlmEventType.Retry };
          yield { type: LlmEventType.Content, value: 'no tool after retry' };
          return undefined;
        },
      ]),
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'grep retry' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });
    expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');

    // 2. Accepted early grep commits its staged recordGrepResultFileReads.
    grepBuildSpy.mockClear();
    const accepted = await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('g-accept', ToolNames.GREP, {
              pattern: 'alpha-content',
              path: dir,
            }),
          };
          await vi.waitFor(() => {
            expect(grepBuildSpy).toHaveBeenCalledTimes(1);
          });
          await new Promise((r) => setTimeout(r, 50));
          expect(fileReadCache.check(statSync(fileA)).state).toBe('unknown');
          return undefined;
        },
        emptyStream,
      ]),
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'grep accept' }],
        promptId: 'p2',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });
    expect(accepted.reason).toBe('completed');
    expect(fileReadCache.check(statSync(fileA)).state).toBe('fresh');
  });

  it('hands off abort ownership to toolSignal upon claim so a runSignal abort with waitForCancelledToolBatch does not prematurely cancel a claimed early call', async () => {
    const { dir, fileA } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const execStarted = deferred<void>();
    const allowFinish = deferred<void>();
    let observedAbort = false;

    const slowRead = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async (_params, signal) => {
          signal.addEventListener(
            'abort',
            () => {
              observedAbort = true;
            },
            { once: true },
          );
          execStarted.resolve();
          await allowFinish.promise;
          return { llmContent: 'settled-cleanly', returnDisplay: 'ok' };
        },
      },
    );

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([[ToolNames.READ_FILE, slowRead as never]]),
      streamingEnabled: true,
    });

    const runController = new AbortController();
    const toolController = new AbortController();
    let settledStatus: string | undefined;

    const runPromise = runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('claim-1', ToolNames.READ_FILE, {
              file_path: fileA,
            }),
          };
          await execStarted.promise;
          return undefined;
        },
      ]),
      config,
      signal: runController.signal,
      toolSignal: toolController.signal,
      waitForCancelledToolBatch: true,
      first: {
        parts: [{ text: 'split signals' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        beforeToolLaunch: () => {
          // Once the batch is launching and about to claim, abort runSignal
          // while keeping toolSignal live.
          queueMicrotask(() => {
            runController.abort();
            setTimeout(() => allowFinish.resolve(), 30);
          });
          return true;
        },
        onToolResult: ({ status }) => {
          settledStatus = status;
        },
      },
    });

    const result = await runPromise;
    expect(result.reason).toBe('cancelled');
    expect(observedAbort).toBe(false);
    expect(settledStatus).toBe('success');
  });

  it('fails closed when hasHooksForEvent throws: zero early execution and normal end-of-stream settlement', async () => {
    const { dir, fileA } = makeWorkspace();
    let streamFinished = false;
    let startedBeforeStreamEnd = 0;
    let totalExecs = 0;

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => new FileReadCache() } as unknown as Config,
      {
        onExecute: async () => {
          totalExecs++;
          if (!streamFinished) startedBeforeStreamEnd++;
          return { llmContent: 'settled-after-stream', returnDisplay: 'ok' };
        },
      },
    );
    const config = makeTestConfig({
      cwd: dir,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
      hasHooksThrows: true,
    });

    const outputs: string[] = [];
    const result = await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('hook-err-1', ToolNames.READ_FILE, {
              file_path: fileA,
            }),
          };
          await new Promise((r) => setTimeout(r, 30));
          streamFinished = true;
          return undefined;
        },
        emptyStream,
      ]),
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'hooks throw' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      host: {
        onToolResult: ({ response }) => {
          outputs.push(JSON.stringify(response.responseParts));
        },
      },
    });

    expect(result.reason).toBe('completed');
    expect(startedBeforeStreamEnd).toBe(0);
    expect(totalExecs).toBe(1);
    expect(outputs[0]).toContain('settled-after-stream');
  });

  it('closes the leading prefix when the first call is non-authoritative so a trailing authoritative read does not jump ahead', async () => {
    const { dir, fileA, fileB } = makeWorkspace();
    let streamFinished = false;
    let startedBeforeStreamEnd = 0;
    const ran: string[] = [];

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => new FileReadCache() } as unknown as Config,
      {
        onExecute: async ({ file_path }) => {
          ran.push(file_path);
          if (!streamFinished) startedBeforeStreamEnd++;
          return { llmContent: `body:${file_path}`, returnDisplay: file_path };
        },
      },
    );
    const config = makeTestConfig({
      cwd: dir,
      tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
      streamingEnabled: true,
    });

    const result = await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest(
              'non-auth-1',
              ToolNames.READ_FILE,
              { file_path: fileA },
              { streamingReady: undefined },
            ),
          };
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest(
              'auth-2',
              ToolNames.READ_FILE,
              { file_path: fileB },
              { streamingReady: true },
            ),
          };
          await new Promise((r) => setTimeout(r, 30));
          streamFinished = true;
          return undefined;
        },
        emptyStream,
      ]),
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'non-auth barrier' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });

    expect(result.reason).toBe('completed');
    expect(startedBeforeStreamEnd).toBe(0);
    expect(ran).toEqual([fileA, fileB]);
  });

  it.each(['build', 'permission'] as const)(
    'closes the leading prefix when tool.%s throws so a trailing authoritative read does not jump ahead',
    async (failure) => {
      const { dir, fileA, fileB } = makeWorkspace();
      let streamFinished = false;
      let startedBeforeStreamEnd = 0;
      const ran: string[] = [];

      const readTool = new DelayedReadTool(
        { getFileReadCache: () => new FileReadCache() } as unknown as Config,
        {
          onExecute: async ({ file_path }) => {
            ran.push(file_path);
            if (!streamFinished) startedBeforeStreamEnd++;
            return {
              llmContent: `body:${file_path}`,
              returnDisplay: file_path,
            };
          },
        },
      );
      if (failure === 'build') {
        vi.spyOn(readTool, 'build').mockImplementationOnce(() => {
          throw new Error('build exploded');
        });
      } else {
        const realBuild = readTool.build.bind(readTool);
        vi.spyOn(readTool, 'build').mockImplementationOnce((params) => {
          const invocation = realBuild(params);
          vi.spyOn(invocation, 'getDefaultPermission').mockRejectedValue(
            new Error('permission flow exploded'),
          );
          return invocation;
        });
      }
      const config = makeTestConfig({
        cwd: dir,
        tools: new Map([[ToolNames.READ_FILE, readTool as never]]),
        streamingEnabled: true,
      });

      const result = await runAgentLoop({
        client: makeScriptedClient([
          async function* () {
            yield {
              type: LlmEventType.ToolCallRequest,
              value: makeRequest(
                'throw-1',
                ToolNames.READ_FILE,
                { file_path: fileA },
                { streamingReady: true },
              ),
            };
            yield {
              type: LlmEventType.ToolCallRequest,
              value: makeRequest(
                'auth-2',
                ToolNames.READ_FILE,
                { file_path: fileB },
                { streamingReady: true },
              ),
            };
            await new Promise((r) => setTimeout(r, 30));
            streamFinished = true;
            return undefined;
          },
          emptyStream,
        ]),
        config,
        signal: new AbortController().signal,
        first: {
          parts: [{ text: 'throwing barrier' }],
          promptId: 'p1',
          options: { type: SendMessageType.UserQuery },
        },
        useEventBus: true,
      });

      expect(result.reason).toBe('completed');
      expect(startedBeforeStreamEnd).toBe(0);
      expect(ran).toEqual([fileA, fileB]);
    },
  );

  it('does not clobber a newer non-staged recordRead on the same inode when an in-flight early read settles later', async () => {
    const { dir, fileA } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    const earlyStarted = deferred<void>();
    const releaseEarly = deferred<void>();
    let execCount = 0;

    const partialEarlyTool = new (class extends BaseDeclarativeTool<
      { file_path: string },
      ToolResult
    > {
      constructor() {
        super(
          ToolNames.READ_FILE,
          'ReadFile',
          'Partial early read',
          Kind.Read,
          {
            type: 'object',
            properties: { file_path: { type: 'string' } },
            required: ['file_path'],
          },
        );
      }
      protected createInvocation(params: {
        file_path: string;
      }): ToolInvocation<{ file_path: string }, ToolResult> {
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
          async execute(): Promise<ToolResult> {
            execCount++;
            earlyStarted.resolve();
            await releaseEarly.promise;
            fileReadCache.recordRead(
              params.file_path,
              statSync(params.file_path),
              {
                full: false,
                cacheable: true,
                range: { offset: 0, limit: 1 },
              },
            );
            return { llmContent: 'early-partial', returnDisplay: 'partial' };
          }
        })(params);
      }
    })();

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([[ToolNames.READ_FILE, partialEarlyTool as never]]),
      streamingEnabled: true,
    });

    const runPromise = runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('early-x', ToolNames.READ_FILE, {
              file_path: fileA,
            }),
          };
          await earlyStarted.promise;
          return undefined;
        },
        emptyStream,
      ]),
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'read-after-read' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
      scheduler: {
        onToolExecutionStarted: () => {
          // Fires right before claimPreDispatchedToolExecution -> awaitResult;
          // queueMicrotask runs once claim has succeeded and awaitResult is
          // suspended, simulating a newer normal full read before commit.
          queueMicrotask(() => {
            fileReadCache.recordRead(fileA, statSync(fileA), {
              full: true,
              cacheable: true,
            });
            releaseEarly.resolve();
          });
        },
      },
    });

    const result = await runPromise;
    expect(result.reason).toBe('completed');
    // The in-flight early read was claimed (not re-run), yet its commit
    // refused to clobber the newer non-staged full read on the same inode.
    expect(execCount).toBe(1);
    const live = fileReadCache.check(statSync(fileA));
    expect(live.state).toBe('fresh');
    if (live.state === 'fresh') {
      expect(live.entry.lastReadWasFull).toBe(true);
      expect(live.entry.readResidentInHistory).toBe(true);
      expect(live.entry.lastReadRange).toBeUndefined();
    }
  });

  it.each([
    {
      label: 'two full reads at concurrency 1',
      concurrency: '1',
      secondArgs: {},
    },
    {
      label: 'a ranged read plus a full read at concurrency 4',
      concurrency: '4',
      secondArgs: { offset: 0, limit: 1 },
    },
  ])(
    'lets two concurrent early reads of one inode both commit without a re-read ($label)',
    async ({ concurrency, secondArgs }) => {
      vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', concurrency);
      const { dir, fileA } = makeWorkspace();
      const fileReadCache = new FileReadCache();
      // Only an accepted commit reaches applyStagedOps, so counting it observes
      // both siblings landing regardless of which commits last. The final cache
      // entry alone cannot: when the full read lands last it looks identical to
      // the ranged sibling having been refused.
      const acceptedCommits = vi.spyOn(fileReadCache, 'applyStagedOps');
      let execCount = 0;
      const stagedExecs: boolean[] = [];

      // Records a full read unless the call asked for a range, mirroring how
      // read_file reports `full` / `range` to the session cache.
      const recordingRead = new (class extends BaseDeclarativeTool<
        { file_path: string; offset?: number; limit?: number },
        ToolResult
      > {
        constructor() {
          super(ToolNames.READ_FILE, 'ReadFile', 'Recording read', Kind.Read, {
            type: 'object',
            properties: {
              file_path: { type: 'string' },
              offset: { type: 'number' },
              limit: { type: 'number' },
            },
            required: ['file_path'],
          });
        }
        protected createInvocation(params: {
          file_path: string;
          offset?: number;
          limit?: number;
        }): ToolInvocation<
          { file_path: string; offset?: number; limit?: number },
          ToolResult
        > {
          return new (class extends BaseToolInvocation<
            { file_path: string; offset?: number; limit?: number },
            ToolResult
          > {
            override getDescription(): string {
              return params.file_path;
            }
            override async getDefaultPermission() {
              return 'allow' as const;
            }
            async execute(): Promise<ToolResult> {
              execCount++;
              const ranged = params.limit !== undefined;
              fileReadCache.recordRead(
                params.file_path,
                statSync(params.file_path),
                {
                  full: !ranged,
                  cacheable: true,
                  ...(ranged && {
                    range: { offset: params.offset ?? 0, limit: params.limit! },
                  }),
                },
              );
              // A staged (early) execution must not touch the shared cache.
              stagedExecs.push(
                fileReadCache.check(statSync(params.file_path)).state !==
                  'fresh',
              );
              return {
                llmContent: `body:${execCount}`,
                returnDisplay: 'ok',
              };
            }
          })(params);
        }
      })();

      const config = makeTestConfig({
        cwd: dir,
        fileReadCache,
        tools: new Map([[ToolNames.READ_FILE, recordingRead as never]]),
        streamingEnabled: true,
      });

      const result = await runAgentLoop({
        client: makeScriptedClient([
          async function* () {
            yield {
              type: LlmEventType.ToolCallRequest,
              value: makeRequest('same-1', ToolNames.READ_FILE, {
                file_path: fileA,
              }),
            };
            yield {
              type: LlmEventType.ToolCallRequest,
              value: makeRequest('same-2', ToolNames.READ_FILE, {
                file_path: fileA,
                ...secondArgs,
              }),
            };
            // Keep the stream open until BOTH calls were dispatched early, or
            // the batch closes the prefix before the second eligibility check
            // runs and the sibling-stage path is never exercised.
            await vi.waitFor(() => {
              expect(execCount).toBe(2);
            });
            return undefined;
          },
          emptyStream,
        ]),
        config,
        signal: new AbortController().signal,
        first: {
          parts: [{ text: 'two reads of one file' }],
          promptId: 'p1',
          options: { type: SendMessageType.UserQuery },
        },
        useEventBus: true,
      });

      expect(result.reason).toBe('completed');
      // Each call runs exactly once: a sibling stage's commit must not
      // invalidate the other stage and force a second execution.
      expect(execCount).toBe(2);
      // Both executions ran under staging, so this really witnessed two
      // sibling stages on one inode rather than one early + one normal read.
      expect(stagedExecs).toEqual([true, true]);
      expect(acceptedCommits).toHaveBeenCalledTimes(2);
      const live = fileReadCache.check(statSync(fileA));
      expect(live.state).toBe('fresh');
      if (live.state === 'fresh') {
        // Both reads landed, so the full read's flags survive (sticky-on-true).
        expect(live.entry.lastReadWasFull).toBe(true);
        expect(live.entry.readResidentInHistory).toBe(true);
      }

      // The user-visible consequence: a later full read still hits the
      // `file_unchanged` fast path instead of paying for a re-read.
      const followUp = new ReadFileTool(config).build({ file_path: fileA });
      const followUpResult = await followUp.execute(
        new AbortController().signal,
      );
      expect(String(followUpResult.llmContent)).toContain(
        'unchanged since it was last read',
      );
    },
  );

  it('lets a read_file and a grep_search early read of one inode both commit without a re-read', async () => {
    vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '4');
    const { dir, fileA } = makeWorkspace();
    const fileReadCache = new FileReadCache();
    let execCount = 0;
    const stagedExecs: boolean[] = [];

    const observe = (filePath: string) => {
      execCount++;
      stagedExecs.push(
        fileReadCache.check(statSync(filePath)).state !== 'fresh',
      );
    };

    const readTool = new DelayedReadTool(
      { getFileReadCache: () => fileReadCache } as unknown as Config,
      {
        onExecute: async ({ file_path }) => {
          observe(file_path);
          return { llmContent: 'read-body', returnDisplay: 'read' };
        },
      },
    );
    // grep records its hits through the real read-tracking helper, which is
    // the second producer that can stage a read of the same inode.
    const grepTool = new (class extends BaseDeclarativeTool<
      { pattern: string },
      ToolResult
    > {
      constructor(private readonly cfg: Config) {
        super(ToolNames.GREP, 'Grep', 'Tracking grep', Kind.Search, {
          type: 'object',
          properties: { pattern: { type: 'string' } },
          required: ['pattern'],
        });
      }
      protected createInvocation(params: {
        pattern: string;
      }): ToolInvocation<{ pattern: string }, ToolResult> {
        const cfg = this.cfg;
        return new (class extends BaseToolInvocation<
          { pattern: string },
          ToolResult
        > {
          override getDescription(): string {
            return params.pattern;
          }
          override async getDefaultPermission() {
            return 'allow' as const;
          }
          async execute(): Promise<ToolResult> {
            observe(fileA);
            await recordGrepResultFileReads(cfg, [fileA]);
            return { llmContent: 'grep-body', returnDisplay: 'grep' };
          }
        })(params);
      }
    })({ getFileReadCache: () => fileReadCache } as unknown as Config);

    const config = makeTestConfig({
      cwd: dir,
      fileReadCache,
      tools: new Map([
        [ToolNames.READ_FILE, readTool as never],
        [ToolNames.GREP, grepTool as never],
      ]),
      streamingEnabled: true,
    });

    const result = await runAgentLoop({
      client: makeScriptedClient([
        async function* () {
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('mix-read', ToolNames.READ_FILE, {
              file_path: fileA,
            }),
          };
          yield {
            type: LlmEventType.ToolCallRequest,
            value: makeRequest('mix-grep', ToolNames.GREP, {
              pattern: 'alpha-content',
            }),
          };
          await vi.waitFor(() => {
            expect(execCount).toBe(2);
          });
          return undefined;
        },
        emptyStream,
      ]),
      config,
      signal: new AbortController().signal,
      first: {
        parts: [{ text: 'read and grep one file' }],
        promptId: 'p1',
        options: { type: SendMessageType.UserQuery },
      },
      useEventBus: true,
    });

    expect(result.reason).toBe('completed');
    expect(execCount).toBe(2);
    expect(stagedExecs).toEqual([true, true]);
    const live = fileReadCache.check(statSync(fileA));
    expect(live.state).toBe('fresh');
    if (live.state === 'fresh') {
      expect(live.entry.lastReadWasFull).toBe(true);
      expect(live.entry.readResidentInHistory).toBe(true);
    }
  });
});
