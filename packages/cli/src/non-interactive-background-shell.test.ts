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
import { LlmEventType, OutputFormat } from '@qwen-code/qwen-code-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runNonInteractive } from './nonInteractiveCli.js';

const MINUTE = 60_000;

describe('background shells of a one-shot run', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;
  let dir: string;
  let replies: string[];
  let onAnswer: (() => void) | undefined;

  beforeEach(async () => {
    // Files are still read for real, which `until` waits for.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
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

  it('gives the model a notice with the results of its tools', async () => {
    const { backgroundShellRegistry: shells, mockLlmClient } = fixture;
    const running = ['bg_1', 'bg_2', 'bg_3'];
    const exit = () => shells.complete(running.shift()!, 0, Date.now());
    const recordNotification = vi.fn();
    Object.assign(fixture.mockConfig.getChatRecordingService()!, {
      recordNotification,
    });
    useSharedLoopWithModToolHooks();
    fixture.mockCoreExecuteToolCall.mockImplementation(async () => {
      exit();
      return { callId: 'call', responseParts: [{ text: 'tool result' }] };
    });
    // One tool call in the turn of the prompt, one in the turn of a notice.
    mockLlmClient.sendMessageStream.mockImplementation(() => {
      const request = mockLlmClient.sendMessageStream.mock.calls.length;
      if (request === 1) running.forEach(startShell);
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
    });
    const exitCode = run();
    await until(() => stdout() === 'The answer.\n');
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

  it('stops the commands before the result when the run ends early', async () => {
    vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    fixture.mockLlmClient.sendMessageStream.mockImplementation(() => {
      startShell('bg_1');
      startShell('bg_2');
      // This one has exited, and only its output is still being written.
      const { backgroundShellRegistry: shells } = fixture;
      shells.get('bg_2')!.settlePendingExit = () =>
        shells.complete('bg_2', 0, Date.now());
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
  });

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

  function taskFrames() {
    return stdout()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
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
