/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import type { Config } from '../config/config.js';
import { OutputFormat } from '../output/types.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import {
  _resetQueueForTest,
  getCommandQueueSnapshot,
} from '../services/messageQueueManager.js';
import { bridgeExecutionLifecycleToRegistry } from '../tasks/execution-bridge.js';
import { stopTask } from '../tasks/task-control.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import {
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_REMOTE_WORKER,
} from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';
import { getTaskOutputDir, setTaskOutputDir } from '../utils/task/diskOutput.js';
import {
  formatMonitorDuration,
  formatMonitorTimeoutEvent,
  MONITOR_DEFAULT_TIMEOUT_MS,
  MONITOR_MAX_TIMEOUT_MS,
  MONITOR_PRINT_MAX_TIMEOUT_MS,
  resolveMonitorTimeoutMs,
  type MonitorToolParams,
  MonitorTool,
} from './monitor.js';

describe('MonitorTool', () => {
  let config: Config;
  let executeSpy: MockInstance<typeof ShellExecutionService.execute>;
  let stopSpy: MockInstance<
    typeof ExecutionLifecycleService.stopBackgroundExecution
  >;
  let executionOptions: Record<string, unknown>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.unstubAllEnvs();
    _resetQueueForTest();
    ExecutionLifecycleService.resetForTest();
    config = {
      getShellExecutionConfig: vi.fn(() => ({})),
      getSessionId: vi.fn(() => 'session-1'),
      getTargetDir: vi.fn(() => '/tmp'),
      isInteractive: vi.fn(() => true),
      getOutputFormat: vi.fn(() => OutputFormat.TEXT),
      sanitizationConfig: {},
      taskRegistry: new TaskRegistry(),
    } as unknown as Config;

    executeSpy = vi
      .spyOn(ShellExecutionService, 'execute')
      .mockImplementation(async (_command, _cwd, _output, _signal, options) => {
        executionOptions = options as unknown as Record<string, unknown>;
        return {
          pid: 4242,
          result: new Promise(() => {}),
        };
      });
    stopSpy = vi
      .spyOn(ExecutionLifecycleService, 'stopBackgroundExecution')
      .mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    _resetQueueForTest();
    ExecutionLifecycleService.resetForTest();
  });

  it('starts a notification-backed monitor with finite default timeout and omits removed persistent parameter from model schema', async () => {
    const tool = new MonitorTool(config);
    expect(
      (
        tool.schema.parametersJsonSchema as {
          properties: Record<string, unknown>;
        }
      ).properties,
    ).not.toHaveProperty('persistent');

    const invocation = tool.build({
      command: 'printf "ready\\n"',
      description: 'service readiness',
    });

    const customContext = Object.freeze({ tenant: 'alpha' });
    const result = await invocation.executeWithContext!({
      signal: new AbortController().signal,
      config,
      sessionId: 'session-1',
      callId: 'tool-1',
      agentId: 'agent-1',
      customContext,
    });

    expect(result.toolUseResult).toEqual({
      taskId: expect.stringMatching(/^b[a-z0-9]{8}$/),
      timeoutMs: MONITOR_DEFAULT_TIMEOUT_MS,
      persistent: false,
    });
    expect(result.llmContent).toContain(
      'expires in 5m unless the source ends first; you get one notice at expiry — re-arm if you still need the watch',
    );
    expect(executeSpy).toHaveBeenCalledWith(
      'printf "ready\\n"',
      expect.any(String),
      expect.any(Function),
      expect.any(AbortSignal),
      expect.objectContaining({
        taskKind: 'monitor',
        taskDescription: 'service readiness',
        ownerAgentId: 'agent-1',
        toolUseId: 'tool-1',
        customContext,
        startInBackground: { reason: 'model', disableStallWatchdog: true },
        persistOutputToFile: true,
        stdoutToFile: false,
        onStderr: expect.any(Function),
      }),
    );
    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;
    onStdout('ready\n');
    await vi.advanceTimersByTimeAsync(200);
    const startResult = result.toolUseResult as {
      taskId: string;
      timeoutMs: number;
      persistent: boolean;
    };
    const queued = getCommandQueueSnapshot()[0];
    expect(queued?.prompt).toContain(
      `<task-id>${startResult.taskId}</task-id>`,
    );
    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        commandMode: 'task-notification',
        origin: { kind: 'task-notification', taskType: 'monitor' },
        priority: 'next',
        sessionId: 'session-1',
        targetAgentId: 'agent-1',
        customContext,
        prompt: expect.stringMatching(
          /<summary>Monitor event: "service readiness"<\/summary>\n<event>ready<\/event>/,
        ),
      }),
    ]);
  });

  it('keeps delivering events after the lifecycle handle resolves as backgrounded', async () => {
    const backgroundedResult = {
      rawOutput: Buffer.from(''),
      output: '',
      exitCode: null,
      signal: null,
      error: null,
      aborted: false,
      pid: 4242,
      executionMethod: 'child_process' as const,
      backgrounded: true,
      backgroundReason: 'model' as const,
    };
    executeSpy.mockImplementationOnce(
      async (_command, _cwd, _output, _signal, options) => {
        executionOptions = options as unknown as Record<string, unknown>;
        return {
          pid: 4242,
          result: Promise.resolve(backgroundedResult),
        };
      },
    );
    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'tail -F /tmp/app.log',
      description: 'log watch',
    });

    await invocation.execute(new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();

    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;
    onStdout('late event\n');
    await vi.advanceTimersByTimeAsync(200);

    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        commandMode: 'task-notification',
        prompt: expect.stringContaining('<event>late event</event>'),
      }),
    ]);
  });

  it('enforces absolute wall-clock deadline even when periodic heartbeats arrive', async () => {
    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'watch-heartbeat',
      description: 'heartbeat watch',
      timeout_ms: 3_600_000,
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.toolUseResult).toEqual(
      expect.objectContaining({
        timeoutMs: MONITOR_MAX_TIMEOUT_MS,
        persistent: false,
      }),
    );

    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;
    for (let i = 1; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(300_000);
      onStdout(`heartbeat-${i}\n`);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(stopSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300_000);

    expect(stopSpy).toHaveBeenCalledWith(4242, 'monitor_timeout');
    expect(getCommandQueueSnapshot().at(-1)?.prompt).toContain(
      '[Monitor expired after 30m, 5 events delivered. Re-arm it only if you still need the watch.]',
    );
  });

  it('flushes complete lines buffered in the 200ms batch window on expiry while dropping incomplete tail', async () => {
    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'watch-late-line',
      description: 'late line watch',
      timeout_ms: 5_000,
    });
    await invocation.execute(new AbortController().signal);

    await vi.advanceTimersByTimeAsync(4_900);
    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;
    onStdout('just-in-time-event\nunterminated-tail');

    await vi.advanceTimersByTimeAsync(100);

    const prompts = getCommandQueueSnapshot().map((item) => item.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('<event>just-in-time-event</event>');
    expect(prompts[0]).not.toContain('unterminated-tail');
    expect(prompts[1]).toContain(
      '[Monitor expired after 5s, 1 event delivered. Re-arm it only if you still need the watch.]',
    );
    expect(stopSpy).toHaveBeenCalledWith(4242, 'monitor_timeout');
  });

  it('does not emit duplicate expiry notification or second kill when overload stop is already in flight', async () => {
    stopSpy.mockRestore();
    ExecutionLifecycleService.attachExecution(4242, {
      sessionId: 'session-1',
      taskId: 'bmon4242',
      taskKind: 'monitor',
      executionMethod: 'child_process',
      kill: () => new Promise(() => {}),
    });
    ExecutionLifecycleService.background(4242);
    stopSpy = vi.spyOn(ExecutionLifecycleService, 'stopBackgroundExecution');

    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'noisy-watch',
      description: 'overload race',
      timeout_ms: 60_000,
    });
    await invocation.execute(new AbortController().signal);

    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;
    for (let tick = 0; tick < 160; tick++) {
      onStdout(`burst-${tick}\n`);
      await vi.advanceTimersByTimeAsync(250);
    }

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).toHaveBeenCalledWith(4242, 'monitor_overload');

    await vi.advanceTimersByTimeAsync(30_000);

    expect(stopSpy).toHaveBeenCalledTimes(1);
    const prompts = getCommandQueueSnapshot().map((item) =>
      String(item.prompt),
    );
    expect(
      prompts.some((prompt) => prompt.includes('[Monitor expired after')),
    ).toBe(false);
    expect(
      prompts.some((prompt) =>
        prompt.includes('[Monitor stopped — too much output'),
      ),
    ).toBe(true);
  });

  it('does not emit expiry notification while a user manual stop or TaskStop kill is in flight', async () => {
    stopSpy.mockRestore();
    ExecutionLifecycleService.attachExecution(4242, {
      sessionId: 'session-1',
      taskId: 'bmon4242',
      taskKind: 'monitor',
      executionMethod: 'child_process',
      kill: () => new Promise(() => {}),
    });
    ExecutionLifecycleService.background(4242);

    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'sleep 60',
      description: 'manual stop race',
      timeout_ms: 5_000,
    });
    await invocation.execute(new AbortController().signal);

    void ExecutionLifecycleService.stopShellForUser(4242);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  it('logs a warning when async cleanup for an expired monitor fails', async () => {
    const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    stopSpy.mockRestore();
    ExecutionLifecycleService.attachExecution(4242, {
      sessionId: 'session-1',
      taskId: 'bmon4242',
      taskKind: 'monitor',
      executionMethod: 'child_process',
      kill: async () => {
        throw new Error('EPERM');
      },
    });
    ExecutionLifecycleService.background(4242);

    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'watch-command',
      description: 'failed kill test',
      timeout_ms: 1_000,
    });
    await invocation.execute(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.resolve();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('async stop cleanup failed'),
    );
  });

  it('keeps the finite-monitor deadline armed after backgrounding resolves the handle and includes stderr path when silent', async () => {
    vi.spyOn(
      ShellExecutionService,
      'getMonitorStderrPath',
    ).mockReturnValueOnce('/tmp/tasks/b4242.output');
    executeSpy.mockImplementationOnce(
      async (_command, _cwd, _output, _signal, options) => {
        executionOptions = options as unknown as Record<string, unknown>;
        return {
          pid: 4242,
          result: Promise.resolve({
            rawOutput: Buffer.from(''),
            output: '',
            exitCode: null,
            signal: null,
            error: null,
            aborted: false,
            pid: 4242,
            executionMethod: 'child_process' as const,
            backgrounded: true,
          }),
        };
      },
    );
    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'watch-command',
      description: 'watch test',
      timeout_ms: 1_000,
    });
    await invocation.execute(new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(stopSpy).toHaveBeenCalledWith(4242, 'monitor_timeout');
    const prompt = String(getCommandQueueSnapshot().at(-1)?.prompt);
    expect(prompt).toContain('expired after 1s with no events delivered');
    expect(prompt).toContain(
      "Its command wrote to stderr, which isn't delivered as events and may mean it failed: see /tmp/tasks/b4242.output.",
    );
  });

  it('closes the pipeline and returns final line via finishMonitor on natural exit, dropping incomplete stdout when stopped', async () => {
    executeSpy.mockImplementationOnce(
      async (_command, _cwd, _output, _signal, options) => {
        executionOptions = options as unknown as Record<string, unknown>;
        return {
          pid: 4242,
          result: Promise.resolve({
            rawOutput: Buffer.from(''),
            output: '',
            exitCode: null,
            signal: null,
            error: null,
            aborted: false,
            pid: 4242,
            executionMethod: 'child_process' as const,
            backgrounded: true,
          }),
        };
      },
    );
    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'tail -F /tmp/app.log',
      description: 'log watch',
    });
    await invocation.execute(new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();

    const finish = executionOptions['finishMonitor'] as (
      attachToStatus: boolean,
    ) => string | undefined;
    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;

    onStdout('final line');
    expect(finish(true)).toBe('final line');
    expect(getCommandQueueSnapshot()).toEqual([]);

    _resetQueueForTest();
    onStdout('after exit\n');
    await vi.advanceTimersByTimeAsync(200);
    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  it('drops buffered incomplete stdout via real lifecycle state when stopped', async () => {
    stopSpy.mockRestore();
    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'tail -F /tmp/app.log',
      description: 'log watch',
    });
    await invocation.execute(new AbortController().signal);

    const finishMonitor = executionOptions['finishMonitor'] as (
      attachToStatus: boolean,
    ) => string | undefined;
    ExecutionLifecycleService.attachExecution(4242, {
      sessionId: 'session-1',
      taskId: 'bmon4242',
      taskKind: 'monitor',
      executionMethod: 'child_process',
      finishMonitor,
      kill: async () => {
        ExecutionLifecycleService.completeWithResult(4242, {
          pid: 4242,
          exitCode: 143,
          signal: 15,
          aborted: true,
          error: null,
          output: '',
          rawOutput: Buffer.alloc(0),
          executionMethod: 'child_process',
        });
      },
    });
    ExecutionLifecycleService.background(4242);

    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;
    onStdout('unterminated trailing chunk');

    await ExecutionLifecycleService.stopShellForUser(4242);
    expect(
      ExecutionLifecycleService.shouldSuppressMonitorFlush(4242),
    ).toBe(true);
    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  it('clears the deadline when execution completed before cleanup was attached', async () => {
    executeSpy.mockResolvedValueOnce({
      pid: 4242,
      result: Promise.resolve({
        rawOutput: Buffer.from('done\n'),
        output: 'done\n',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 4242,
        executionMethod: 'child_process',
      }),
    });
    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'printf "done\\n"',
      description: 'short monitor',
      timeout_ms: 1_000,
    });

    await invocation.execute(new AbortController().signal);
    await Promise.resolve();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopSpy).not.toHaveBeenCalled();
    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  it('disposes buffered events when shell execution throws during startup', async () => {
    executeSpy.mockImplementationOnce(
      async (_command, _cwd, _output, _signal, options) => {
        options.onStdout?.('stale event\n');
        throw new Error('shell startup failed');
      },
    );
    const tool = new MonitorTool(config);
    const invocation = tool.build({
      command: 'watch-command',
      description: 'failed monitor',
    });

    await expect(
      invocation.execute(new AbortController().signal),
    ).rejects.toThrow('shell startup failed');

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  it('caps timeout across interactive, print/headless, SDK/Desktop, and remote modes', () => {
    const interactiveCfg = {
      isInteractive: () => true,
      getOutputFormat: () => OutputFormat.TEXT,
    };
    const printCfg = {
      isInteractive: () => false,
      getOutputFormat: () => OutputFormat.TEXT,
    };
    const desktopStreamCfg = {
      isInteractive: () => false,
      getOutputFormat: () => OutputFormat.STREAM_JSON,
    };

    expect(resolveMonitorTimeoutMs(undefined, interactiveCfg)).toBe(
      MONITOR_DEFAULT_TIMEOUT_MS,
    );
    expect(resolveMonitorTimeoutMs(3_600_000, interactiveCfg)).toBe(
      MONITOR_MAX_TIMEOUT_MS,
    );
    expect(resolveMonitorTimeoutMs(1_800_000, printCfg)).toBe(
      MONITOR_PRINT_MAX_TIMEOUT_MS,
    );
    expect(resolveMonitorTimeoutMs(3_600_000, desktopStreamCfg)).toBe(
      MONITOR_MAX_TIMEOUT_MS,
    );

    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, '1');
    expect(resolveMonitorTimeoutMs(3_600_000, printCfg)).toBe(
      MONITOR_MAX_TIMEOUT_MS,
    );
    vi.unstubAllEnvs();

    vi.stubEnv(ENV_REMOTE_WORKER, '1');
    expect(resolveMonitorTimeoutMs(3_600_000, printCfg)).toBe(
      MONITOR_MAX_TIMEOUT_MS,
    );
  });

  it('formats durations and expiry notices cleanly', () => {
    expect(formatMonitorDuration(500)).toBe('500ms');
    expect(formatMonitorDuration(45_000)).toBe('45s');
    expect(formatMonitorDuration(300_000)).toBe('5m');
    expect(formatMonitorDuration(90_000)).toBe('1m 30s');
    expect(formatMonitorDuration(1_800_000)).toBe('30m');

    expect(
      formatMonitorTimeoutEvent({
        timeoutMs: 300_000,
        deliveredEvents: 1,
        sawStderr: true,
        outputPath: '/tmp/out.log',
      }),
    ).toBe(
      '[Monitor expired after 5m, 1 event delivered. Re-arm it only if you still need the watch.]',
    );
  });

  it('declares a required deadline in model schema while supplying default at execution and ignoring legacy persistent', async () => {
    const tool = new MonitorTool(config);
    const schema = tool.getSchema().parametersJsonSchema;
    expect(schema).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      required: ['description', 'timeout_ms'],
      additionalProperties: false,
    });
    expect(schema).not.toHaveProperty(
      'properties.ws.properties.protocols.uniqueItems',
    );
    const result = await tool
      .build({
        description: 'watch',
        command: 'watch',
        persistent: true,
        timeout_ms: 1_000,
      } as MonitorToolParams)
      .execute(new AbortController().signal);
    expect(result.data).toMatchObject({ persistent: false, timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopSpy).toHaveBeenCalledWith(4242, 'monitor_timeout');
  });

  it.each([
    { description: 123, command: 'watch' },
    { description: 'watch', command: 0 },
    {
      description: 'watch',
      ws: { url: 'wss://example.com', protocols: [123] },
    },
    {
      description: 'watch',
      ws: { url: 'wss://example.com', protocols: '["a"]' },
    },
  ])('rejects invalid field types before execution', (input) => {
    expect(() =>
      new MonitorTool(config).build(input as unknown as MonitorToolParams),
    ).toThrow();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it.each(['1200.0', '1.2e3', ' 1200 ', '01200', null, true])(
    'rejects a noncanonical or nonnumeric deadline %j',
    (timeout_ms) => {
      expect(() =>
        new MonitorTool(config).build({
          command: 'watch',
          description: 'watch',
          timeout_ms,
        } as unknown as MonitorToolParams),
      ).toThrow();
    },
  );

  it('parses a top-level socket object and a canonical numeric deadline', () => {
    const source = { url: 'wss://example.com', protocols: ['A', 'a'] };
    const input = {
      description: 'events',
      ws: JSON.stringify(source),
      timeout_ms: '1200.5',
    };
    const invocation = new MonitorTool(config).build(
      input as unknown as MonitorToolParams,
    );
    expect(invocation.params).toMatchObject({
      ws: source,
      timeout_ms: 1200.5,
    });
  });

  it('requires exactly one event source and validates socket parameters, timeout bounds, and control characters', () => {
    const tool = new MonitorTool(config);
    const validate = (params: Partial<MonitorToolParams>) =>
      tool.validateToolParams({ description: 'build events', ...params });
    expect(validate({})).toBeTruthy();
    expect(
      validate({ command: 'watch', ws: { url: 'ws://localhost' } }),
    ).toBeTruthy();
    expect(validate({ ws: { url: 'https://example.com' } })).toBeTruthy();
    expect(
      validate({ ws: { url: 'wss://name:pass@example.com' } }),
    ).toBeTruthy();
    expect(validate({ ws: { url: 'wss://example.com/#frag' } })).toBeTruthy();
    expect(
      validate({ ws: { url: 'wss://example.com', protocols: ['x', 'x'] } }),
    ).toBeTruthy();
    expect(
      validate({
        ws: { url: 'wss://example.com', protocols: ['build.events'] },
      }),
    ).toBeNull();
    expect(
      validate({
        command: 'watch-command',
        timeout_ms: 999,
      }),
    ).toContain('1000');
    expect(
      validate({
        command: 'watch-command',
        timeout_ms: 3_600_001,
      }),
    ).toContain('3600000');
    expect(
      validate({
        command: 'printf "bad\rcommand"',
      }),
    ).toBe(
      'command contains control characters that would be hidden in the approval dialog',
    );
  });
});

describe.skipIf(process.platform === 'win32')(
  'MonitorTool real shell lifecycle',
  () => {
    let registry: TaskRegistry;
    let cleanupBridge: () => void;
    let config: Config;
    let tempTaskDir: string;
    let previousTaskDir: string;

    beforeEach(() => {
      vi.useRealTimers();
      _resetQueueForTest();
      ExecutionLifecycleService.resetForTest();
      previousTaskDir = getTaskOutputDir();
      tempTaskDir = mkdtempSync(path.join(tmpdir(), 'monitor-real-shell-'));
      setTaskOutputDir(tempTaskDir);
      registry = new TaskRegistry();
      cleanupBridge = bridgeExecutionLifecycleToRegistry(registry, {
        sessionId: 'real-shell-session',
      });
      config = {
        getShellExecutionConfig: vi.fn(() => ({})),
        getSessionId: vi.fn(() => 'real-shell-session'),
        getTargetDir: vi.fn(() => tempTaskDir),
        getSessionEnvScript: vi.fn(async () => null),
        getPluginBinPaths: vi.fn(() => []),
        isInteractive: vi.fn(() => true),
        getOutputFormat: vi.fn(() => OutputFormat.TEXT),
        sanitizationConfig: {
          enableEnvironmentVariableRedaction: false,
          allowedEnvironmentVariables: [],
          blockedEnvironmentVariables: [],
        },
        taskRegistry: registry,
      } as unknown as Config;
    });

    afterEach(async () => {
      await ExecutionLifecycleService.terminateAll('test_cleanup');
      cleanupBridge();
      setTaskOutputDir(previousTaskDir);
      rmSync(tempTaskDir, { recursive: true, force: true });
      _resetQueueForTest();
      ExecutionLifecycleService.resetForTest();
    });

    it('expires a real shell process with stderr hint and emits exactly one notification', async () => {
      const tool = new MonitorTool(config);
      const invocation = tool.build({
        command: 'echo REAL_MONITOR_ERR >&2; sleep 10',
        description: 'real stderr monitor',
        timeout_ms: 1_000,
      });
      const result = await invocation.execute(new AbortController().signal);
      const { taskId } = result.toolUseResult as { taskId: string };

      await vi.waitFor(
        () => {
          expect(registry.getByPublicId(taskId)?.status).toBe('killed');
        },
        { timeout: 5_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 150));

      const notifications = getCommandQueueSnapshot().filter(
        (item) => item.sessionId === 'real-shell-session',
      );
      expect(notifications).toHaveLength(1);
      const prompt = String(notifications[0]?.prompt);
      expect(prompt).toContain('with no events delivered');
      expect(prompt).toContain('wrote to stderr');
      const pathMatch = prompt.match(/see ([^\s]+\.output)\./);
      const outputPath = pathMatch?.[1];
      expect(outputPath).toBeTruthy();
      expect(existsSync(outputPath!)).toBe(true);
      expect(readFileSync(outputPath!, 'utf8')).toContain(
        '[stderr] REAL_MONITOR_ERR',
      );
    });

    it('stops a real shell monitor via SDK stopTask with killed status and zero model notifications', async () => {
      const tool = new MonitorTool(config);
      const invocation = tool.build({
        command: 'sleep 10',
        description: 'real manual stop monitor',
        timeout_ms: 30_000,
      });
      const result = await invocation.execute(new AbortController().signal);
      const { taskId } = result.toolUseResult as { taskId: string };

      await stopTask({
        registry,
        sessionId: 'real-shell-session',
        taskId,
        source: 'sdk',
      });
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(registry.getByPublicId(taskId)?.status).toBe('killed');
      const notifications = getCommandQueueSnapshot().filter(
        (item) => item.sessionId === 'real-shell-session',
      );
      expect(notifications).toHaveLength(0);
    });
  },
);
