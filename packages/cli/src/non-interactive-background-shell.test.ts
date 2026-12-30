/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Keep this import first so its mocks are registered before importing core.
import {
  createNonInteractiveCliTestFixture,
  createStreamFromEvents,
  setupMetricsMock,
  useSharedLoopWithModToolHooks,
} from './non-interactive-cli.test-support.js';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  CronScheduler,
  Kind,
  LlmEventType,
  OutputFormat,
  ToolNames,
  type ToolResult,
} from '@qwen-code/qwen-code-core';
import { MAX_RETAINED_TERMINAL_SHELLS } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { SHELL_NOTIFICATION_ID_METADATA } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithSessionStartMessage } from './nonInteractive/session-start-message.js';
import { runNonInteractive } from './nonInteractiveCli.js';

const MINUTE = 60_000;

describe('background shells of a one-shot run', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;
  let dir: string;
  let replies: string[];
  let onAnswer: (() => void) | undefined;

  beforeEach(async () => {
    // Files are still read for real, which `until` waits for.
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
        'performance',
      ],
    });
    dir = mkdtempSync(join(tmpdir(), 'one-shot-shell-'));
    fixture = await createNonInteractiveCliTestFixture();
    setupMetricsMock();
    onAnswer = undefined;
    replies = ['The answer.', 'A remark.', 'Another remark.'];
    fixture.mockLlmClient.sendMessageStream.mockImplementation(() => {
      if (fixture.mockLlmClient.sendMessageStream.mock.calls.length === 1) {
        onAnswer?.();
      }
      return createStreamFromEvents([
        { type: LlmEventType.Content, value: replies.shift()! },
      ]);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A shell that settles when it is stopped, as a killed process does. */
  function startShell(
    shellId: string,
    observeExit?: () => Promise<void> | undefined,
  ) {
    const { backgroundShellRegistry: shells } = fixture;
    const abortController = new AbortController();
    abortController.signal.addEventListener('abort', () => {
      setTimeout(() => shells.cancel(shellId, Date.now()), 200);
    });
    shells.register(
      {
        shellId,
        command: `run ${shellId}`,
        cwd: dir,
        status: 'running',
        startTime: Date.now(),
        outputPath: join(dir, `${shellId}.output`),
        toolUseId: `call_${shellId}`,
        abortController,
      },
      observeExit,
    );
  }

  function run(options = {}) {
    let exitCode: number | undefined;
    void runNonInteractive(
      fixture.mockConfig,
      fixture.mockSettings,
      'Prompt',
      'prompt-id',
      options,
    ).then((code) => (exitCode = code));
    return () => exitCode;
  }

  /** Waits until the run has got there, while its clock advances by `step`. */
  async function until(condition: () => boolean, step = 0) {
    while (!condition()) {
      if (step) await vi.advanceTimersByTimeAsync(step);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  /** What the model was sent after the prompt. */
  const notices = () =>
    fixture.mockLlmClient.sendMessageStream.mock.calls
      .slice(1)
      .map(([parts]) => JSON.stringify(parts));
  const stdout = () =>
    fixture.processStdoutSpy.mock.calls.map(([text]) => text).join('');
  const stderr = () =>
    fixture.processStderrSpy.mock.calls.map(([text]) => text).join('');

  const structuredReply = (promptId: string) =>
    createStreamFromEvents([
      {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'schema-call',
          name: ToolNames.STRUCTURED_OUTPUT,
          args: { ok: true },
          isClientInitiated: false,
          prompt_id: promptId,
        },
      },
    ]);

  it('waits for a command and gives the model its notice', async () => {
    onAnswer = () => startShell('bg_1');
    const exitCode = run();
    await until(() => stdout() === 'The answer.\n');
    await pass(5 * MINUTE);
    expect(exitCode()).toBeUndefined();

    fixture.backgroundShellRegistry.complete('bg_1', 0, Date.now());
    await until(() => exitCode() !== undefined, 100);
    expect(exitCode()).toBe(0);
    expect(notices()).toEqual([
      expect.stringContaining('<status>completed</status>'),
    ]);
    expect(stdout()).toBe('The answer.\nA remark.\n');
    expect(stderr()).not.toContain('Stopped background command');
    expect(fixture.backgroundShellRegistry.hasNotificationCallback).toBe(false);
  });

  it('stops each command 10 minutes after only waiting is left', async () => {
    onAnswer = () => {
      startShell('bg_1');
      startShell('bg_2');
    };
    const exitCode = run();
    await until(() => stdout() === 'The answer.\n');
    await pass(8 * MINUTE);
    fixture.backgroundShellRegistry.complete('bg_1', 0, Date.now());
    await pass(100);
    await until(() => stdout() === 'The answer.\nA remark.\n');
    // That turn does not restart the time of the other command.
    await pass(2 * MINUTE - 1000);
    expect(fixture.backgroundShellRegistry.get('bg_2')?.status).toBe('running');

    await pass(2000);
    await until(() => exitCode() !== undefined, 100);
    expect(exitCode()).toBe(0);
    expect(notices()).toHaveLength(2);
    expect(notices()[1]).toContain('<status>cancelled</status>');
    expect(notices()[1]).toContain('after waiting 10 minutes for it.');
    expect(notices()[0]).not.toContain('after waiting');
    expect(stdout()).toBe('The answer.\nA remark.\nAnother remark.\n');
    expect(stderr()).toBe(
      'Stopped background command "run bg_2" after waiting 10 minutes for it.\n',
    );
  });

  it('gives the model a notice while a scheduled task is still to come', async () => {
    const { mockConfig, backgroundShellRegistry: shells } = fixture;
    const scheduler = new CronScheduler();
    const job = scheduler.create('* * * * *', 'Later.', true);
    job.lastFiredAt = Date.now() + 60 * MINUTE;
    vi.mocked(mockConfig.isCronEnabled).mockReturnValue(true);
    vi.mocked(mockConfig.getCronScheduler).mockReturnValue(scheduler);
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    onAnswer = () => {
      startShell('bg_1');
      startShell('bg_2');
    };
    const exitCode = run();
    await until(() => stdout().includes('The answer.'));
    await pass(MINUTE);
    shells.complete('bg_1', 0, Date.now());
    await pass(100);
    await until(() => stdout().includes('A remark.'));
    // The task may still need the other command.
    await pass(20 * MINUTE);
    expect(shells.get('bg_2')?.status).toBe('running');

    scheduler.delete(job.id);
    await pass(10 * MINUTE - 1000);
    expect(shells.get('bg_2')?.status).toBe('running');
    await pass(2000);
    await until(() => exitCode() !== undefined, 100);
    expect(exitCode()).toBe(0);
    expect(notices()).toEqual([
      expect.stringContaining('<status>completed</status>'),
      expect.stringContaining('after waiting 10 minutes for it.'),
    ]);
    expect(taskFrames()).toEqual([
      ['task_started', undefined],
      ['task_started', undefined],
      ['task_notification', 'completed'],
      ['task_notification', 'cancelled'],
      ['result', 'Another remark.'],
    ]);
  });

  it('gives the model a notice with the results of its tools', async () => {
    const { backgroundShellRegistry: shells, mockLlmClient } = fixture;
    const running = ['bg_1', 'bg_2', 'bg_3'];
    const exit = () => shells.complete(running.shift()!, 0, Date.now());
    const recordNotification = vi.fn();
    Object.assign(fixture.mockConfig.getChatRecordingService()!, {
      recordNotification,
    });
    useSharedLoopWithModToolHooks();
    fixture.mockCoreExecuteToolCall.mockResolvedValue({
      callId: 'call',
      responseParts: [{ text: 'tool result' }],
    });
    const modelRequests: string[] = [];
    // One tool call in the turn of the prompt, one in the turn of a notice.
    mockLlmClient.sendMessageStream.mockImplementation(
      (parts, _, __, options) => {
        const request = mockLlmClient.sendMessageStream.mock.calls.length;
        if (request === 1) running.forEach((id) => startShell(id));
        // Completion can arrive while the tool-result request is being prepared.
        if (request % 2 === 0) exit();
        modelRequests.push(
          JSON.stringify([
            ...parts,
            ...(options.takePendingNotifications?.() ?? []),
          ]),
        );
        return createStreamFromEvents([
          request % 2
            ? {
                type: LlmEventType.ToolCallRequest,
                value: {
                  callId: `call_${request}`,
                  name: 'test-tool',
                  args: {},
                  isClientInitiated: false,
                  prompt_id: 'prompt-id',
                },
              }
            : { type: LlmEventType.Content, value: replies.shift()! },
        ]);
      },
    );
    const exitCode = run();
    await until(() => stdout() === 'The answer.\n');
    exit();
    await until(() => exitCode() !== undefined, 100);
    expect(modelRequests.slice(1)).toEqual([
      expect.stringMatching(/tool result.*<task-id>bg_1</),
      expect.stringContaining('<task-id>bg_2<'),
      expect.stringMatching(/tool result.*<task-id>bg_3</),
    ]);
    // The client records the notice that is a message of its own.
    expect(recordNotification.mock.calls.map(([, label]) => label)).toEqual([
      expect.stringContaining('bg_1'),
      expect.stringContaining('bg_3'),
    ]);
    expect(stdout()).toBe('The answer.\nA remark.\n');
  });

  it('does not count the time that a background agent still works', async () => {
    const { mockBackgroundTaskRegistry } = fixture;
    mockBackgroundTaskRegistry.hasUnfinalizedTasks.mockReturnValue(true);
    onAnswer = () => startShell('bg_1');
    const exitCode = run();
    await until(() => stdout() === 'The answer.\n');
    await pass(30 * MINUTE);
    mockBackgroundTaskRegistry.hasUnfinalizedTasks.mockReturnValue(false);
    await pass(9 * MINUTE);
    expect(fixture.backgroundShellRegistry.get('bg_1')?.status).toBe('running');
    await pass(2 * MINUTE);
    await until(() => exitCode() !== undefined, 100);
    expect(stderr()).toContain('Stopped background command "run bg_1"');
  });

  it.each(['agent', 'workflow'])(
    'pauses an existing wait during a later %s',
    async (kind) => {
      const {
        backgroundShellRegistry: shells,
        mockBackgroundTaskRegistry,
        mockWorkflowRunRegistry,
        mockLlmClient,
      } = fixture;
      const isWorking =
        kind === 'agent'
          ? mockBackgroundTaskRegistry.hasUnfinalizedTasks
          : mockWorkflowRunRegistry.hasRunningEntries;
      onAnswer = () => {
        startShell('bg_1');
        startShell('bg_2');
      };
      const send = mockLlmClient.sendMessageStream.getMockImplementation()!;
      mockLlmClient.sendMessageStream.mockImplementation((...args) => {
        if (mockLlmClient.sendMessageStream.mock.calls.length === 2) {
          isWorking.mockReturnValue(true);
        }
        return send(...args);
      });
      const exitCode = run();
      await until(() => stdout() === 'The answer.\n');
      await pass(2 * MINUTE);
      shells.complete('bg_1', 0, Date.now());
      await until(() => stdout().includes('A remark.'), 100);
      await pass(12 * MINUTE);
      isWorking.mockReturnValue(false);
      await pass(7 * MINUTE);
      expect(shells.get('bg_2')?.abortController.signal.aborted).toBe(false);
      await pass(2 * MINUTE);
      expect(shells.get('bg_2')?.abortController.signal.aborted).toBe(true);
      await until(() => exitCode() !== undefined, 100);
      expect(stderr()).toContain('Stopped background command "run bg_2"');
    },
  );

  it('stops an overdue command during a model-only completion turn', async () => {
    const { backgroundShellRegistry: shells, mockLlmClient } = fixture;
    let finishFollowUp!: () => void;
    const followUp = new Promise<void>((resolve) => {
      finishFollowUp = resolve;
    });
    const send = mockLlmClient.sendMessageStream.getMockImplementation()!;
    onAnswer = () => {
      startShell('bg_1');
      startShell('bg_2');
    };
    mockLlmClient.sendMessageStream.mockImplementation((...args) =>
      mockLlmClient.sendMessageStream.mock.calls.length === 2
        ? (async function* () {
            await followUp;
            yield { type: LlmEventType.Content, value: 'Follow-up reply.' };
          })()
        : send(...args),
    );
    const exitCode = run();
    await until(() => stdout() === 'The answer.\n');
    await pass(9 * MINUTE);
    shells.complete('bg_1', 0, Date.now());
    await until(
      () => mockLlmClient.sendMessageStream.mock.calls.length === 2,
      100,
    );
    await pass(2 * MINUTE);
    const settled = shells.get('bg_2')?.status;
    finishFollowUp();
    await until(() => exitCode() !== undefined, 100);
    expect(settled).toBe('cancelled');
    expect(stderr()).toContain('Stopped background command "run bg_2"');
  });

  it.each(['scheduler', 'Mod', 'streaming'])(
    'pauses an existing wait during %s tool execution',
    async (route) => {
      const { backgroundShellRegistry: shells, mockLlmClient } = fixture;
      const streaming = route === 'streaming';
      let releaseStream!: () => void;
      const streamEnd = new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
      const finishReads: Array<() => void> = [];
      const reads = Array.from(
        { length: streaming ? 2 : 1 },
        () =>
          new Promise<void>((resolve) => {
            finishReads.push(resolve);
          }),
      );
      let started = 0;
      let finished = 0;
      const execute = async () => {
        await reads[started++]!;
        finished++;
        return { llmContent: 'Tool finished', returnDisplay: 'Tool finished' };
      };
      Object.assign(fixture.mockConfig.getChatRecordingService()!, {
        recordNotification: vi.fn(),
      });
      if (route === 'Mod') {
        useSharedLoopWithModToolHooks();
        fixture.mockCoreExecuteToolCall.mockImplementation(async () => {
          const result = await execute();
          return {
            callId: 'read-0',
            responseParts: [{ text: result.llmContent }],
          };
        });
      } else {
        Object.assign(fixture.mockConfig, {
          getDisableAllHooks: () => true,
          getMessageBus: () => undefined,
          getShellExecutionConfig: () => ({}),
          isStreamingToolDispatchEnabled: () => streaming,
        });
        const tool = new (class extends BaseDeclarativeTool<
          { file_path: string },
          ToolResult
        > {
          protected createInvocation(params: { file_path: string }) {
            return new (class extends BaseToolInvocation<
              { file_path: string },
              ToolResult
            > {
              getDescription() {
                return 'Read a file';
              }
              execute = execute;
            })(params);
          }
        })(ToolNames.READ_FILE, 'Read', 'Read a file', Kind.Read, {
          type: 'object',
        });
        const findTool = (name: string) =>
          name === tool.name ? tool : undefined;
        vi.mocked(fixture.mockToolRegistry.getTool).mockImplementation(
          findTool,
        );
        Object.assign(fixture.mockToolRegistry, {
          ensureTool: async (name: string) => findTool(name),
          isToolDeclared: (name: string) => name === tool.name,
        });
      }
      onAnswer = () => {
        startShell('bg_1');
        startShell('bg_2');
      };
      const send = mockLlmClient.sendMessageStream.getMockImplementation()!;
      mockLlmClient.sendMessageStream.mockImplementation((...args) =>
        mockLlmClient.sendMessageStream.mock.calls.length === 2
          ? (async function* () {
              for (const index of reads.keys()) {
                yield {
                  type: LlmEventType.ToolCallRequest,
                  value: {
                    callId: `read-${index}`,
                    name: ToolNames.READ_FILE,
                    args: { file_path: join(dir, `file-${index}`) },
                    isClientInitiated: false,
                    prompt_id: args[2],
                    streamingReady: streaming,
                  },
                };
              }
              if (streaming) await streamEnd;
            })()
          : send(...args),
      );

      const exitCode = run();
      await until(() => stdout() === 'The answer.\n');
      await pass(9 * MINUTE);
      shells.complete('bg_1', 0, Date.now());
      await vi.waitFor(() =>
        expect(started, `${stderr()} ${notices().join('\n')}`).toBe(
          reads.length,
        ),
      );
      const signal = shells.get('bg_2')!.abortController.signal;
      await pass(2 * MINUTE);
      expect(signal.aborted).toBe(false);
      if (streaming) {
        finishReads[0]!();
        await until(() => finished === 1);
        await pass(2 * MINUTE);
        expect(signal.aborted).toBe(false);
      }
      finishReads.at(-1)!();
      await until(() => finished === reads.length);
      await pass(MINUTE / 2);
      expect(signal.aborted).toBe(false);
      await pass(MINUTE / 2 + 1000);
      expect(signal.aborted).toBe(true);
      releaseStream();
      await until(() => exitCode() !== undefined, 100);
      expect(exitCode()).toBe(0);
    },
  );

  it.each(['task_stop', 'output flush', 'pipe drain'])(
    'preserves %s at the deadline',
    async (cause) => {
      const { backgroundShellRegistry: shells } = fixture;
      vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      let drained: Promise<void> | undefined;
      onAnswer = () => startShell('bg_1', () => drained);
      const exitCode = run();
      await until(() => stdout().includes('The answer.'));
      await pass(10 * MINUTE - 100);
      if (cause === 'task_stop') {
        shells.requestCancel('bg_1');
      } else {
        const entry = shells.get('bg_1')!;
        const fail = () => {
          writeFileSync(entry.outputPath, 'last line\n');
          shells.fail('bg_1', 'exited with code 7', Date.now(), {
            exitCode: 7,
            signal: null,
          });
        };
        if (cause === 'pipe drain') {
          let finishDrain!: () => void;
          drained = new Promise<void>((resolve) => {
            finishDrain = resolve;
          });
          setTimeout(() => {
            const settle = shells.registerPendingExitSettler('bg_1', fail);
            finishDrain();
            setTimeout(settle, 100);
          }, 300);
        } else {
          setTimeout(shells.registerPendingExitSettler('bg_1', fail), 300);
        }
      }
      await until(() => exitCode() !== undefined, 100);
      expect(stderr()).not.toContain('Stopped background command');
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_notification', cause === 'task_stop' ? 'cancelled' : 'failed'],
        ['result', cause === 'task_stop' ? 'The answer.' : 'A remark.'],
      ]);
      if (cause !== 'task_stop') {
        expect(shells.get('bg_1')).toMatchObject({ exitCode: 7 });
        expect(notices()[0]).toContain('last line');
      }
    },
  );

  it('keeps a startup shell alive for the prompt and carries its JSON events forward', async () => {
    const {
      backgroundShellRegistry: shells,
      mockLlmClient,
      mockConfig,
      mockSettings,
    } = fixture;
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    let statusAtPrompt: string | undefined;
    mockLlmClient.sendMessageStream.mockImplementation(() => {
      const startup = mockLlmClient.sendMessageStream.mock.calls.length === 1;
      expect(shells.waitsForExit).toBe(!startup);
      if (startup) startShell('bg_1');
      else {
        statusAtPrompt = shells.get('bg_1')?.status;
        shells.requestCancel('bg_1');
      }
      return createStreamFromEvents([
        {
          type: LlmEventType.Content,
          value: startup ? 'Hook reply.' : 'Used the shell.',
        },
      ]);
    });
    let exitCode: number | undefined;
    void runWithSessionStartMessage(
      runNonInteractive,
      mockConfig,
      mockSettings,
      'Start a server',
      'Use the server',
      'startup#0',
    ).then((code) => (exitCode = code));
    await until(() => exitCode !== undefined, 100);
    expect(exitCode).toBe(0);
    expect(statusAtPrompt).toBe('running');
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(stdout()).not.toContain('Hook reply.');
    expect(taskFrames()).toEqual([
      ['task_started', undefined],
      ['task_notification', 'cancelled'],
      ['result', 'Used the shell.'],
    ]);
  });

  it.each([
    [OutputFormat.JSON, false],
    [OutputFormat.STREAM_JSON, false],
    [OutputFormat.JSON, true],
    [OutputFormat.STREAM_JSON, true],
  ] as const)(
    'sends startup exits during memory wait to the first prompt in %s (structured=%s)',
    async (format, structured) => {
      const {
        backgroundShellRegistry: shells,
        mockConfig,
        mockSettings,
        mockLlmClient,
      } = fixture;
      Object.assign(mockConfig.getChatRecordingService()!, {
        recordNotification: vi.fn(),
      });
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      if (structured) {
        vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
        useSharedLoopWithModToolHooks();
        fixture.mockCoreExecuteToolCall.mockResolvedValue({
          callId: 'schema-call',
          responseParts: [{ text: 'OK' }],
        });
      }
      let finishMemory!: () => void;
      const memory = new Promise<void>((resolve) => {
        finishMemory = resolve;
      });
      mockLlmClient.getPendingMemoryTaskPromises.mockReturnValueOnce([memory]);
      let modelNotices: unknown;
      mockLlmClient.sendMessageStream.mockImplementation(
        (_, _signal, promptId, options) => {
          if (promptId === 'startup#0') {
            startShell('bg_failed');
            startShell('bg_stopped');
          } else {
            modelNotices = options.takePendingNotifications();
          }
          return structured
            ? structuredReply(promptId)
            : createStreamFromEvents([
                {
                  type: LlmEventType.Content,
                  value:
                    promptId === 'startup#0' ? 'Hook reply.' : 'The answer.',
                },
              ]);
        },
      );
      let exitCode: number | undefined;
      void runWithSessionStartMessage(
        runNonInteractive,
        mockConfig,
        mockSettings,
        'Start tools',
        'Use the result',
        'startup#0',
      ).then((code) => (exitCode = code));
      await until(
        () => mockLlmClient.getPendingMemoryTaskPromises.mock.calls.length > 0,
      );
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(1);
      shells.fail('bg_failed', 'exited with code 7', Date.now(), {
        exitCode: 7,
        signal: null,
      });
      shells.requestCancel('bg_stopped');
      await pass(200);
      finishMemory();

      await until(() => exitCode !== undefined, 100);
      expect(exitCode).toBe(0);
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      const [parts, , promptId] =
        mockLlmClient.sendMessageStream.mock.calls[1]!;
      expect(parts).toEqual([{ text: 'Use the result' }]);
      expect(promptId).toBe('startup#1');
      expect(modelNotices).toEqual([
        {
          text: expect.stringMatching(
            /<task-id>bg_failed<[^]*<status>failed<[^]*exited with code 7/,
          ),
          partMetadata: { [SHELL_NOTIFICATION_ID_METADATA]: 'bg_failed' },
        },
      ]);
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_started', undefined],
        ...(format === OutputFormat.STREAM_JSON
          ? [['result', structured ? '{"ok":true}' : 'Hook reply.']]
          : []),
        ['task_notification', 'failed'],
        ['task_notification', 'cancelled'],
        ['result', structured ? '{"ok":true}' : 'The answer.'],
      ]);
    },
  );

  it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'carries shells across a structured startup result in %s',
    async (format) => {
      const {
        backgroundShellRegistry: shells,
        mockConfig,
        mockSettings,
        mockLlmClient,
        mockCoreExecuteToolCall,
      } = fixture;
      Object.assign(mockConfig.getChatRecordingService()!, {
        recordNotification: vi.fn(),
      });
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
      useSharedLoopWithModToolHooks();
      mockCoreExecuteToolCall.mockResolvedValue({
        callId: 'schema-call',
        responseParts: [{ text: 'OK' }],
      });
      // More completed shells than the registry retains for inspection.
      const gapShells = Array.from(
        { length: MAX_RETAINED_TERMINAL_SHELLS + 1 },
        (_, id) => `bg_gap_${id}`,
      );
      let statusAtPrompt: string | undefined;
      let modelNotices: unknown;
      mockLlmClient.sendMessageStream.mockImplementation(
        (_, _signal, _id, options) => {
          const startup =
            mockLlmClient.sendMessageStream.mock.calls.length === 1;
          if (startup) startShell('bg_1');
          else {
            statusAtPrompt = shells.get('bg_1')?.status;
            modelNotices = options.takePendingNotifications();
          }
          return structuredReply(startup ? 'startup#0' : 'startup#1');
        },
      );
      let exitCode: number | undefined;
      void runWithSessionStartMessage(
        async (...args) => {
          const code = await runNonInteractive(...args);
          if (args[3] === 'startup#0' && code === 0) {
            for (const id of gapShells) {
              startShell(id);
              shells.complete(id, 0, Date.now());
            }
            expect(shells.get(gapShells[0])).toBeUndefined();
          }
          return code;
        },
        mockConfig,
        mockSettings,
        'Start a server',
        'Use the server',
        'startup#0',
      ).then((code) => (exitCode = code));
      await until(() => exitCode !== undefined, 100);
      expect(exitCode).toBe(0);
      expect(statusAtPrompt).toBe('running');
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(modelNotices).toContainEqual({
        text: expect.stringContaining('<task-id>bg_gap_0</task-id>'),
        partMetadata: { [SHELL_NOTIFICATION_ID_METADATA]: 'bg_gap_0' },
      });
      const frames = taskMessages();
      expect(
        frames
          .filter((frame) => frame.type !== 'result')
          .map(({ subtype, data }) => [subtype, data.task_id, data.status]),
      ).toEqual([
        ['task_started', 'bg_1', undefined],
        ...gapShells.map((id) => ['task_started', id, undefined]),
        ...gapShells.map((id) => ['task_notification', id, 'completed']),
        ['task_notification', 'bg_1', 'cancelled'],
      ]);
      expect(frames.at(-1)).toMatchObject({
        type: 'result',
        result: '{"ok":true}',
      });
    },
  );

  it.each([
    ['workflow cleanup', OutputFormat.JSON, 'SIGINT', 130],
    ['memory wait', OutputFormat.STREAM_JSON, 'SIGTERM', 143],
    ['handoff', OutputFormat.JSON, 'SIGTERM', 143],
  ] as const)(
    'cancels the invocation during the startup %s',
    async (stage, format, signal, exitCode) => {
      const {
        backgroundShellRegistry: shells,
        mockConfig,
        mockSettings,
        mockLlmClient,
        mockWorkflowRunRegistry,
        mockCoreExecuteToolCall,
      } = fixture;
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
      useSharedLoopWithModToolHooks();
      mockCoreExecuteToolCall.mockResolvedValue({
        callId: 'schema-call',
        responseParts: [{ text: 'OK' }],
      });
      let waiting = false;
      let finished = false;
      const pending = new Promise<never>(() => {});
      if (stage === 'workflow cleanup') {
        mockWorkflowRunRegistry.list.mockReturnValue([{ runId: 'workflow' }]);
        mockWorkflowRunRegistry.getHandle.mockReturnValue({
          completion: pending,
        });
        mockWorkflowRunRegistry.abortAll.mockImplementationOnce(() => {
          waiting = true;
        });
      } else if (stage === 'memory wait') {
        vi.mocked(
          mockLlmClient.getPendingMemoryTaskPromises,
        ).mockImplementationOnce(() => {
          waiting = true;
          return [pending];
        });
      }
      mockLlmClient.sendMessageStream.mockImplementation(() => {
        startShell('bg_1');
        return structuredReply('startup#0');
      });
      const result = runWithSessionStartMessage(
        async (...args) => {
          const code = await runNonInteractive(...args);
          if (stage === 'handoff' && args[3] === 'startup#0' && code === 0) {
            process.emit(signal, signal);
          }
          return code;
        },
        mockConfig,
        mockSettings,
        'Start a server',
        'Use the server',
        'startup#0',
      );
      void result.catch(() => {}).finally(() => (finished = true));
      if (stage !== 'handoff') {
        await until(() => waiting || finished);
        expect(waiting).toBe(true);
        process.emit(signal, signal);
      }
      await until(() => finished, 100);
      await expect(result).rejects.toThrow(`process.exit(${exitCode}) called`);
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(1);
      expect(shells.get('bg_1')?.status).toBe('cancelled');
      const frames = taskMessages();
      expect(
        frames.map(({ type, subtype }) => (type === 'result' ? type : subtype)),
      ).toEqual(['task_started', 'task_notification', 'result']);
      expect(frames.at(-1)).toMatchObject({
        is_error: true,
        terminal_reason: 'cancelled',
      });
    },
  );

  it('cancels late registrations when structured output ends a completion turn', async () => {
    const {
      backgroundShellRegistry: shells,
      mockConfig,
      mockLlmClient,
      mockBackgroundTaskRegistry,
      mockCoreExecuteToolCall,
    } = fixture;
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
    useSharedLoopWithModToolHooks();
    mockCoreExecuteToolCall.mockResolvedValue({
      callId: 'schema-call',
      responseParts: [{ text: 'OK' }],
    });
    mockBackgroundTaskRegistry.abortAll.mockImplementation(() =>
      startShell('bg_late'),
    );
    mockLlmClient.sendMessageStream.mockImplementation(() => {
      if (mockLlmClient.sendMessageStream.mock.calls.length === 1) {
        startShell('bg_1');
        return createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Waiting.' },
        ]);
      }
      return structuredReply('prompt-id');
    });
    fixture.processStdoutSpy.mockImplementation((frame: string) => {
      if (JSON.parse(frame).type === 'result') startShell('bg_after_result');
      return true;
    });
    const exitCode = run();
    await until(() => stdout().includes('Waiting.'));
    shells.complete('bg_1', 0, Date.now());
    await until(() => exitCode() !== undefined, 100);
    expect(exitCode()).toBe(0);
    expect(shells.get('bg_late')?.status).toBe('cancelled');
    expect(shells.get('bg_after_result')?.status).toBe('cancelled');
    expect(shells.hasNotificationCallback).toBe(false);
    startShell('bg_after_unbind');
    expect(shells.get('bg_after_unbind')?.status).toBe('cancelled');
    expect(shells.get('bg_after_unbind')?.abortController.signal.aborted).toBe(
      true,
    );
    expect(taskFrames()).toEqual([
      ['task_started', undefined],
      ['task_notification', 'completed'],
      ['task_started', undefined],
      ['task_notification', 'cancelled'],
      ['result', '{"ok":true}'],
    ]);
  });

  it('starts no turn for a command that the model stopped', async () => {
    vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    onAnswer = () => {
      startShell('bg_1');
      fixture.backgroundShellRegistry.requestCancel('bg_1');
    };
    const exitCode = run();
    await until(() => exitCode() !== undefined, 100);
    expect(exitCode()).toBe(0);
    expect(notices()).toEqual([]);
    expect(taskFrames()).toEqual([
      ['task_started', undefined],
      ['task_notification', 'cancelled'],
      ['result', 'The answer.'],
    ]);
  });

  it.each([
    ['model error', undefined, 'broken'],
    ['model error', 'wall time', 'process.exit(55) called'],
    ['structured result', 'SIGINT', 'process.exit(130) called'],
    ['structured result', 'SIGTERM', 'process.exit(143) called'],
    ['structured result', 'wall time', 'process.exit(55) called'],
    ['loop', 'SIGTERM', 'process.exit(143) called'],
    ['loop', 'wall time', 'process.exit(55) called'],
    ['turn limit', 'SIGTERM', 'process.exit(143) called'],
  ] as const)(
    'handles %s and %s while a shell flushes on early exit',
    async (ending, interrupt, error) => {
      const {
        backgroundShellRegistry: shells,
        mockConfig,
        mockLlmClient,
      } = fixture;
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      if (ending === 'structured result') {
        vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
        useSharedLoopWithModToolHooks();
        fixture.mockCoreExecuteToolCall.mockResolvedValue({
          callId: 'schema-call',
          responseParts: [{ text: 'OK' }],
        });
      }
      if (interrupt === 'wall time')
        vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(5);
      let finishFlush!: () => void;
      const flushed = new Promise<void>((resolve) => {
        finishFlush = resolve;
      });
      let settle!: () => void;
      mockLlmClient.sendMessageStream.mockImplementation(() => {
        startShell('bg_1');
        startShell('bg_2', () => flushed);
        settle = shells.registerPendingExitSettler('bg_2', () => {
          shells.complete('bg_2', 0, Date.now());
          finishFlush();
        });
        if (ending === 'model error') throw new Error('broken');
        if (ending === 'loop')
          return createStreamFromEvents([{ type: LlmEventType.LoopDetected }]);
        if (ending === 'turn limit')
          return createStreamFromEvents([
            { type: LlmEventType.MaxSessionTurns },
          ]);
        return structuredReply('prompt-id');
      });
      let ended = false;
      const result = runNonInteractive(
        mockConfig,
        fixture.mockSettings,
        'Prompt',
        'prompt-id',
      );
      void result.catch(() => {}).finally(() => (ended = true));
      await until(() => shells.isClosed || ended, 100);
      if (interrupt === 'SIGINT' || interrupt === 'SIGTERM')
        process.emit(interrupt, interrupt);
      await pass(interrupt === 'wall time' ? 5200 : 100);
      expect(ended).toBe(false);
      expect(shells.get('bg_1')?.abortController.signal.aborted).toBe(true);
      expect(shells.get('bg_2')?.status).toBe('running');
      settle();
      await until(() => ended, 100);
      await expect(result).rejects.toThrow(error);
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_started', undefined],
        ['task_notification', 'cancelled'],
        ['task_notification', 'completed'],
        ['result', undefined],
      ]);
      const terminal = taskMessages().at(-1);
      expect(terminal?.is_error).toBe(true);
      if (interrupt)
        expect(terminal?.terminal_reason).toBe(
          interrupt === 'wall time' ? 'budget_exceeded' : 'cancelled',
        );
    },
  );

  it('leaves the commands of a session alone', async () => {
    startShell('bg_1');
    const exitCode = run({
      sessionTurn: true,
      captureMonitorNotifications: false,
      captureMonitorRegistrations: false,
    });
    await until(() => exitCode() !== undefined, 100);
    expect(fixture.backgroundShellRegistry.get('bg_1')?.status).toBe('running');
    expect(fixture.backgroundShellRegistry.hasNotificationCallback).toBe(false);
  });

  function taskMessages() {
    return stdout()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .flat()
      .filter(
        ({ type, subtype }) =>
          type === 'result' || String(subtype).startsWith('task_'),
      );
  }

  function taskFrames() {
    return taskMessages().map((frame) =>
      frame.type === 'result'
        ? ['result', frame.result]
        : [frame.subtype, frame.data.status],
    );
  }
});
