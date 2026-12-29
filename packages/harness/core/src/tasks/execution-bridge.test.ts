/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';

const mocks = vi.hoisted(() => ({
  recordEvent: vi.fn(),
}));

import {
  disposeSessionEventQueue,
  drainSubagentSdkEvents,
} from '../agents/subagent-sdk-events.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import {
  _resetQueueForTest,
  getCommandQueueSnapshot,
} from '../services/messageQueueManager.js';
import { bridgeExecutionLifecycleToRegistry } from './execution-bridge.js';
import { waitForExecutionWithSubagentEvents } from '../tool-executor/streaming/tool-execution-wait.js';
import { stopTask } from './task-control.js';
import { TaskRegistry } from './task-registry.js';
import { ShellTerminationError } from '../utils/ShellCommand.js';

describe('bridgeExecutionLifecycleToRegistry', () => {
  beforeAll(async () => {
    const { initializeShellParsers } = await import('../utils/shell-utils.js');
    await initializeShellParsers();
  });

  beforeEach(() => {
    ExecutionLifecycleService.resetForTest();
    _resetQueueForTest();
    disposeSessionEventQueue('session-1');
    mocks.recordEvent.mockReset();
  });

  it('only projects executions from the configured session', () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-a',
    });

    const ownExecution = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'own command',
      'notify',
      { taskId: 'own', sessionId: 'session-a', taskKind: 'bash' },
    );
    const otherExecution = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'other command',
      'notify',
      { taskId: 'other', sessionId: 'session-b', taskKind: 'bash' },
    );
    if (ownExecution.pid === undefined || otherExecution.pid === undefined) {
      throw new Error('Expected execution IDs.');
    }

    ExecutionLifecycleService.background(ownExecution.pid, 'model');
    ExecutionLifecycleService.background(otherExecution.pid, 'model');

    expect(registry.getByPublicId('own')).toBeDefined();
    expect(registry.getByPublicId('other')).toBeUndefined();

    cleanup();
  });

  it('replaces snapshot output and appends delta output for background shell tasks', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry);

    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'echo test',
      'notify',
    );
    if (handle.pid === undefined) {
      throw new Error('Expected execution ID.');
    }

    ExecutionLifecycleService.appendOutput(handle.pid, 'before ');
    ExecutionLifecycleService.background(handle.pid, 'user');
    await handle.result;

    const taskId = `b-${handle.pid}`;
    let task = registry.get(taskId);
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toBe('before ');

    ExecutionLifecycleService.appendOutput(handle.pid, 'after');
    task = registry.get(taskId);
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toBe('before after');

    ExecutionLifecycleService.emitEvent(handle.pid, {
      type: 'data',
      chunk: 'snapshot',
      isSnapshot: true,
    });
    task = registry.get(taskId);
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toBe('snapshot');

    cleanup();
  });

  it('keeps the original Bash output when a later task with its PID is dismissed', () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry);
    const pid = 98123;
    const start = (taskId: string) => {
      ExecutionLifecycleService.attachExecution(pid, {
        executionMethod: 'child_process', taskKind: 'bash', taskId, initialOutput: taskId,
      });
      ExecutionLifecycleService.background(pid, 'model');
    };
    try {
      start('original');
      ExecutionLifecycleService.completeExecution(pid, { exitCode: 0 });
      start('later');
      registry.remove('b-later');
      ExecutionLifecycleService.completeExecution(pid, { exitCode: 1 });
      expect(registry.get('b-original')).toMatchObject({ output: 'original', status: 'completed' });
    } finally {
      cleanup();
    }
  });

  it('registers the public Bash ID and emits task_started', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry);
    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'compile project',
      'notify',
      {
        taskId: 'b12345678',
        sessionId: 'session-1',
        ownerAgentId: 'agent-1',
        taskKind: 'bash',
        toolUseId: 'tool-1',
        outputPath: '/tmp/b12345678.output',
      },
    );
    if (handle.pid === undefined) throw new Error('Expected execution ID.');

    ExecutionLifecycleService.background(handle.pid, 'model');
    await handle.result;

    expect(registry.get('b-b12345678')).toMatchObject({
      publicId: 'b12345678',
      sessionId: 'session-1',
      ownerAgentId: 'agent-1',
      kind: 'bash',
      toolUseId: 'tool-1',
      outputPath: '/tmp/b12345678.output',
    });
    expect(drainSubagentSdkEvents('session-1', () => true)).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'task_started',
        task_id: 'b12345678',
        tool_use_id: 'tool-1',
        description: 'compile project',
        task_type: 'local_bash',
      }),
      expect.objectContaining({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          expect.objectContaining({
            task_id: 'b12345678',
            task_type: 'local_bash',
          }),
        ],
      }),
    ]);

    cleanup();
  });

  it.each([false, true])(
    'registers long foreground Bash once and settles it (move to background: %s)',
    (move) => {
      const registry = new TaskRegistry();
      const cleanup = bridgeExecutionLifecycleToRegistry(registry);
      const sessionId = 'session-1';
      const pid = 3100;
      try {
        ExecutionLifecycleService.attachExecution(pid, {
          sessionId,
          taskId: 'worker',
          toolUseId: 'launch',
          taskKind: 'bash',
          label: 'Run worker',
          executionMethod: 'child_process',
        });
        expect(ExecutionLifecycleService.backgroundTasks({ sessionId })).toBe(
          false,
        );
        ExecutionLifecycleService.registerForegroundBash(pid);
        expect(registry.getByPublicId('worker')).toMatchObject({
          isBackgrounded: false,
        });
        if (move) {
          expect(ExecutionLifecycleService.backgroundTasks({ sessionId })).toBe(
            true,
          );
          expect(registry.getByPublicId('worker')).toMatchObject({
            isBackgrounded: true,
          });
        }
        ExecutionLifecycleService.completeExecution(pid, { exitCode: 0 });
        const events = drainSubagentSdkEvents(sessionId, () => true).filter(
          (e) => e.type === 'system',
        );
        expect(events.filter((e) => e.subtype === 'task_started')).toHaveLength(
          1,
        );
        expect(
          events.filter((e) => e.subtype === 'task_notification'),
        ).toHaveLength(1);
        if (!move) {
          expect(registry.getByPublicId('worker')).toBeUndefined();
          expect(getCommandQueueSnapshot()).toHaveLength(0);
          expect(events).toContainEqual(
            expect.objectContaining({
              subtype: 'task_notification',
              status: 'completed',
              summary: 'Run worker',
              output_file: '',
            }),
          );
        }
      } finally {
        cleanup();
      }
    },
  );

  it.each([undefined, 'worker'])(
    'keeps an explicitly stopped Bash task killed and notifies child owner (%s) after SIGTERM',
    async (ownerAgentId) => {
      const registry = new TaskRegistry();
      const cleanup = bridgeExecutionLifecycleToRegistry(registry);
      const pid = 3101;
      try {
        ExecutionLifecycleService.attachExecution(pid, {
          sessionId: 'explicit-stop',
          taskId: 'shell',
          taskKind: 'bash',
          ownerAgentId,
          toolUseId: 'launch',
          label: 'Worker',
          outputPath: '/tmp/worker.output',
          executionMethod: 'child_process',
          kill: async () => {
            ExecutionLifecycleService.completeWithResult(pid, {
              pid,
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
        ExecutionLifecycleService.background(pid);
        await stopTask({
          registry,
          sessionId: 'explicit-stop',
          taskId: 'shell',
          source: 'sdk',
        });
        expect(registry.getByPublicId('shell')?.status).toBe('killed');
        const notices = getCommandQueueSnapshot().filter(
          (c) => c.sessionId === 'explicit-stop',
        );
        if (ownerAgentId) {
          expect(notices).toHaveLength(1);
          expect(notices[0].targetAgentId).toBe(ownerAgentId);
          const message = String(notices[0].prompt);
          expect(message).toContain('<tool-use-id>launch</tool-use-id>');
          expect(message).toContain('<status>stopped</status>');
          expect(message).toContain('was stopped by main session');
          expect(message).not.toContain('<output-file>');
        } else {
          expect(notices).toHaveLength(0);
        }
      } finally {
        drainSubagentSdkEvents('explicit-stop', () => true);
        cleanup();
      }
    },
  );

  it.each([
    ['grep missing README', 1, 'completed', 'No matches found'],
    ['env grep missing README', 1, 'failed', 'exit code 1'],
    ['LC_ALL=C grep missing README', 1, 'failed', 'exit code 1'],
    ['/usr/bin/grep missing README', 1, 'failed', 'exit code 1'],
    ['git -C repo -c color.ui=false diff --exit-code', 1, 'completed', 'Files differ'],
    ['git diff --exit-code', 1, 'completed', 'Files differ'],
    ['test -d missing', 1, 'completed', 'Condition is false'],
    ['false && grep missing README', 1, 'failed', 'exit code 1'],
    ['false && true; grep missing README', 1, 'completed', 'No matches found'],
    ['pytest', 1, 'failed', 'exit code 1'],
    ['grep missing README', 2, 'failed', 'exit code 2'],
  ] as const)(
    'projects %s exiting %i into the registry and model notification',
    (command, exitCode, status, explanation) => {
      const registry = new TaskRegistry();
      const cleanup = bridgeExecutionLifecycleToRegistry(registry);
      try {
        ExecutionLifecycleService.attachExecution(1234, {
          executionMethod: 'child_process',
          taskKind: 'bash',
          command,
          label: 'Check files',
          taskId: 'b12345678',
          sessionId: 'session-1',
        });
        ExecutionLifecycleService.background(1234, 'model');
        ExecutionLifecycleService.completeExecution(1234, { exitCode });
        expect(registry.getByPublicId('b12345678')).toMatchObject({
          status,
          exitCode,
        });
        const [notification] = getCommandQueueSnapshot();
        expect(notification?.prompt).toContain(`<status>${status}</status>`);
        expect(notification?.prompt).toContain(explanation);
      } finally {
        cleanup();
      }
    },
  );

  it('suppresses terminal task-notification when SDK/Desktop explicitly stops a monitor task', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'explicit-monitor-stop',
    });
    const pid = 900_124;
    try {
      ExecutionLifecycleService.attachExecution(pid, {
        sessionId: 'explicit-monitor-stop',
        taskId: 'bmon99999',
        taskKind: 'monitor',
        executionMethod: 'child_process',
        kill: async () => {
          ExecutionLifecycleService.completeWithResult(pid, {
            pid,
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
      ExecutionLifecycleService.background(pid);
      await stopTask({
        registry,
        sessionId: 'explicit-monitor-stop',
        taskId: 'bmon99999',
        source: 'sdk',
      });
      expect(registry.getByPublicId('bmon99999')?.status).toBe('killed');
      expect(
        getCommandQueueSnapshot().filter(
          (c) => c.sessionId === 'explicit-monitor-stop',
        ),
      ).toHaveLength(0);
    } finally {
      drainSubagentSdkEvents('explicit-monitor-stop', () => true);
      cleanup();
    }
  });

  it('projects a stopped background Bash task as killed', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-1',
    });
    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'sleep 60',
      'notify',
      {
        taskId: 'b12345678',
        sessionId: 'session-1',
        taskKind: 'bash',
        toolUseId: 'tool-1',
        outputPath: '/tmp/b12345678.output',
      },
    );
    if (handle.pid === undefined) throw new Error('Expected execution ID.');

    ExecutionLifecycleService.background(handle.pid, 'model');
    await handle.result;
    drainSubagentSdkEvents('session-1', () => true);
    _resetQueueForTest();

    // TaskStop accepts the internal registry ID as well as the public launch ID.
    const stop = stopTask({
      registry,
      sessionId: 'session-1',
      taskId: 'b-b12345678',
      toolUseId: 'stop-call',
    });
    const stream = waitForExecutionWithSubagentEvents(
      'session-1',
      [
        {
          type: 'tool_use',
          id: 'stop-call',
          name: 'TaskStop',
          input: { task_id: 'b-b12345678' },
        },
      ],
      stop,
      new AbortController().signal,
      false,
    );
    expect(await stream.next()).toMatchObject({
      done: false,
      value: {
        subtype: 'task_updated',
        task_id: 'b12345678',
        patch: { status: 'killed' },
      },
    });
    expect(await stream.next()).toMatchObject({
      done: false,
      value: {
        subtype: 'task_notification',
        task_id: 'b12345678',
        status: 'stopped',
        tool_use_id: 'tool-1',
        summary: 'sleep 60',
      },
    });
    expect(await stream.next()).toMatchObject({
      done: true,
      value: { taskId: 'b12345678' },
    });
    expect(registry.get('b-b12345678')).toMatchObject({
      status: 'killed',
      exitCode: 130,
      notified: true,
    });
    expect(drainSubagentSdkEvents('session-1', () => true)).toEqual([
      expect.objectContaining({
        subtype: 'background_tasks_changed',
        tasks: [],
      }),
    ]);
    expect(getCommandQueueSnapshot()).not.toContainEqual(
      expect.objectContaining({
        commandMode: 'task-notification',
        prompt: expect.stringContaining('<status>killed</status>'),
      }),
    );

    cleanup();
  });

  it('reports a background deadline as a stop even when the command exits zero', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-1',
    });
    const pid = 12345;
    const outputPath = '/tmp/btimeout.output';
    try {
      const handle = ExecutionLifecycleService.attachExecution(pid, {
        executionMethod: 'child_process',
        taskId: 'btimeout',
        sessionId: 'session-1',
        taskKind: 'bash',
        toolUseId: 'tool-timeout',
        label: 'Wait for tests',
        outputPath,
      });
      ExecutionLifecycleService.background(pid, 'timeout');
      await handle.result;
      drainSubagentSdkEvents('session-1', () => true);

      ExecutionLifecycleService.completeWithResult(pid, {
        output: 'Partial test output',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        timedOut: true,
        timeoutMs: 600000,
        pid,
        executionMethod: 'child_process',
      });

      expect(registry.getByPublicId('btimeout')).toMatchObject({
        status: 'killed',
        output: 'Partial test output',
        outputPath,
      });
      expect(drainSubagentSdkEvents('session-1', () => true)).toContainEqual(
        expect.objectContaining({
          subtype: 'task_updated',
          patch: expect.objectContaining({ status: 'killed' }),
        }),
      );
      const notifications = getCommandQueueSnapshot();
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        commandMode: 'task-notification',
        priority: 'next',
        sessionId: 'session-1',
      });
      expect(notifications[0]?.prompt).toContain('<status>killed</status>');
      expect(notifications[0]?.prompt).toContain(
        'Background command "Wait for tests" was stopped after reaching its background time limit',
      );
      expect(notifications[0]?.prompt).toContain(
        '<note>If the work in progress still needs it, start it again with `run_in_background` and a longer `timeout`. If it already had the longest `timeout` allowed, do not restart it. Either way, report that it was stopped.</note>',
      );
      expect(notifications[0]?.prompt).toContain(
        `<output-file>${outputPath}</output-file>`,
      );
    } finally {
      cleanup();
    }
  });

  it('propagates deadlineAt on direct background start and foreground-to-background promotion', () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-deadline',
    });
    try {
      const direct = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        undefined,
        'npm run e2e',
        'notify',
        {
          taskId: 'direct-bg',
          sessionId: 'session-deadline',
          taskKind: 'bash',
          deadlineAt: 7_200_500,
        },
      );
      ExecutionLifecycleService.background(direct.pid!, 'model');
      expect(registry.getByPublicId('direct-bg')).toMatchObject({
        type: 'local_bash',
        isBackgrounded: true,
        deadlineAt: 7_200_500,
      });

      const promoted = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        undefined,
        'npm run slow-build',
        'notify',
        {
          taskId: 'promoted-bg',
          sessionId: 'session-deadline',
          taskKind: 'bash',
        },
      );
      ExecutionLifecycleService.registerForegroundBash(promoted.pid!);
      expect(registry.getByPublicId('promoted-bg')).toMatchObject({
        type: 'local_bash',
        isBackgrounded: false,
      });
      ExecutionLifecycleService.setTaskMetadata(promoted.pid!, {
        deadlineAt: 1_802_000,
      });
      ExecutionLifecycleService.background(promoted.pid!, 'timeout');
      expect(registry.getByPublicId('promoted-bg')).toMatchObject({
        type: 'local_bash',
        isBackgrounded: true,
        deadlineAt: 1_802_000,
      });
    } finally {
      cleanup();
    }
  });

  it('settles a stopped shell as killed without terminationError even when descendant cleanup is unconfirmed', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-1',
    });
    try {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        undefined,
        'sleep 900',
        'notify',
        { taskId: 'stop-unconfirmed', sessionId: 'session-1', taskKind: 'bash' },
      );
      ExecutionLifecycleService.background(handle.pid!, 'model');
      await handle.result;
      drainSubagentSdkEvents('session-1', () => true);
      _resetQueueForTest();
      const error = new ShellTerminationError('descendant remains', undefined, {
        stdout: '',
        stderr: '',
        code: 130,
        interrupted: true,
        timedOut: false,
      });
      ExecutionLifecycleService.completeWithResult(handle.pid!, {
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: 130,
        signal: null,
        error,
        aborted: true,
        terminationError: 'descendant remains',
        pid: handle.pid!,
        executionMethod: 'child_process',
      });
      expect(registry.get('b-stop-unconfirmed')?.status).toBe('killed');
      expect(
        (registry.get('b-stop-unconfirmed') as { terminationError?: string } | undefined)
          ?.terminationError,
      ).toBeUndefined();
      expect(drainSubagentSdkEvents('session-1', () => true)).toContainEqual(
        expect.objectContaining({
          subtype: 'task_updated',
          patch: expect.objectContaining({ status: 'killed' }),
        }),
      );
      expect(getCommandQueueSnapshot()).toContainEqual(
        expect.objectContaining({
          prompt: expect.stringContaining('<status>killed</status>'),
        }),
      );
    } finally {
      cleanup();
    }
  });

  it('settles a Monitor task as killed immediately via stopBackgroundExecution while OS cleanup drains asynchronously', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-mon',
    });
    let releaseKill!: (error?: Error) => void;
    const pid = 2_109_876;
    try {
      const handle = ExecutionLifecycleService.attachExecution(pid, {
        executionMethod: 'child_process',
        taskId: 'mon-exp',
        sessionId: 'session-mon',
        taskKind: 'monitor',
        label: 'watch build log',
        kill: () =>
          new Promise<void>((_resolve, reject) => {
            releaseKill = (err) => (err ? reject(err) : _resolve());
          }),
      });
      ExecutionLifecycleService.background(pid, 'model');
      await handle.result;
      drainSubagentSdkEvents('session-mon', () => true);
      _resetQueueForTest();

      ExecutionLifecycleService.stopBackgroundExecution(pid, 'monitor_timeout');

      // Task state is immediately killed & notified before OS cleanup finishes.
      expect(registry.get('b-mon-exp')).toMatchObject({
        status: 'killed',
        notified: true,
      });
      const sdkEvents = drainSubagentSdkEvents('session-mon', () => true);
      expect(sdkEvents).toContainEqual(
        expect.objectContaining({
          subtype: 'task_updated',
          patch: expect.objectContaining({ status: 'killed' }),
        }),
      );
      expect(getCommandQueueSnapshot()).toHaveLength(0);

      // Even if async OS descendant cleanup later fails, the task stays killed.
      releaseKill(
        new Error('Could not confirm process tree exit after SIGKILL (pid=2109876)'),
      );
      await ExecutionLifecycleService.terminateAll();
      expect(registry.get('b-mon-exp')).toMatchObject({
        status: 'killed',
        notified: true,
      });
      expect(
        (registry.get('b-mon-exp') as { terminationError?: string } | undefined)
          ?.terminationError,
      ).toBeUndefined();
      expect(getCommandQueueSnapshot()).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it.each([
    {
      shellType: 'powershell' as const,
      exitCode: 143,
      signal: 15,
      expected: 'killed',
    },
    {
      shellType: 'powershell' as const,
      exitCode: 143,
      signal: null,
      expected: 'failed',
    },
    {
      shellType: 'powershell' as const,
      exitCode: 0,
      signal: 15,
      expected: 'killed',
    },
    {
      shellType: 'bash' as const,
      exitCode: 143,
      signal: 15,
      expected: 'failed',
    },
    {
      shellType: 'bash' as const,
      exitCode: 0,
      signal: 15,
      expected: 'completed',
    },
  ])(
    'uses actual signal evidence for terminal status: %j',
    ({ shellType, exitCode, signal, expected }) => {
      const registry = new TaskRegistry();
      const cleanup = bridgeExecutionLifecycleToRegistry(registry);
      try {
        const handle = ExecutionLifecycleService.createExecution(
          '',
          undefined,
          'child_process',
          undefined,
          'test command',
          'silent',
          { taskId: 'signal-task', taskKind: 'bash', shellType },
        );
        expect(handle.pid).toBeDefined();
        ExecutionLifecycleService.background(handle.pid!, 'model');
        ExecutionLifecycleService.completeExecution(handle.pid!, {
          exitCode,
          signal,
        });
        expect(registry.getByPublicId('signal-task')).toMatchObject({
          status: expected,
          exitCode,
        });
      } finally {
        cleanup();
      }
    },
  );

  it.each(['model', 'timeout', 'user'] as const)(
    'does not emit retired Bash telemetry after %s background return and UI dismissal',
    async (reason) => {
      const registry = new TaskRegistry();
      const config = { getSessionId: () => 'session-1' } as Config;
      const cleanup = bridgeExecutionLifecycleToRegistry(registry, { config });
      try {
        const handle = ExecutionLifecycleService.createExecution(
          '',
          undefined,
          'child_process',
          undefined,
          'sensitive command',
          'silent',
          {
            taskId: 'bash-1',
            sessionId: 'session-1',
            taskKind: 'bash',
            shellType: 'bash',
            toolUseId: 'tool-1',
          },
        );
        ExecutionLifecycleService.background(handle.pid!, reason);
        await handle.result;
        expect(mocks.recordEvent).not.toHaveBeenCalled();
        registry.remove('b-bash-1');
        const result = {
          output: 'private stdout',
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: handle.pid,
          executionMethod: 'child_process' as const,
          processTiming: { startedAt: 1000, endedAt: 3400, durationMs: 2400 },
        };
        ExecutionLifecycleService.completeWithResult(handle.pid!, result);
        ExecutionLifecycleService.completeWithResult(handle.pid!, result);
        expect(mocks.recordEvent).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    },
  );

  it.each([
    {
      exitCode: 7,
      signal: null,
      aborted: false,
      error: null,
      expected: 'non_zero_exit',
    },
    {
      exitCode: 143,
      signal: 15,
      aborted: false,
      error: null,
      expected: 'signal_exit',
    },
    {
      exitCode: 130,
      signal: null,
      aborted: true,
      error: null,
      expected: 'aborted',
    },
    {
      exitCode: 1,
      signal: null,
      aborted: false,
      error: new Error('private message'),
      expected: 'error',
    },
  ])(
    'does not emit retired Bash telemetry for terminal failure: $expected',
    (result) => {
      const config = {} as Config;
      const cleanup = bridgeExecutionLifecycleToRegistry(new TaskRegistry(), {
        config,
      });
      try {
        const handle = ExecutionLifecycleService.createExecution(
          '',
          undefined,
          'child_process',
          undefined,
          'command',
          'silent',
          { taskKind: 'bash' },
        );
        ExecutionLifecycleService.background(handle.pid!, 'model');
        ExecutionLifecycleService.completeWithResult(handle.pid!, {
          ...result,
          output: '',
          pid: handle.pid,
          executionMethod: 'child_process',
          processTiming: { startedAt: 1000, endedAt: 1160, durationMs: 160 },
        });

        expect(mocks.recordEvent).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    },
  );

  it.each([
    { name: 'foreground', background: false },
    { name: 'virtual agents', method: 'none' as const },
    { name: 'another session', session: 'session-other' },
    { name: 'PowerShell', shellType: 'powershell' as const },
    { name: 'Monitor', taskKind: 'monitor' as const },
    { name: 'missing native timing', missingTiming: true },
  ])('does not report Bash runtime for $name', (item) => {
    const config = { getSessionId: () => 'session-1' } as Config;
    const cleanup = bridgeExecutionLifecycleToRegistry(new TaskRegistry(), {
      config,
    });
    try {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        item.method ?? 'child_process',
        undefined,
        'command',
        'silent',
        {
          sessionId: item.session ?? 'session-1',
          taskKind: item.taskKind ?? 'bash',
          shellType: item.shellType ?? 'bash',
        },
      );
      if (item.background !== false)
        ExecutionLifecycleService.background(handle.pid!, 'model');
      ExecutionLifecycleService.completeWithResult(handle.pid!, {
        output: '',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: handle.pid,
        executionMethod: item.method ?? 'child_process',
        processTiming: item.missingTiming
          ? undefined
          : { startedAt: 1000, endedAt: 1160, durationMs: 160 },
      });
      expect(mocks.recordEvent).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('preserves the security scan lifecycle wall-clock duration', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const config = {} as Config;
    const cleanup = bridgeExecutionLifecycleToRegistry(new TaskRegistry(), {
      config,
    });
    try {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        undefined,
        'qodersec scan .',
        'silent',
        { taskKind: 'bash' },
      );
      ExecutionLifecycleService.background(handle.pid!, 'model');
      clock.mockReturnValue(8000);
      ExecutionLifecycleService.completeWithResult(handle.pid!, {
        output: '',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: handle.pid,
        executionMethod: 'child_process',
        processTiming: { startedAt: 1200, endedAt: 1360, durationMs: 160 },
      });
    } finally {
      cleanup();
      clock.mockRestore();
    }
  });

  it('uses one UUID for a background security execution lifecycle', () => {
    const registry = new TaskRegistry();
    const config = {} as Config;
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, { config });
    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'qodersec scan .',
      'notify',
      { taskKind: 'bash', toolUseId: 'tool-1', sessionId: 'bg-session' },
    );
    if (handle.pid === undefined) throw new Error('Expected execution ID.');

    const started = ExecutionLifecycleService.background(handle.pid, 'model');
    ExecutionLifecycleService.completeExecution(handle.pid, { exitCode: 0 });

    expect(started?.telemetryExecutionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    cleanup();
  });
});
