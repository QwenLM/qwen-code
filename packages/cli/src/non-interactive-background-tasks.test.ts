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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CronScheduler,
  LlmEventType,
  OutputFormat,
  ToolNames,
} from '@qwen-code/qwen-code-core';
import { MonitorRegistry } from '@qwen-code/qwen-code-core/services/monitorRegistry.js';
import { FORCE_STOP_SHELL } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithSessionStartMessage } from './nonInteractive/session-start-message.js';
import { runNonInteractive } from './nonInteractiveCli.js';

const MINUTE = 60_000;

describe('background tasks of a one-shot run', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;
  let monitors: MonitorRegistry;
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
      ],
    });
    dir = mkdtempSync(join(tmpdir(), 'one-shot-shell-'));
    fixture = await createNonInteractiveCliTestFixture();
    monitors = new MonitorRegistry();
    vi.mocked(fixture.mockConfig.getMonitorRegistry).mockReturnValue(monitors);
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
  function startShell(shellId: string) {
    const { backgroundShellRegistry: shells } = fixture;
    const abortController = new AbortController();
    abortController.signal.addEventListener('abort', () => {
      setTimeout(() => shells.cancel(shellId, Date.now()), 200);
    });
    shells.register({
      shellId,
      command: `run ${shellId}`,
      cwd: dir,
      status: 'running',
      startTime: Date.now(),
      outputPath: join(dir, `${shellId}.output`),
      toolUseId: `call_${shellId}`,
      abortController,
    });
  }

  /** A monitor that holds an unfinished line until it is stopped. */
  function startMonitor(
    monitorId: string,
    options: {
      idleTimeoutMs?: number;
      ownerAgentId?: string;
      todoWorkChainId?: string;
    } = {},
  ) {
    const abortController = new AbortController();
    abortController.signal.addEventListener('abort', () =>
      monitors.emitEvent(monitorId, 'unfinished line'),
    );
    monitors.register({
      monitorId,
      command: `run ${monitorId}`,
      description: `watch ${monitorId}`,
      status: 'running',
      startTime: Date.now(),
      outputFile: '',
      toolUseId: `call_${monitorId}`,
      eventCount: 0,
      lastEventTime: 0,
      maxEvents: 10_000,
      idleTimeoutMs: 0,
      droppedLines: 0,
      abortController,
      ...options,
    });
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

  let callCount = 0;
  const toolCall = (name: string) =>
    createStreamFromEvents([
      {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: `call_${callCount++}`,
          name,
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-id',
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

  it('force-stops the remaining shell when a notification hits the turn limit in text output', async () => {
    const {
      mockConfig,
      mockSettings,
      backgroundShellRegistry: shells,
    } = fixture;
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.TEXT);
    vi.mocked(mockConfig.getMaxSessionTurns).mockReturnValue(1);
    onAnswer = () => {
      startShell('bg_finished');
      startShell('bg_running');
    };
    let stopReasonAtExit: unknown;
    vi.mocked(process.exit).mockImplementationOnce((code) => {
      stopReasonAtExit =
        shells.get('bg_running')?.abortController.signal.reason;
      throw new Error(`process.exit(${code}) called`);
    });
    const ended = runNonInteractive(
      mockConfig,
      mockSettings,
      'Prompt',
      'prompt-id',
    ).catch((error: unknown) => error);
    await until(() => stdout() === 'The answer.\n');

    shells.complete('bg_finished', 0, Date.now());
    await pass(500);

    await expect(ended).resolves.toMatchObject({
      message: 'process.exit(53) called',
    });
    expect(stopReasonAtExit).toBe(FORCE_STOP_SHELL);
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

  it('keeps the cron notification timing of a reusable session', async () => {
    const { mockConfig, mockBackgroundTaskRegistry } = fixture;
    const scheduler = new CronScheduler();
    const job = scheduler.create('* * * * *', 'Later.', true);
    job.lastFiredAt = Date.now() + 60 * MINUTE;
    vi.mocked(mockConfig.isCronEnabled).mockReturnValue(true);
    vi.mocked(mockConfig.getCronScheduler).mockReturnValue(scheduler);
    const exitCode = run({ sessionTurn: true });
    await until(() => stdout().includes('The answer.'));

    const [[notify]] =
      mockBackgroundTaskRegistry.setNotificationCallback.mock.calls;
    notify('Agent finished.', 'Agent finished.', {
      agentId: 'agent_1',
      status: 'completed',
    });
    await pass(500);
    const noticesBeforeCron = notices();
    scheduler.delete(job.id);
    await until(() => exitCode() !== undefined, 100);

    expect(noticesBeforeCron).toEqual([]);
    expect(notices()).toEqual([expect.stringContaining('Agent finished.')]);
  });

  it('gives the model a notice with the results of its tools', async () => {
    const { backgroundShellRegistry: shells, mockLlmClient } = fixture;
    const running = ['bg_1', 'bg_2', 'bg_3'];
    const exit = () => shells.complete(running.shift()!, 0, Date.now());
    vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    const recordNotification = vi.fn();
    Object.assign(fixture.mockConfig.getChatRecordingService()!, {
      recordNotification,
    });
    useSharedLoopWithModToolHooks();
    fixture.mockCoreExecuteToolCall.mockImplementation(async () => {
      exit();
      // As `task_stop` does. The model knows of this end.
      shells.cancel('bg_stopped', Date.now());
      return { callId: 'call', responseParts: [{ text: 'tool result' }] };
    });
    // One tool call in the turn of the prompt, one in the turn of a notice.
    mockLlmClient.sendMessageStream.mockImplementation(() => {
      const request = mockLlmClient.sendMessageStream.mock.calls.length;
      if (request === 1) [...running, 'bg_stopped'].forEach(startShell);
      return request % 2
        ? toolCall('test-tool')
        : createStreamFromEvents([
            { type: LlmEventType.Content, value: replies.shift()! },
          ]);
    });
    const exitCode = run();
    await until(() => stdout().includes('The answer.'));
    exit();
    await until(() => exitCode() !== undefined, 100);
    expect(notices()).toEqual([
      expect.stringMatching(/tool result.*<task-id>bg_1</),
      expect.stringContaining('<task-id>bg_2<'),
      expect.stringMatching(/tool result.*<task-id>bg_3</),
    ]);
    // The client records the notice that is a message of its own.
    expect(recordNotification.mock.calls.map(([, label]) => label)).toEqual([
      expect.stringContaining('bg_1'),
      expect.stringContaining('bg_3'),
    ]);
    expect(notices().join()).not.toContain('bg_stopped');
    expect(taskFrames()).toEqual([
      ...Array(4).fill(['task_started', undefined]),
      ['task_notification', 'completed'],
      ['task_notification', 'cancelled'],
      ['task_notification', 'completed'],
      ['task_notification', 'completed'],
      ['result', 'A remark.'],
    ]);
  });

  it('does not count the time that a background agent still works', async () => {
    const { mockBackgroundTaskRegistry } = fixture;
    onAnswer = () => startShell('bg_1');
    const exitCode = run();
    await until(() => stdout() === 'The answer.\n');
    mockBackgroundTaskRegistry.hasUnfinalizedTasks.mockReturnValue(true);
    await pass(30 * MINUTE);
    mockBackgroundTaskRegistry.hasUnfinalizedTasks.mockReturnValue(false);
    await pass(9 * MINUTE);
    expect(fixture.backgroundShellRegistry.get('bg_1')?.status).toBe('running');
    await pass(2 * MINUTE);
    await until(() => exitCode() !== undefined, 100);
    expect(stderr()).toContain('Stopped background command "run bg_1"');
  });

  it.each(['task_stop', 'exit'])(
    'reports a %s just before the limit as what it is',
    async (cause) => {
      const { backgroundShellRegistry: shells } = fixture;
      vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      onAnswer = () => startShell('bg_1');
      const exitCode = run();
      await until(() => stdout().includes('The answer.'));
      await pass(10 * MINUTE - 200);
      if (cause === 'task_stop') {
        shells.requestCancel('bg_1');
      } else {
        // Only its output is still being written.
        const settle = shells.registerPendingExitSettler('bg_1', () =>
          shells.fail('bg_1', 'exited with code 7', Date.now()),
        );
        setTimeout(settle, 500);
      }
      await until(() => exitCode() !== undefined, 100);
      expect(stderr()).not.toContain('Stopped background command');
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_notification', cause === 'task_stop' ? 'cancelled' : 'failed'],
        ['result', cause === 'task_stop' ? 'The answer.' : 'A remark.'],
      ]);
    },
  );

  it('leaves the commands of a SessionStart message to the prompt', async () => {
    const { backgroundShellRegistry: shells, mockLlmClient } = fixture;
    vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.JSON,
    );
    const flushOutput = vi.fn().mockResolvedValue(undefined);
    useSharedLoopWithModToolHooks(flushOutput);
    const atPrompt: unknown[] = [];
    let flushesAtPrompt: number | undefined;
    mockLlmClient.sendMessageStream.mockImplementation(() => {
      const request = mockLlmClient.sendMessageStream.mock.calls.length;
      if (request === 1) {
        expect(shells.waitsForExit).toBe(false);
        startShell('bg_1');
        startShell('bg_2');
        shells.fail('bg_1', 'exited with code 7', Date.now());
      }
      if (request === 2) {
        expect(shells.waitsForExit).toBe(true);
        atPrompt.push(...shells.getAll().map(({ status }) => status));
        flushesAtPrompt = flushOutput.mock.calls.length;
      }
      return createStreamFromEvents([
        {
          type: LlmEventType.Content,
          value: ['Hook reply.', 'The answer.', 'A remark.'][request - 1]!,
        },
      ]);
    });
    let exitCode: number | undefined;
    void runWithSessionStartMessage(
      runNonInteractive,
      fixture.mockConfig,
      fixture.mockSettings,
      'Start a server',
      'Use the server',
      'startup#0',
    ).then((code) => (exitCode = code));
    await until(() => mockLlmClient.sendMessageStream.mock.calls.length > 2, 1);
    shells.requestCancel('bg_2');
    await until(() => exitCode !== undefined, 100);
    expect(exitCode).toBe(0);
    expect(atPrompt).toEqual(['failed', 'running']);
    expect(flushesAtPrompt).toBe(1);
    expect(notices()).toEqual([
      expect.stringContaining('Use the server'),
      expect.stringMatching(/<task-id>bg_1<.*exited with code 7/),
    ]);
    expect(taskFrames()).toEqual([
      ['task_started', undefined],
      ['task_started', undefined],
      ['task_notification', 'failed'],
      ['task_notification', 'cancelled'],
      ['result', 'A remark.'],
    ]);
  });

  it('handles a closed stdout while SessionStart telemetry shuts down', async () => {
    const { mockConfig, mockSettings, mockLlmClient, mockShutdownTelemetry } =
      fixture;
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    let startShutdown!: () => void;
    let finishShutdown!: () => void;
    const shutdownStarted = new Promise<void>((resolve) => {
      startShutdown = resolve;
    });
    const shutdown = new Promise<void>((resolve) => {
      finishShutdown = resolve;
    });
    mockShutdownTelemetry.mockImplementationOnce(() => {
      startShutdown();
      return shutdown;
    });
    const stdoutListeners = process.stdout.listeners('error');
    const destroy = vi
      .spyOn(process.stdout, 'destroy')
      .mockReturnValue(process.stdout);
    const ended = runWithSessionStartMessage(
      runNonInteractive,
      mockConfig,
      mockSettings,
      'Hook message',
      'Prompt',
      'startup#0',
    );
    try {
      await shutdownStarted;
      expect(process.stdout.listeners('error')).toHaveLength(
        stdoutListeners.length + 1,
      );
      process.stdout.emit(
        'error',
        Object.assign(new Error('broken pipe'), { code: 'EPIPE' }),
      );
      expect(destroy).toHaveBeenCalledOnce();
    } finally {
      finishShutdown();
      await ended;
    }
    await expect(ended).resolves.toBe(0);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(process.stdout.listeners('error')).toEqual(stdoutListeners);
  });

  it('keeps the events of hook commands after they leave the registry', async () => {
    const { backgroundShellRegistry: shells, mockLlmClient } = fixture;
    vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.JSON,
    );
    mockLlmClient.sendMessageStream.mockImplementation(() => {
      const request = mockLlmClient.sendMessageStream.mock.calls.length;
      if (request === 1) {
        for (let i = 0; i < 33; i++) {
          startShell(`bg_${i}`);
          shells.complete(`bg_${i}`, 0, Date.now());
        }
      }
      return createStreamFromEvents([
        { type: LlmEventType.Content, value: replies.shift()! },
      ]);
    });
    const exitCode = await runWithSessionStartMessage(
      runNonInteractive,
      fixture.mockConfig,
      fixture.mockSettings,
      'Start commands',
      'Prompt',
      'startup#0',
    );

    expect(exitCode).toBe(0);
    expect(
      notices().some((notice) => notice.includes('<task-id>bg_0</task-id>')),
    ).toBe(true);
    const frames = taskFrames().map(([type]) => type);
    expect(frames.filter((type) => type === 'task_started')).toHaveLength(33);
    expect(frames.filter((type) => type === 'task_notification')).toHaveLength(
      33,
    );
    expect(frames.at(-1)).toBe('result');
  });

  it.each(['memory', 'Mod output'] as const)(
    'reports the hook shell if the budget expires while waiting for %s',
    async (waitingFor) => {
      const { mockConfig, mockLlmClient } = fixture;
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(1);
      const waitForMemory = waitingFor === 'memory';
      mockLlmClient.getPendingMemoryTaskPromises.mockReturnValueOnce([
        waitForMemory ? new Promise<never>(() => {}) : Promise.resolve(0),
      ]);
      if (!waitForMemory) {
        useSharedLoopWithModToolHooks(
          vi
            .fn()
            .mockImplementationOnce(() => pass(1_000))
            .mockResolvedValue(undefined),
        );
      }
      onAnswer = () => startShell('bg_hook');

      const run = vi.fn<typeof runNonInteractive>((...args) =>
        args[4]?.promptFollows
          ? runNonInteractive(...args)
          : Promise.resolve(0),
      );
      const ended = runWithSessionStartMessage(
        run,
        mockConfig,
        fixture.mockSettings,
        'Hook message',
        'Prompt',
        'startup#0',
      ).catch(() => undefined);
      if (waitForMemory) {
        await until(
          () =>
            mockLlmClient.getPendingMemoryTaskPromises.mock.calls.length > 0,
        );
        await pass(1_000);
      }
      await ended;

      expect(process.exit).toHaveBeenCalledWith(55);
      expect(run).toHaveBeenCalledOnce();
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_notification', 'cancelled'],
        ['result', undefined],
      ]);
      expect(stdout()).toContain('"terminal_reason":"budget_exceeded"');
    },
  );

  it('force-stops inherited shells when a prompt returns locally', async () => {
    const { mockConfig, mockLlmClient, backgroundShellRegistry } = fixture;
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    mockLlmClient.getChat.mockReturnValue({
      getHistory: () => [],
      getHistoryShallow: () => [],
    });
    startShell('bg_hook');

    const exitCode = await runNonInteractive(
      mockConfig,
      fixture.mockSettings,
      'Prompt',
      'startup#1',
      { continueInterrupted: true },
    );

    expect(exitCode).toBe(0);
    expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
    expect(
      backgroundShellRegistry.get('bg_hook')?.abortController.signal.reason,
    ).toBe(FORCE_STOP_SHELL);
  });

  it('keeps shell tracking after the hook submits structured output', async () => {
    const {
      mockConfig,
      mockLlmClient,
      backgroundShellRegistry: shells,
    } = fixture;
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
    useSharedLoopWithModToolHooks();
    fixture.mockCoreExecuteToolCall.mockResolvedValue({
      callId: 'call',
      responseParts: [{ text: 'OK' }],
    });
    mockLlmClient.sendMessageStream.mockImplementation(() => {
      if (mockLlmClient.sendMessageStream.mock.calls.length === 1) {
        startShell('bg_hook');
      } else {
        expect(shells.get('bg_hook')?.status).toBe('running');
        startShell('bg_prompt');
      }
      return toolCall(ToolNames.STRUCTURED_OUTPUT);
    });

    const exitCode = await runWithSessionStartMessage(
      runNonInteractive,
      mockConfig,
      fixture.mockSettings,
      'Hook message',
      'Prompt',
      'startup#0',
    );
    expect(exitCode).toBe(0);
    expect(taskFrames()).toEqual([
      ['task_started', undefined],
      ['task_started', undefined],
      ['task_notification', 'cancelled'],
      ['task_notification', 'cancelled'],
      ['result', '{}'],
    ]);
  });

  it('stops a command that starts while structured output ends the run', async () => {
    const { mockConfig, mockLlmClient, mockBackgroundTaskRegistry } = fixture;
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
    useSharedLoopWithModToolHooks();
    fixture.mockCoreExecuteToolCall.mockResolvedValue({
      callId: 'call',
      responseParts: [{ text: 'OK' }],
    });
    // An agent that is being stopped had already begun to start one.
    mockBackgroundTaskRegistry.abortAll.mockImplementation(() =>
      startShell('bg_late'),
    );
    const send = mockLlmClient.sendMessageStream.getMockImplementation()!;
    mockLlmClient.sendMessageStream.mockImplementation((...args) =>
      mockLlmClient.sendMessageStream.mock.calls.length === 2
        ? toolCall(ToolNames.STRUCTURED_OUTPUT)
        : send(...args),
    );
    onAnswer = () => {
      startShell('bg_1');
      startShell('bg_2');
    };
    const exitCode = run({ onResultEmitted: () => startShell('bg_after') });
    await until(() => stdout().includes('The answer.'));
    fixture.backgroundShellRegistry.complete('bg_1', 0, Date.now());
    await until(() => exitCode() !== undefined, 100);
    expect(exitCode()).toBe(0);
    expect(taskFrames()).toEqual([
      ['task_started', undefined],
      ['task_started', undefined],
      ['task_notification', 'completed'],
      ['task_notification', 'cancelled'],
      ['task_started', undefined],
      ['task_notification', 'cancelled'],
      ['result', '{}'],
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

  it.each([false, true])(
    'stops the commands before the result on error (startup message: %s)',
    async (startupMessage) => {
      vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      fixture.mockLlmClient.sendMessageStream.mockImplementation(() => {
        startShell('bg_1');
        startShell('bg_2');
        // This one has exited, and only its output is still being written.
        const { backgroundShellRegistry: shells } = fixture;
        shells.registerPendingExitSettler('bg_2', () =>
          shells.complete('bg_2', 0, Date.now()),
        );
        throw new Error('broken');
      });
      let ended = false;
      const run = startupMessage
        ? runWithSessionStartMessage(
            runNonInteractive,
            fixture.mockConfig,
            fixture.mockSettings,
            'Hook message',
            'Prompt',
            'startup#0',
          )
        : runNonInteractive(
            fixture.mockConfig,
            fixture.mockSettings,
            'Prompt',
            'prompt-id',
          );
      void run.catch(() => (ended = true));
      await until(() => ended, 100);
      expect(
        fixture.backgroundShellRegistry.get('bg_1')?.abortController.signal
          .aborted,
      ).toBe(true);
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_started', undefined],
        ['task_notification', 'completed'],
        ['task_notification', 'cancelled'],
        ['result', undefined],
      ]);
    },
  );

  it('leaves the tasks of a session alone', async () => {
    startShell('bg_1');
    startMonitor('mon_1');
    const exitCode = run({ sessionTurn: true });
    await until(() => exitCode() !== undefined, 100);
    expect(fixture.backgroundShellRegistry.get('bg_1')?.status).toBe('running');
    expect(fixture.backgroundShellRegistry.hasNotificationCallback).toBe(false);
    expect(monitors.get('mon_1')?.status).toBe('running');
  });

  describe('with monitors', () => {
    it('gives the model each event and the end of a monitor', async () => {
      onAnswer = () => startMonitor('mon_1');
      const exitCode = run();
      await until(() => stdout() === 'The answer.\n');
      await pass(MINUTE);
      monitors.emitEvent('mon_1', 'ready');
      await until(() => stdout() === 'The answer.\nA remark.\n', 100);
      await pass(5 * MINUTE);
      expect(exitCode()).toBeUndefined();

      monitors.complete('mon_1', 0);
      await until(() => exitCode() !== undefined, 100);
      expect(exitCode()).toBe(0);
      expect(notices()).toEqual([
        expect.stringContaining('<result>ready</result>'),
        expect.stringContaining('<status>completed</status>'),
      ]);
      expect(stdout()).toBe('The answer.\nA remark.\nAnother remark.\n');
      expect(stderr()).not.toContain('Stopped monitor');
    });

    it('batches interleaved monitor events and reports completion during the cooldown', async () => {
      onAnswer = () => {
        startMonitor('mon_a', { todoWorkChainId: 'hook' });
        startMonitor('mon_b', { todoWorkChainId: 'prompt' });
      };
      replies = Array.from({ length: 12 }, () => 'Reply.');
      const eventsByTurn = () =>
        notices().map((notice) =>
          Array.from(
            notice.matchAll(/<result>([^<]+)<\/result>/g),
            ([, result]) => result,
          ),
        );
      const exitCode = run();
      await until(() => stdout() === 'Reply.\n');

      monitors.emitEvent('mon_a', 'a1');
      await until(() => notices().length === 1, 100);
      monitors.emitEvent('mon_a', 'a2');
      monitors.emitEvent('mon_b', 'b1');
      monitors.emitEvent('mon_a', 'a3');
      monitors.emitEvent('mon_b', 'b2');
      await pass(9_000);
      const duringCooldown = eventsByTurn();
      await pass(1_100);
      const afterCooldown = eventsByTurn();

      monitors.emitEvent('mon_a', 'a4');
      monitors.complete('mon_b', 0);
      await pass(100);
      const afterCompletion = eventsByTurn().slice(afterCooldown.length);

      monitors.complete('mon_a', 0);
      await until(() => exitCode() !== undefined, 100);
      expect(exitCode()).toBe(0);
      expect({ duringCooldown, afterCooldown, afterCompletion }).toEqual({
        duringCooldown: [['a1']],
        afterCooldown: [['a1'], ['a2', 'a3']],
        afterCompletion: [['b1', 'b2', 'Exited with code 0']],
      });
      expect(eventsByTurn().at(-1)).toEqual(['a4', 'Exited with code 0']);
    });

    it('stops a silent monitor after 10 minutes with one final notice', async () => {
      vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      onAnswer = () => startMonitor('mon_1');
      const exitCode = run();
      await until(() => stdout().includes('The answer.'));
      await pass(10 * MINUTE - 1000);
      expect(monitors.get('mon_1')?.status).toBe('running');
      await pass(2000);
      await until(() => exitCode() !== undefined, 100);
      expect(exitCode()).toBe(0);
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toMatch(
        /<result>unfinished line<.*<status>cancelled<.*after waiting 10 minutes for it\./,
      );
      expect(notices()[0]!.match(/after waiting/g)).toHaveLength(1);
      expect(stderr()).toBe(
        'Stopped monitor "watch mon_1" after waiting 10 minutes for it.\n',
      );
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_notification', 'running'],
        ['task_notification', 'cancelled'],
        ['result', 'A remark.'],
      ]);
    });

    it('stops a monitor that never stops printing', async () => {
      const { mockLlmClient } = fixture;
      let printing: ReturnType<typeof setInterval> | undefined;
      // Longer than the time between two events.
      mockLlmClient.sendMessageStream.mockImplementation(async function* () {
        if (mockLlmClient.sendMessageStream.mock.calls.length === 1) {
          startMonitor('mon_1');
          printing = setInterval(
            () => monitors.emitEvent('mon_1', 'tick'),
            1000,
          );
        } else {
          await new Promise((resolve) => setTimeout(resolve, 20_000));
        }
        yield { type: LlmEventType.Content, value: 'Reply.' };
      });
      const exitCode = run();
      await until(() => exitCode() !== undefined, 5000);
      clearInterval(printing);
      expect(exitCode()).toBe(0);
      expect(stderr()).toContain('Stopped monitor "watch mon_1"');
      // Each turn for events comes after 10 seconds in which the run waited.
      expect(notices().length).toBeGreaterThan(50);
      expect(notices().length).toBeLessThanOrEqual(62);
      expect(notices().at(-1)).toContain('<status>cancelled</status>');
    });

    it('ends with a monitor that was silent for too long', async () => {
      onAnswer = () => startMonitor('mon_1', { idleTimeoutMs: 5 * MINUTE });
      const exitCode = run();
      await until(() => stdout() === 'The answer.\n');
      await pass(5 * MINUTE + 1000);
      await until(() => exitCode() !== undefined, 100);
      expect(notices()).toEqual([expect.stringContaining('Idle timeout')]);
      expect(stderr()).not.toContain('Stopped monitor');
    });

    it('gives the model an event while other work goes on', async () => {
      const { mockConfig, mockBackgroundTaskRegistry } = fixture;
      const scheduler = new CronScheduler();
      const job = scheduler.create('* * * * *', 'Later.', true);
      job.lastFiredAt = Date.now() + 60 * MINUTE;
      vi.mocked(mockConfig.isCronEnabled).mockReturnValue(true);
      vi.mocked(mockConfig.getCronScheduler).mockReturnValue(scheduler);
      onAnswer = () => startMonitor('mon_1');
      const exitCode = run();
      await until(() => stdout() === 'The answer.\n');
      await pass(20 * MINUTE);
      monitors.emitEvent('mon_1', 'while a task is scheduled');
      await until(() => stdout().includes('A remark.'), 100);

      mockBackgroundTaskRegistry.hasUnfinalizedTasks.mockReturnValue(true);
      scheduler.delete(job.id);
      await pass(20 * MINUTE);
      monitors.emitEvent('mon_1', 'while an agent works');
      await until(() => stdout().includes('Another remark.'), 100);
      expect(monitors.get('mon_1')?.status).toBe('running');
      expect(notices()).toEqual([
        expect.stringContaining('while a task is scheduled'),
        expect.stringContaining('while an agent works'),
      ]);

      replies.push('The last one.');
      monitors.complete('mon_1', 0);
      mockBackgroundTaskRegistry.hasUnfinalizedTasks.mockReturnValue(false);
      await until(() => exitCode() !== undefined, 100);
      expect(stdout()).toMatch(/The last one\.\n$/);
    });

    it('gives the model events with the results of its tools', async () => {
      const { mockLlmClient } = fixture;
      Object.assign(fixture.mockConfig.getChatRecordingService()!, {
        recordNotification: vi.fn(),
      });
      vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      useSharedLoopWithModToolHooks();
      fixture.mockCoreExecuteToolCall.mockImplementation(async () => {
        monitors.emitEvent('mon_1', 'ready');
        monitors.emitEvent('mon_stopped', 'not wanted');
        // As `task_stop` does.
        monitors.cancel('mon_stopped', { notify: false });
        monitors.complete('mon_1', 0);
        return { callId: 'call', responseParts: [{ text: 'tool result' }] };
      });
      mockLlmClient.sendMessageStream.mockImplementation(() => {
        if (mockLlmClient.sendMessageStream.mock.calls.length > 1) {
          return createStreamFromEvents([
            { type: LlmEventType.Content, value: 'The answer.' },
          ]);
        }
        startMonitor('mon_1');
        startMonitor('mon_stopped');
        return toolCall('test-tool');
      });
      const exitCode = run();
      await until(() => exitCode() !== undefined, 100);
      expect(notices()).toEqual([
        expect.stringMatching(
          /tool result.*<result>ready<.*<status>completed</,
        ),
      ]);
      expect(notices()[0]).not.toContain('mon_stopped');
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_started', undefined],
        ['task_notification', 'running'],
        ['task_notification', 'cancelled'],
        ['task_notification', 'completed'],
        ['result', 'The answer.'],
      ]);
    });

    it('does not wait for the monitor of a subagent', async () => {
      onAnswer = () => startMonitor('mon_1', { ownerAgentId: 'agent-1' });
      const startedAt = Date.now();
      const exitCode = run();
      await until(() => exitCode() !== undefined, 100);
      expect(Date.now() - startedAt).toBeLessThan(MINUTE);
      expect(notices()).toEqual([]);
      expect(monitors.get('mon_1')?.status).toBe('cancelled');
    });

    it('leaves the monitors of a SessionStart message to the prompt', async () => {
      const { mockLlmClient } = fixture;
      vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.JSON,
      );
      let statusAtPrompt: string | undefined;
      mockLlmClient.sendMessageStream.mockImplementation(() => {
        const request = mockLlmClient.sendMessageStream.mock.calls.length;
        if (request === 1) {
          startMonitor('mon_1');
          monitors.emitEvent('mon_1', 'early');
        }
        if (request === 2) statusAtPrompt = monitors.get('mon_1')?.status;
        return createStreamFromEvents([
          {
            type: LlmEventType.Content,
            value: ['Hook reply.', 'The answer.', 'A remark.', 'The end.'][
              request - 1
            ]!,
          },
        ]);
      });
      let exitCode: number | undefined;
      void runWithSessionStartMessage(
        runNonInteractive,
        fixture.mockConfig,
        fixture.mockSettings,
        'Watch the log',
        'Use the log',
        'startup#0',
      ).then((code) => (exitCode = code));
      await until(() => notices().length > 1, 1);
      monitors.complete('mon_1', 0);
      await until(() => exitCode !== undefined, 100);
      expect(exitCode).toBe(0);
      expect(statusAtPrompt).toBe('running');
      expect(notices()).toEqual([
        expect.stringContaining('Use the log'),
        expect.stringContaining('<result>early</result>'),
        expect.stringContaining('<status>completed</status>'),
      ]);
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_notification', 'running'],
        ['task_notification', 'completed'],
        ['result', 'The end.'],
      ]);
    });

    it('stops the monitors before the result on error', async () => {
      vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      fixture.mockLlmClient.sendMessageStream.mockImplementation(() => {
        startMonitor('mon_1');
        throw new Error('broken');
      });
      let ended = false;
      void runNonInteractive(
        fixture.mockConfig,
        fixture.mockSettings,
        'Prompt',
        'prompt-id',
      ).catch(() => (ended = true));
      await until(() => ended, 100);
      expect(taskFrames()).toEqual([
        ['task_started', undefined],
        ['task_notification', 'running'],
        ['task_notification', 'cancelled'],
        ['result', undefined],
      ]);
    });
  });

  function taskFrames() {
    return stdout()
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => JSON.parse(line))
      .filter(
        ({ type, subtype }) =>
          type === 'result' || String(subtype).startsWith('task_'),
      )
      .map((frame) =>
        frame.type === 'result'
          ? ['result', frame.result]
          : [frame.subtype, frame.data.status],
      );
  }
});
