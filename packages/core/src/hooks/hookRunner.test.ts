/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { statSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  hasTurnResourceWork,
  runWithTurnSkillSnapshot,
  type TurnSkillSnapshot,
} from '../skills/turn-skill-snapshot.js';
import { HookRunner } from './hookRunner.js';
import { HookAggregator } from './hookAggregator.js';
import { HookCommandCgroup } from './hook-command-cgroup.js';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
  MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
} from './types.js';
import type {
  CommandHookConfig,
  HookConfig,
  HookInput,
  PreToolUseInput,
  UserPromptExpansionInput,
  UserPromptSubmitInput,
} from './types.js';

const mockSpawn = vi.hoisted(() => vi.fn());
const mockExecFile = vi.hoisted(() => vi.fn());
const mockDebugLogger = vi.hoisted(() => ({
  isEnabled: () => false,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual('node:child_process');
  return {
    ...actual,
    spawn: mockSpawn,
    execFile: mockExecFile,
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => mockDebugLogger,
}));

// Lets a test pin the platform shell (e.g. cmd.exe) that a hook without its
// own `shell` resolves to; unset, the real platform configuration is used.
const shellConfigOverride = vi.hoisted(() => ({
  current: undefined as
    | import('../utils/shell-utils.js').ShellConfiguration
    | undefined,
}));

vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  return {
    ...actual,
    getShellConfiguration: () =>
      shellConfigOverride.current ?? actual.getShellConfiguration(),
  };
});

describe('HookRunner', () => {
  let hookRunner: HookRunner;

  beforeEach(() => {
    hookRunner = new HookRunner();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const createMockInput = (overrides: Partial<HookInput> = {}): HookInput => ({
    session_id: 'test-session',
    transcript_path: '/test/transcript',
    cwd: '/test',
    hook_event_name: 'test-event',
    timestamp: '2024-01-01T00:00:00Z',
    ...overrides,
  });

  // Each stream emits its text, and the process closes, on a later tick.
  const createMockProcess = (exitCode = 0, stdout = '', stderr = '') => {
    const stream = (text: string) => ({
      on: vi.fn((event: string, callback: (data: Buffer) => void) => {
        if (event === 'data' && text) {
          setTimeout(() => callback(Buffer.from(text)), 0);
        }
      }),
    });
    return {
      stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn() },
      stdout: stream(stdout),
      stderr: stream(stderr),
      on: vi.fn((event: string, callback: (code: number) => void) => {
        if (event === 'close') {
          setTimeout(() => callback(exitCode), 0);
        }
      }),
      kill: vi.fn(),
      unref: vi.fn(),
    };
  };

  const createControllableMockProcess = (pid = 4321) => {
    type Listener = (...args: unknown[]) => void;
    const listeners = new Map<string, Listener[]>();
    const createStream = () => {
      const dataListeners: Listener[] = [];
      return {
        on: vi.fn((event: string, callback: Listener) => {
          if (event === 'data') dataListeners.push(callback);
        }),
        destroy: vi.fn(),
        emitData: (data: Buffer) => {
          for (const listener of dataListeners) listener(data);
        },
      };
    };
    const mockProcess = {
      pid,
      stdin: { ...createStream(), write: vi.fn(), end: vi.fn() },
      stdout: createStream(),
      stderr: createStream(),
      killed: true,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
      unref: vi.fn(),
      on: vi.fn((event: string, callback: Listener) => {
        const eventListeners = listeners.get(event) ?? [];
        eventListeners.push(callback);
        listeners.set(event, eventListeners);
        return mockProcess;
      }),
      emit: (event: string, ...args: unknown[]) => {
        for (const listener of listeners.get(event) ?? []) listener(...args);
      },
    };
    return mockProcess;
  };

  const cmd = (
    command: string,
    extra: Partial<CommandHookConfig> = {},
  ): CommandHookConfig => ({
    type: HookType.Command,
    command,
    source: HooksConfigSource.Project,
    ...extra,
  });

  // Scripts every spawn to return one createMockProcess() child.
  const scriptSpawn = (...args: Parameters<typeof createMockProcess>) => {
    const mockProcess = createMockProcess(...args);
    mockSpawn.mockImplementation(() => mockProcess);
    return mockProcess;
  };

  const spawnControllable = (pid?: number) => {
    const mockProcess = createControllableMockProcess(pid);
    mockSpawn.mockReturnValue(mockProcess);
    return mockProcess;
  };

  // Runs `hook` (a command or a config) for `eventName`, PreToolUse by
  // default; a given event is also the input's hook_event_name.
  const execute = (
    hook: string | HookConfig,
    eventName?: HookEventName,
    signal?: AbortSignal,
  ) =>
    hookRunner.executeHook(
      typeof hook === 'string' ? cmd(hook) : hook,
      eventName ?? HookEventName.PreToolUse,
      createMockInput(eventName ? { hook_event_name: eventName } : {}),
      signal,
    );

  const runHook = (
    hook: string | HookConfig,
    exitCode = 0,
    stdout = '',
    stderr = '',
    eventName?: HookEventName,
  ) => {
    scriptSpawn(exitCode, stdout, stderr);
    return execute(hook, eventName);
  };

  // Runs one hook via `method`; each callback fires once, end with `success`.
  const expectCallbacks = async (
    method: 'executeHooksParallel' | 'executeHooksSequential',
    hook: HookConfig,
    success: boolean,
  ) => {
    const onHookStart = vi.fn();
    const onHookEnd = vi.fn();
    const results = await hookRunner[method](
      [hook],
      HookEventName.PreToolUse,
      createMockInput(),
      onHookStart,
      onHookEnd,
    );
    expect(onHookStart).toHaveBeenCalledTimes(1);
    expect(onHookEnd).toHaveBeenCalledTimes(1);
    expect(onHookEnd).toHaveBeenCalledWith(
      hook,
      expect.objectContaining({ success }),
      0,
    );
    return results;
  };

  describe('executeHook', () => {
    it('opts the waitForProcessTree launcher into parent-death reaping', async () => {
      const launch = vi.fn().mockReturnValue({
        executable: process.execPath,
        args: ['--eval', 'process.exit(0)'],
        env: {},
      });
      const unit = {
        launch,
        waitForEmpty: vi.fn().mockResolvedValue(true),
        terminate: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn(),
      } as unknown as HookCommandCgroup;
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const mockProcess = scriptSpawn(0);
      // The cgroup path reads the launcher's joined marker from fd 3.
      (mockProcess as unknown as { stdio: unknown[] }).stdio = [
        null,
        null,
        null,
        { on: vi.fn() },
      ];

      const result = await hookRunner.executeHook(
        cmd('echo hi'),
        HookEventName.PreToolUse,
        createMockInput(),
        undefined,
        { waitForProcessTree: true, cgroupRoot: '/fake-root' },
      );

      expect(result.success).toBe(true);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[0][3]).toEqual({ reapOnParentExit: true });
    });

    const cancelWithUnit = async (covered: boolean) => {
      const events: string[] = [];
      const removeReaper = vi.fn();
      const unit = {
        launch: vi.fn().mockReturnValue({
          executable: process.execPath,
          args: ['--eval', 'process.exit(0)'],
          env: {},
        }),
        covers: vi.fn().mockReturnValue(covered),
        terminate: vi.fn(async () => {
          events.push('terminate');
        }),
        waitForEmpty: vi.fn().mockResolvedValue(true),
        remove: vi.fn(),
        removeReaper,
      } as unknown as HookCommandCgroup;
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const mockProcess = spawnControllable(4321);
      mockProcess.kill.mockImplementation(() => {
        events.push('kill');
        return true;
      });
      (mockProcess as unknown as { stdio: unknown[] }).stdio = [
        null,
        null,
        null,
        { on: vi.fn() },
      ];
      const controller = new AbortController();
      const resultPromise = hookRunner.executeHook(
        cmd('echo hi'),
        HookEventName.PreToolUse,
        createMockInput(),
        controller.signal,
        { waitForProcessTree: true, cgroupRoot: '/fake-root' },
      );
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled(), {
        timeout: 5_000,
      });
      controller.abort();
      mockProcess.emit('close', null);
      await resultPromise;
      return { events, removeReaper };
    };

    it('drains a covered launcher before the final kill on cancellation', async () => {
      const { events, removeReaper } = await cancelWithUnit(true);

      expect(events[0]).toBe('terminate');
      expect(events.at(-1)).toBe('kill');
      expect(removeReaper).toHaveBeenCalledWith(4321);
    });

    it('stops an uncovered launcher before terminating the unit', async () => {
      const { events } = await cancelWithUnit(false);

      expect(events[0]).toBe('kill');
      expect(events.indexOf('terminate')).toBeGreaterThan(0);
    });

    it('should return error when hook command is missing', async () => {
      const result = await execute('');

      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('Command hook missing command');
    });

    it('should execute hook and return success for exit code 0', async () => {
      const result = await runHook('echo hello', 0, 'hello');

      expect(result.success).toBe(true);
      expect(result.stdout).toBe('hello');
      expect(mockSpawn).toHaveBeenCalled();
    });

    it('strips Qwen-internal daemon secrets from the hook child env (#6601)', async () => {
      vi.stubEnv('QWEN_SERVER_TOKEN', 'serve-secret');
      vi.stubEnv('QWEN_DAEMON_TOKEN', 'daemon-secret');
      try {
        await runHook('echo hello', 0, 'hello');

        const spawnOptions = mockSpawn.mock.calls[0][2];
        // A user-authored hook command is a child process launched on the
        // agent's behalf; internal daemon secrets must not leak into it.
        expect(spawnOptions.env['QWEN_SERVER_TOKEN']).toBeUndefined();
        expect(spawnOptions.env['QWEN_DAEMON_TOKEN']).toBeUndefined();
        // Benign inherited env and the hook's own vars are still present.
        expect(spawnOptions.env['PATH']).toBeDefined();
        expect(spawnOptions.env['QWEN_PROJECT_DIR']).toBe('/test');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('should return failure for non-zero exit code', async () => {
      const result = await runHook('exit 1', 1, '', 'error');

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
    });

    it('should parse JSON output from stdout', async () => {
      const output = JSON.stringify({
        decision: 'allow',
        systemMessage: 'test',
      });
      const result = await runHook('echo json', 0, output);

      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('allow');
      expect(result.output?.systemMessage).toBe('test');
    });

    // Exit code 2 ignores stdout, JSON included, and uses stderr as the reason.
    it.each([
      [
        'should convert plain text to deny output on exit code 2',
        '',
        'error message',
      ],
      [
        'should ignore stdout on exit code 2 and use stderr only',
        'stdout should be ignored',
        'stderr error message',
      ],
      [
        'should not parse JSON on exit code 2',
        '{"decision":"allow"}',
        'blocking error',
      ],
    ])('%s', async (_title, stdout, stderr) => {
      const result = await runHook('exit 2', 2, stdout, stderr);

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe(stderr);
    });

    it('should parse JSON from stderr on exit code 2 to preserve additionalContext', async () => {
      const hookSpecificOutput = {
        hookEventName: 'PostToolUse',
        additionalContext: '[Hook] Tool execution blocked with context',
      };
      const stderr = JSON.stringify({
        decision: 'deny',
        reason: 'blocked by policy',
        hookSpecificOutput,
      });
      const result = await runHook('exit 2', 2, 'stdout ignored', stderr);

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('blocked by policy');
      expect(result.output?.hookSpecificOutput).toEqual(hookSpecificOutput);
    });

    it('should fall back to plain text when stderr JSON is invalid on exit code 2', async () => {
      const result = await runHook('exit 2', 2, '', 'plain blocking error');

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('plain blocking error');
      expect(result.output?.hookSpecificOutput).toBeUndefined();
    });

    describe.each([
      HookEventName.Stop,
      HookEventName.SubagentStop,
      HookEventName.PreCompact,
    ])('%s command hook exits', (eventName) => {
      it('preserves the exit code 2 block and structured stderr feedback', async () => {
        const feedback = { continue: false, stopReason: 'Run checks again' };
        const result = await runHook(
          'exit 2',
          2,
          '',
          JSON.stringify(feedback),
          eventName,
        );

        expect(result.output).toEqual({ ...feedback, decision: 'deny' });
      });

      it('blocks on exit code 2 with empty stderr', async () => {
        const result = await runHook('exit 2', 2, '', '', eventName);

        expect(result.output).toEqual({ decision: 'deny' });
      });

      it('leaves a successful stop request non-blocking', async () => {
        const feedback = { continue: false, stopReason: 'Done' };
        const result = await runHook(
          'echo json',
          0,
          JSON.stringify(feedback),
          '',
          eventName,
        );

        expect(result.output).toEqual(feedback);
      });
    });

    it.each([
      { level: 'error', msg: 'archive pending' },
      { decision: 'block', reason: '  ', msg: 'archive pending' },
    ])(
      'uses JSON stderr when a PreCompact exit code 2 provides no reason',
      async (feedback) => {
        const stderr = JSON.stringify(feedback);
        const result = await runHook(
          'exit 2',
          2,
          '',
          stderr,
          HookEventName.PreCompact,
        );

        expect(result.output?.decision).toBe(feedback.decision ?? 'deny');
        expect(result.output?.reason).toBe(stderr);
      },
    );

    it('should handle exit code 1 as non-blocking warning', async () => {
      const result = await runHook('exit 1', 1, '', 'warning');

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('allow');
      expect(result.output?.systemMessage).toBe('Warning: warning');
    });

    it('should include duration in result', async () => {
      const result = await runHook('echo test', 0, 'test');

      expect(result.duration).toBeGreaterThanOrEqual(0);
    });

    it('should handle process error', async () => {
      mockSpawn.mockImplementation(() => ({
        stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn() },
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        on: vi.fn((event: string, callback: (error: Error) => void) => {
          if (event === 'error') callback(new Error('spawn error'));
        }),
        kill: vi.fn(),
      }));

      const result = await execute('echo test');

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('should throw error for prompt hook without config', async () => {
      // hookRunner has no Config, so it cannot execute prompt hooks
      const result = await execute({
        type: HookType.Prompt,
        prompt: 'Test prompt: $ARGUMENTS',
        source: HooksConfigSource.Project,
      });

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('Prompt hook requires Config');
    });
  });

  describe('execution outcome', () => {
    it.each([
      ['reports success for exit code 0', 0, 'ok', '', 'success'],
      [
        'reports a non-blocking error for exit code 1',
        1,
        '',
        'oops',
        'non_blocking_error',
      ],
      ['reports blocking for exit code 2', 2, '', 'no', 'blocking'],
    ])('%s', async (_title, exitCode, stdout, stderr, outcome) => {
      const result = await runHook('run-hook', exitCode, stdout, stderr);

      expect(result.outcome).toBe(outcome);
    });

    it('reports a missing command as a non-blocking error with its exit code', async () => {
      const result = await runHook(
        'qwen-no-such-cmd-2f9a',
        127,
        '',
        'bash: qwen-no-such-cmd-2f9a: command not found',
      );

      expect(result.exitCode).toBe(127);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.output?.systemMessage).toMatch(/^Warning: /);
    });

    it('reports a spawn error as a non-blocking error', async () => {
      const mockProcess = spawnControllable();

      const resultPromise = execute('run-hook');
      mockProcess.emit('error', new Error('spawn failed'));
      const result = await resultPromise;

      expect(result.outcome).toBe('non_blocking_error');
    });

    it('reports a signal it did not send as a non-blocking error', async () => {
      const mockProcess = spawnControllable();

      const resultPromise = execute('run-hook');
      mockProcess.emit('close', null);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook killed by signal');
      expect(result.outcome).toBe('non_blocking_error');
    });
  });

  describe('executeHooksParallel', () => {
    it('ends an async hook whose hand-off throws instead of rejecting the batch', async () => {
      vi.spyOn(
        hookRunner.getAsyncRegistry(),
        'canAcceptMore',
      ).mockImplementation(() => {
        throw new Error('registry unavailable');
      });

      const results = await expectCallbacks(
        'executeHooksParallel',
        cmd('echo background', { async: true }),
        false,
      );

      expect(results).toHaveLength(1);
      expect(results[0].error?.message).toContain('registry unavailable');
    });

    it('should execute multiple hooks in parallel', async () => {
      scriptSpawn(0, 'result');

      const results = await hookRunner.executeHooksParallel(
        [cmd('echo hook1'), cmd('echo hook2')],
        HookEventName.PreToolUse,
        createMockInput(),
      );

      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(true);
    });

    it('should call onHookStart and onHookEnd callbacks', async () => {
      scriptSpawn(0, 'result');
      await expectCallbacks('executeHooksParallel', cmd('echo test'), true);
    });

    // Runs two hooks in sequence, the first printing `firstStdout`, and
    // returns the input the second one read from stdin.
    const chainedInput = async (
      firstStdout: string,
      input: UserPromptExpansionInput | UserPromptSubmitInput,
    ) => {
      const firstProcess = createMockProcess(0, firstStdout);
      const secondProcess = createMockProcess(0, 'result');
      mockSpawn
        .mockImplementationOnce(() => firstProcess)
        .mockImplementationOnce(() => secondProcess);

      await hookRunner.executeHooksSequential(
        [cmd('echo first'), cmd('echo second')],
        input.hook_event_name as HookEventName,
        input,
      );

      const secondInputJson = secondProcess.stdin.write.mock.calls[0]?.[0];
      expect(typeof secondInputJson).toBe('string');
      return JSON.parse(secondInputJson as string) as {
        prompt?: string;
        submitted_prompt?: string;
      };
    };
    const contextOutput = (hookEventName: string, additionalContext: string) =>
      JSON.stringify({
        hookSpecificOutput: { hookEventName, additionalContext },
      });
    const expansionInput = (): UserPromptExpansionInput => ({
      ...createMockInput({
        hook_event_name: HookEventName.UserPromptExpansion,
      }),
      command_name: 'custom',
      command_args: 'with args',
      prompt: 'Base prompt',
    });
    const submitInput = (): UserPromptSubmitInput => ({
      ...createMockInput({ hook_event_name: HookEventName.UserPromptSubmit }),
      prompt: 'Base prompt',
    });

    it('should chain UserPromptExpansion additional context into the next hook input', async () => {
      const secondInput = await chainedInput(
        contextOutput('UserPromptExpansion', 'Hook context'),
        expansionInput(),
      );
      expect(secondInput.prompt).toBe('Base prompt\n\nHook context');
    });

    it('should preserve submitted prompt while chaining UserPromptSubmit context', async () => {
      const secondInput = await chainedInput(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: '<xml><item>raw</item></xml>',
            submitted_prompt: 'forged prompt',
          },
          submitted_prompt: 'another forged prompt',
        }),
        { ...submitInput(), submitted_prompt: 'Submitted prompt' },
      );
      expect(secondInput.prompt).toBe(
        'Base prompt\n\n<xml><item>raw</item></xml>',
      );
      expect(secondInput.submitted_prompt).toBe('Submitted prompt');
    });

    it('should chain plain-text UserPromptSubmit stdout into the next hook input', async () => {
      const secondInput = await chainedInput(
        'Plain hook context\n',
        submitInput(),
      );
      expect(secondInput.prompt).toBe('Base prompt\n\nPlain hook context');
    });

    it('should not append empty UserPromptSubmit additional context', async () => {
      const secondInput = await chainedInput(
        contextOutput('UserPromptSubmit', ''),
        submitInput(),
      );
      expect(secondInput.prompt).toBe('Base prompt');
    });

    it('should truncate UserPromptExpansion context before sanitizing it for chaining', async () => {
      const unsafeContext =
        '<tag>' +
        'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH);
      const secondInput = await chainedInput(
        contextOutput('UserPromptExpansion', unsafeContext),
        expansionInput(),
      );
      const chainedContext = secondInput.prompt?.replace('Base prompt\n\n', '');
      expect(chainedContext?.startsWith('&lt;tag&gt;')).toBe(true);
      expect(chainedContext).toContain('x'.repeat(9_989));
      expect(chainedContext).not.toContain('<tag>');
      expect(chainedContext).toHaveLength(
        MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
      );
    });
  });

  describe('executeHooksSequential', () => {
    it('should execute hooks sequentially', async () => {
      scriptSpawn(0, 'result');

      const results = await hookRunner.executeHooksSequential(
        [cmd('echo first'), cmd('echo second')],
        HookEventName.PreToolUse,
        createMockInput(),
      );

      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(true);
    });

    it('should call onHookStart and onHookEnd callbacks', async () => {
      scriptSpawn(0, 'result');
      await expectCallbacks('executeHooksSequential', cmd('echo test'), true);
    });

    // The tool_input the second of two PreToolUse hooks reads from stdin.
    const nextToolInput = async (firstOutput: Record<string, unknown>) => {
      const secondProcess = createMockProcess(0, '{}');
      mockSpawn
        .mockImplementationOnce(() =>
          createMockProcess(0, JSON.stringify(firstOutput)),
        )
        .mockImplementationOnce(() => secondProcess);
      await hookRunner.executeHooksSequential(
        [cmd('echo first'), cmd('echo second')],
        HookEventName.PreToolUse,
        createMockInput({
          hook_event_name: HookEventName.PreToolUse,
          tool_input: { path: 'a', keep: true },
        } as Partial<HookInput>),
      );
      return JSON.parse(secondProcess.stdin.write.mock.calls[0]?.[0] as string)
        .tool_input;
    };

    it('passes a PreToolUse updatedInput to the next hook as the whole input', async () => {
      expect(
        await nextToolInput({
          hookSpecificOutput: {
            updatedInput: { path: 'b' },
            tool_input: { legacy: true },
          },
        }),
      ).toEqual({ path: 'b' });
    });

    it('still merges the legacy tool_input into the next hook input', async () => {
      expect(
        await nextToolInput({
          hookSpecificOutput: { tool_input: { path: 'b' } },
        }),
      ).toEqual({ path: 'b', keep: true });
    });

    it('leaves the next hook input unchanged for an invalid updatedInput', async () => {
      expect(
        await nextToolInput({
          hookSpecificOutput: { updatedInput: ['b'], tool_input: { x: 1 } },
        }),
      ).toEqual({ path: 'a', keep: true });
    });

    it('gives each PreToolUse function hook its own input copy', async () => {
      const seen: unknown[] = [];
      const input = createMockInput({
        hook_event_name: HookEventName.PreToolUse,
        tool_input: { path: 'a' },
      } as Partial<HookInput>);
      const fn = (callback: (input: HookInput) => void): HookConfig => ({
        type: HookType.Function,
        errorMessage: 'failed',
        callback: async (hookInput) => {
          callback(hookInput);
          return true;
        },
      });
      await hookRunner.executeHooksSequential(
        [
          fn((hookInput) => {
            (hookInput as PreToolUseInput).tool_input['path'] = 'mutated';
          }),
          fn((hookInput) =>
            seen.push((hookInput as PreToolUseInput).tool_input),
          ),
        ],
        HookEventName.PreToolUse,
        input,
      );
      expect(seen).toEqual([{ path: 'a' }]);
      expect(input).toMatchObject({ tool_input: { path: 'a' } });
    });
  });

  describe('output truncation', () => {
    // MAX_OUTPUT_LENGTH is 1MB; the large outputs are 2MB.
    it('should truncate stdout when exceeding MAX_OUTPUT_LENGTH', async () => {
      const result = await runHook(
        'echo large',
        0,
        'x'.repeat(2 * 1024 * 1024),
      );

      expect(result.stdout?.length).toBeLessThanOrEqual(1024 * 1024);
    });

    it('should truncate stderr when exceeding MAX_OUTPUT_LENGTH', async () => {
      const largeOutput = 'x'.repeat(2 * 1024 * 1024);
      const result = await runHook('echo large', 0, '', largeOutput);

      expect(result.stderr?.length).toBeLessThanOrEqual(1024 * 1024);
    });

    it('should handle partial truncation gracefully', async () => {
      // Output exactly at the limit
      const result = await runHook('echo exact', 0, 'x'.repeat(1024 * 1024));

      expect(result.stdout?.length).toBe(1024 * 1024);
    });
  });

  describe('expandCommand', () => {
    const runAndGetSpawn = async (
      hookConfig: HookConfig,
      cwd: string,
    ): Promise<{
      executable: string;
      command: string;
      env: NodeJS.ProcessEnv;
    }> => {
      scriptSpawn(0, 'result');

      await hookRunner.executeHook(
        hookConfig,
        HookEventName.PreToolUse,
        createMockInput({ cwd }),
      );

      const [executable, args, options] = mockSpawn.mock.calls[0];
      return {
        executable,
        command: args[args.length - 1], // Last arg is the command
        env: options.env,
      };
    };
    const powershell = (command: string) =>
      cmd(command, { shell: 'powershell' });

    it.each([
      'echo $CLAUDE_PROJECT_DIR',
      '"$QWEN_PROJECT_DIR/x.sh"',
      "'$GEMINI_PROJECT_DIR'",
    ])(
      'passes bash command %s through verbatim for bash to read the environment',
      async (hookCommand) => {
        const cwd = '/home/u/my proj';
        const { command, env } = await runAndGetSpawn(
          cmd(hookCommand, { shell: 'bash' }),
          cwd,
        );

        expect(command).toBe(hookCommand);
        expect(env['QWEN_PROJECT_DIR']).toBe(cwd);
        expect(env['CLAUDE_PROJECT_DIR']).toBe(cwd);
        expect(env['GEMINI_PROJECT_DIR']).toBe(cwd);
      },
    );

    it.each(['QWEN_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'GEMINI_PROJECT_DIR'])(
      'replaces a bare $%s with the quoted project directory for PowerShell',
      async (variable) => {
        const { command } = await runAndGetSpawn(
          powershell(`& $${variable}/hook.ps1`),
          'C:\\Users\\u\\my proj',
        );

        expect(command).toBe("& 'C:\\Users\\u\\my proj'/hook.ps1");
      },
    );

    it('doubles an apostrophe in the project directory for PowerShell', async () => {
      const { command } = await runAndGetSpawn(
        powershell('Write-Output $QWEN_PROJECT_DIR'),
        "C:\\Users\\o'brien\\proj",
      );

      expect(command).toBe("Write-Output 'C:\\Users\\o''brien\\proj'");
    });

    it('leaves $env:QWEN_PROJECT_DIR for PowerShell to read', async () => {
      const { command } = await runAndGetSpawn(
        powershell('Write-Output $env:QWEN_PROJECT_DIR'),
        'C:\\Users\\u\\proj',
      );

      expect(command).toBe('Write-Output $env:QWEN_PROJECT_DIR');
    });

    it.each([
      'QWEN_PROJECT_DIRS',
      'CLAUDE_PROJECT_DIRS',
      'GEMINI_PROJECT_DIRS',
    ])(
      'does not rewrite a longer variable name $%s for PowerShell',
      async (variable) => {
        const { command } = await runAndGetSpawn(
          powershell(`Write-Output $${variable}`),
          'C:\\Users\\u\\proj',
        );

        expect(command).toBe(`Write-Output $${variable}`);
      },
    );

    it('replaces all three variables with the quoted project directory for cmd', async () => {
      shellConfigOverride.current = {
        executable: 'cmd.exe',
        argsPrefix: ['/d', '/s', '/c'],
        shell: 'cmd',
      };
      try {
        const { executable, command } = await runAndGetSpawn(
          cmd(
            '$QWEN_PROJECT_DIR\\hooks\\check.cmd && echo $CLAUDE_PROJECT_DIR $GEMINI_PROJECT_DIR',
          ),
          'C:\\Users\\u\\my proj',
        );

        expect(executable).toBe('cmd.exe');
        expect(command).toBe(
          '"C:\\Users\\u\\my proj"\\hooks\\check.cmd && echo "C:\\Users\\u\\my proj" "C:\\Users\\u\\my proj"',
        );
      } finally {
        shellConfigOverride.current = undefined;
      }
    });

    it('should not modify command without placeholders', async () => {
      const { command } = await runAndGetSpawn(
        cmd('echo hello'),
        '/test/project',
      );

      expect(command).toBe('echo hello');
    });
  });

  describe('exec form', () => {
    const runExecForm = async (hookConfig: CommandHookConfig, cwd: string) => {
      scriptSpawn(0, '');
      const result = await hookRunner.executeHook(
        hookConfig,
        HookEventName.PreToolUse,
        createMockInput({ cwd }),
      );
      return { result, call: mockSpawn.mock.calls[0] };
    };

    it('spawns the command directly with its args, ignoring shell', async () => {
      const cwd = '/home/u/my proj';
      const { result, call } = await runExecForm(
        cmd('${CLAUDE_PROJECT_DIR}/bin/check', {
          args: [
            '${QWEN_PROJECT_DIR}/a b.js',
            '--root=${GEMINI_PROJECT_DIR}',
            '$QWEN_PROJECT_DIR',
            "it's `x`",
          ],
          shell: 'powershell',
        }),
        cwd,
      );

      expect(result.success).toBe(true);
      expect(call[0]).toBe(`${cwd}/bin/check`);
      expect(call[1]).toEqual([
        `${cwd}/a b.js`,
        `--root=${cwd}`,
        '$QWEN_PROJECT_DIR',
        "it's `x`",
      ]);
      expect(call[2].shell).toBe(false);
      expect(call[2].env['QWEN_PROJECT_DIR']).toBe(cwd);
    });

    it('runs the command alone when args is empty', async () => {
      const { call } = await runExecForm(
        cmd('${QWEN_PROJECT_DIR}/.qwen/hooks/check.sh', { args: [] }),
        '/p',
      );

      expect(call[0]).toBe('/p/.qwen/hooks/check.sh');
      expect(call[1]).toEqual([]);
    });

    it('does not fall back to the working directory for a bare command on Windows', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

      const { result } = await runExecForm(
        cmd('guard', { args: [], env: { PATH: '' } }),
        'C:\\workspace',
      );

      expect(mockSpawn.mock.calls.length).toBe(0);
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain('not found on PATH');
    });

    it.each([
      [
        "C:\\Users\\O'Connor\\bin;C:\\Users\\O'Connor\\tools",
        "C:\\Users\\O'Connor\\tools",
      ],
      [';"C:\\hook; programs";C:\\other', 'C:\\hook; programs'],
    ])('resolves Windows PATH entries in %s', (path, directory) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const executable = directory + '\\guard.exe';
      const file = statSync(new URL(import.meta.url));
      const stat = vi.mocked(statSync);
      stat.mockImplementation((candidate) =>
        candidate === executable ? file : undefined,
      );
      try {
        const invocation = hookRunner.commandInvocation(
          cmd('guard', { args: [] }),
          createMockInput({ cwd: 'C:\\workspace' }),
          { PATH: path },
        );
        expect(invocation.executable).toBe(executable);
      } finally {
        stat.mockReset();
      }
    });

    it('fails a .cmd command on Windows without spawning it', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

      const result = await hookRunner.executeHook(
        cmd('eslint.CMD', { args: ['--fix'] }),
        HookEventName.PreToolUse,
        createMockInput(),
      );

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain(
        '"eslint.CMD" is a .cmd or .bat file, which cannot run without a shell.',
      );
    });
  });

  describe('onFailure', () => {
    const allowJson = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });

    it('denies a PreToolUse call when a block hook exits 1, even after printing allow', async () => {
      scriptSpawn(1, allowJson, 'guard crashed');

      const result = await execute(cmd('guard', { onFailure: 'block' }));

      expect(result.outcome).toBe('blocking');
      expect(result.exitCode).toBe(1);
      expect(result.output).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            'Command hook failed; blocking because onFailure is "block"\nguard crashed',
        },
      });
    });

    it('keeps the failure non-blocking without onFailure set to block', async () => {
      for (const onFailure of [undefined, 'continue'] as const) {
        scriptSpawn(1, allowJson, 'guard crashed');

        const result = await execute(cmd('guard', { onFailure }));

        expect(result.outcome).toBe('non_blocking_error');
      }
    });

    it('blocks when an HTTP hook gets a non-2xx response', async () => {
      const hook: HookConfig = {
        type: HookType.Http,
        url: 'https://hooks.example.com/check',
        onFailure: 'block',
      };
      vi.spyOn(hookRunner['httpRunner'], 'execute').mockResolvedValue({
        hookConfig: hook,
        eventName: HookEventName.UserPromptSubmit,
        success: true,
        outcome: 'non_blocking_error',
        error: new Error('HTTP hook returned 503'),
        output: { continue: true },
        duration: 5,
      });

      const result = await execute(hook, HookEventName.UserPromptSubmit);

      expect(result.outcome).toBe('blocking');
      expect(result.success).toBe(false);
      expect(result.output).toEqual({
        decision: 'deny',
        reason: 'HTTP hook failed; blocking because onFailure is "block"',
      });
    });

    it('does not block from an async hook refused by the concurrency limit', async () => {
      vi.spyOn(hookRunner['asyncRegistry'], 'canAcceptMore').mockReturnValue(
        false,
      );

      const result = await execute(
        cmd('background-job', { async: true, onFailure: 'block' }),
      );

      expect(result.outcome).toBe('non_blocking_error');
    });
  });

  describe('convertPlainTextToHookOutput', () => {
    it('should convert plain text to allow output on success', async () => {
      const result = await runHook('echo text', 0, 'plain text response');

      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('allow');
      expect(result.output?.systemMessage).toBe('plain text response');
    });

    it.each([
      HookEventName.SessionStart,
      HookEventName.UserPromptSubmit,
      HookEventName.UserPromptExpansion,
      HookEventName.PreCompact,
    ])(
      'should route plain-text stdout to additionalContext on %s',
      async (eventName) => {
        const result = await runHook(
          'echo context',
          0,
          'context from hook\n',
          '',
          eventName,
        );

        expect(result.success).toBe(true);
        expect(result.output?.decision).toBe('allow');
        expect(result.output?.systemMessage).toBeUndefined();
        expect(result.output?.hookSpecificOutput).toEqual({
          hookEventName: eventName,
          additionalContext: 'context from hook',
        });
      },
    );

    it.each([
      HookEventName.PreToolUse,
      HookEventName.Stop,
      HookEventName.Notification,
    ])(
      'should keep plain-text stdout as a system message on %s',
      async (eventName) => {
        const result = await runHook(
          'echo text',
          0,
          'plain text response',
          '',
          eventName,
        );

        expect(result.output?.systemMessage).toBe('plain text response');
        expect(result.output?.hookSpecificOutput).toBeUndefined();
      },
    );

    it.each(['42', 'true', 'null', '[1, 2]'])(
      'should treat bare JSON value %s as plain text on SessionStart',
      async (text) => {
        const result = await runHook(
          'echo value',
          0,
          text,
          '',
          HookEventName.SessionStart,
        );

        expect(result.output?.hookSpecificOutput).toEqual({
          hookEventName: HookEventName.SessionStart,
          additionalContext: text,
        });
      },
    );

    it('should keep a bare JSON value as a system message on PreToolUse', async () => {
      const result = await runHook('echo 42', 0, '42');

      expect(result.output?.systemMessage).toBe('42');
      expect(result.output?.hookSpecificOutput).toBeUndefined();
    });

    it('should still block on exit code 2 when stderr is a bare JSON value', async () => {
      const result = await runHook('echo 1 >&2; exit 2', 2, '', '1');

      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('1');
    });

    it('should not promote output shaped like a JSON object that fails to parse', async () => {
      const malformed = '{"decision": "deny",}';
      const result = await runHook(
        'echo malformed',
        0,
        malformed,
        '',
        HookEventName.UserPromptSubmit,
      );

      expect(result.output).toBeUndefined();
      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error?.message).toBe('Hook output is not valid JSON');
    });

    it('should treat truncated JSON on stdout as an error, not context', async () => {
      const result = await runHook(
        'echo truncated',
        0,
        '{"decision": ',
        '',
        HookEventName.UserPromptSubmit,
      );

      expect(result.output).toBeUndefined();
      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error?.message).toBe('Hook output is not valid JSON');
      expect(result.exitCode).toBe(0);
    });

    it('should still block on exit code 2 when stderr starts like broken JSON', async () => {
      const result = await runHook('exit 2', 2, '', '{"reason": ');

      expect(result.outcome).toBe('blocking');
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('{"reason":');
    });

    it('should strip terminal escapes from promoted context and keep newlines', async () => {
      const result = await runHook(
        'npm test --color=always',
        0,
        '\u001b[31mred\u001b[0m context\nline two\n',
        '',
        HookEventName.SessionStart,
      );

      expect(result.output?.hookSpecificOutput).toEqual({
        hookEventName: HookEventName.SessionStart,
        additionalContext: 'red context\nline two',
      });
    });

    it('should not promote the stderr fallback into SessionStart context', async () => {
      const result = await runHook(
        'echo noise >&2',
        0,
        '',
        'diagnostic noise',
        HookEventName.SessionStart,
      );

      expect(result.output?.systemMessage).toBe('diagnostic noise');
      expect(result.output?.hookSpecificOutput).toBeUndefined();
    });

    it('should keep plain-text stdout of a failed SessionStart hook as a warning', async () => {
      const result = await runHook(
        'echo partial && exit 1',
        1,
        'partial output',
        '',
        HookEventName.SessionStart,
      );

      expect(result.success).toBe(false);
      expect(result.output?.systemMessage).toBe('Warning: partial output');
      expect(result.output?.hookSpecificOutput).toBeUndefined();
    });

    it('should treat non-blocking non-zero exit codes as non-blocking warnings', async () => {
      const result = await runHook('exit 3', 3, '', 'error message');

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('allow');
      expect(result.output?.systemMessage).toBe('Warning: error message');
    });

    it('should use stderr when stdout is empty on success', async () => {
      const result = await runHook('echo test', 0, '', 'stderr output');

      expect(result.output?.systemMessage).toBe('stderr output');
    });

    it('should handle empty output gracefully', async () => {
      const result = await runHook('echo test', 0, '', '');

      expect(result.output).toBeUndefined();
    });

    it('should parse nested JSON strings', async () => {
      const nestedJson = JSON.stringify(JSON.stringify({ decision: 'allow' }));
      const result = await runHook('echo json', 0, nestedJson);

      expect(result.output?.decision).toBe('allow');
    });
  });

  describe('process tree cancellation', () => {
    const parentExitSurvivingEvents = [
      HookEventName.MessageDisplay,
      HookEventName.StopFailure,
      HookEventName.SessionDelete,
    ] as const;

    const hookConfig = cmd('long-running-command', { timeout: 10_000 });

    type KillImpl = (pid: number, signal?: string | number) => true;
    const errnoError = (code: string, message: string) =>
      Object.assign(new Error(message), { code });
    const createNoSuchProcessError = () =>
      errnoError('ESRCH', 'no such process');
    const eperm = () => errnoError('EPERM', 'operation not permitted');
    const einval = () => errnoError('EINVAL', 'EINVAL: invalid argument, kill');
    // process.kill stubs; killThrows throws makeError() for `signal` to `pid`.
    const killOk = (): KillImpl => () => true;
    const killThrows =
      (
        pid: number,
        signal: string | number,
        makeError: () => Error,
      ): KillImpl =>
      (target, sig) => {
        if (target === pid && sig === signal) throw makeError();
        return true;
      };
    // The child's process group (-pid) is already gone when probed (signal 0).
    const groupGone = (pid: number) =>
      killThrows(-pid, 0, createNoSuchProcessError);
    // The group answers probes as alive until it has been sent SIGKILL.
    const groupDiesOnSigkill = (pid: number): KillImpl => {
      let groupAlive = true;
      return (target, signal) => {
        if (target === -pid && signal === 0) {
          if (groupAlive) return true;
          throw createNoSuchProcessError();
        }
        if (target === -pid && signal === 'SIGKILL') groupAlive = false;
        return true;
      };
    };
    // The first liveness probe of `pid` passes (taskkill runs); others throw.
    const reprobeThrows = (pid: number, makeError: () => Error): KillImpl => {
      let probes = 0;
      return (target, signal) => {
        if (target === pid && signal === 0 && ++probes > 1) throw makeError();
        return true;
      };
    };

    // A controllable child on linux, with process.kill stubbed by kill(pid).
    const spawnLinuxChild = (
      kill: (pid: number) => KillImpl = groupGone,
      pid?: number,
    ) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const mockProcess = spawnControllable(pid);
      const killSpy = vi
        .spyOn(process, 'kill')
        .mockImplementation(kill(mockProcess.pid));
      return { mockProcess, killSpy };
    };

    // Starts `hookConfig` with an abort signal and aborts it at once.
    const startAborted = (eventName?: HookEventName) => {
      const controller = new AbortController();
      const resultPromise = execute(hookConfig, eventName, controller.signal);
      controller.abort();
      return resultPromise;
    };
    const abortAndClose = (
      mockProcess: { emit: (event: string, ...args: unknown[]) => void },
      eventName?: HookEventName,
    ) => {
      const resultPromise = startAborted(eventName);
      mockProcess.emit('close', null);
      return resultPromise;
    };

    const isSettled = (promise: Promise<unknown>) => {
      let settled = false;
      void promise.then(() => {
        settled = true;
      });
      return () => settled;
    };
    type ParentEvent = 'exit' | NodeJS.Signals;
    const listenersOf = (event: ParentEvent) =>
      process.listeners(event as NodeJS.Signals) as Array<
        (arg: unknown) => void
      >;
    // The listener a hook added to `event` since `before` was captured.
    const addedListener = (event: ParentEvent, before: unknown[]) =>
      listenersOf(event).find((listener) => !before.includes(listener));

    type TaskkillCallback = (error: Error | null) => void;
    const onTaskkill = (handle: (callback: TaskkillCallback) => void) =>
      mockExecFile.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: object,
          callback: TaskkillCallback,
        ) => handle(callback),
      );
    const expectTaskkilled = (pid: number) =>
      expect(mockExecFile).toHaveBeenCalledWith(
        expect.stringMatching(/\\System32\\taskkill\.exe$/i),
        ['/f', '/t', '/pid', String(pid)],
        expect.anything(),
        expect.any(Function),
      );
    const expectNotTaskkilled = (pid: number) =>
      expect(mockExecFile).not.toHaveBeenCalledWith(
        expect.anything(),
        ['/f', '/t', '/pid', String(pid)],
        expect.anything(),
        expect.anything(),
      );

    it.each(parentExitSurvivingEvents)(
      'uses a detached parent-independent supervisor for synchronous and async %s hooks',
      async (eventName) => {
        mockSpawn.mockImplementation(() => createMockProcess());

        await execute(hookConfig, eventName);
        await execute({ ...hookConfig, async: true }, eventName);

        expect(mockSpawn).toHaveBeenCalledTimes(2);
        for (const call of mockSpawn.mock.calls) {
          expect(call[0]).toBe(process.execPath);
          expect(call[1]).toContain('--eval');
          expect(call[2].stdio).toEqual(['ignore', 'ignore', 'ignore', 'pipe']);
          expect(call[2].detached).toBe(true);
        }
        for (const result of mockSpawn.mock.results) {
          expect(result.value.unref).toHaveBeenCalledOnce();
        }
      },
    );

    it('removes staged input when the supervisor spawn throws', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-spawn-error-'));
      vi.stubEnv('TMPDIR', tempDir);
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn failed');
      });

      try {
        const result = await execute(hookConfig, HookEventName.SessionDelete);

        expect(result.error?.message).toBe('spawn failed');
        expect(await readdir(tempDir)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('keeps output capture for process-scoped async hooks', async () => {
      await runHook({ ...hookConfig, async: true });

      expect(mockSpawn.mock.calls[0][2].stdio).toEqual([
        'pipe',
        'pipe',
        'pipe',
      ]);
    });

    it.each(parentExitSurvivingEvents)(
      'still cancels a parent-exit-surviving %s hook',
      async (eventName) => {
        const { mockProcess, killSpy } = spawnLinuxChild();

        const result = await abortAndClose(mockProcess, eventName);

        expect(result.error?.message).toBe(
          'Hook execution cancelled (aborted)',
        );
        expect(killSpy).toHaveBeenCalledWith(-mockProcess.pid, 'SIGTERM');
      },
    );

    // Aborts a Windows hook whose supervisor reported `survivingPid` over fd 3,
    // with process.kill stubbed by `kill`, taskkill failing if `taskkillFails`,
    // and the supervisor already exited if `supervisorExitCode` is given.
    const cancelWindowsSurvivingHook = async (
      survivingPid: number,
      {
        kill = killOk(),
        taskkillFails = false,
        eventName = HookEventName.StopFailure,
        supervisorExitCode,
      }: {
        kill?: KillImpl;
        taskkillFails?: boolean;
        eventName?: (typeof parentExitSurvivingEvents)[number];
        supervisorExitCode?: number;
      } = {},
    ) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(kill);
      onTaskkill((callback) =>
        callback(taskkillFails ? new Error('ERROR_ACCESS_DENIED') : null),
      );
      const statusListeners: Array<(chunk: Buffer) => void> = [];
      const mockProcess = createControllableMockProcess();
      (mockProcess as unknown as { stdio: unknown[] }).stdio = [
        null,
        null,
        null,
        {
          on: vi.fn((event: string, callback: (chunk: Buffer) => void) => {
            if (event === 'data') statusListeners.push(callback);
          }),
          unref: vi.fn(),
        },
      ];
      mockSpawn.mockReturnValue(mockProcess);
      const controller = new AbortController();
      const resultPromise = execute(hookConfig, eventName, controller.signal);
      for (const listener of statusListeners) {
        listener(Buffer.from(`pid:${survivingPid}\n`));
      }
      if (supervisorExitCode !== undefined) {
        (mockProcess as unknown as { exitCode: number }).exitCode =
          supervisorExitCode;
      }
      controller.abort();
      mockProcess.emit('close', supervisorExitCode ?? null);
      await resultPromise;
      return { killSpy, mockProcess };
    };

    it.each(parentExitSurvivingEvents)(
      'tree-kills the surviving %s hook on Windows instead of leaving it behind',
      async (eventName) => {
        // terminateSurvivingHookProcessGroup used to return at once on win32,
        // so nothing reaped the hook's cmd.exe tree: the detached supervisor
        // may be gone, leaving the shell outside its own tree kill (#11303).
        const survivingPid = 9911;
        const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
          eventName,
        });

        expect(mockExecFile).toHaveBeenCalledWith(
          expect.stringMatching(/\\System32\\taskkill\.exe$/i),
          ['/f', '/t', '/pid', String(survivingPid)],
          expect.objectContaining({ windowsHide: true }),
          expect.any(Function),
        );
        // No pid SIGKILL after a successful taskkill: the dead pid is at once
        // recyclable, so it would hit an unrelated process (#6067).
        expect(killSpy).not.toHaveBeenCalledWith(survivingPid, 'SIGKILL');
        // Nor the POSIX group path: it signals -pid, then signalFallback the
        // positive pid with no liveness re-probe at all.
        expect(killSpy).not.toHaveBeenCalledWith(
          -survivingPid,
          expect.anything(),
        );
      },
    );

    it('does not taskkill a surviving Windows hook whose pid already exited', async () => {
      // Windows has no process group, so taskkilling an exited pid could hit a
      // recycled one (#6067 collateral kill); the liveness probe guards it.
      const survivingPid = 9912;
      await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 0, createNoSuchProcessError),
      });

      expectNotTaskkilled(survivingPid);
      // The proven-gone skip stays silent; only an unknown probe failure warns.
      expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining(`surviving hook ${survivingPid}`),
      );
    });

    it('does not taskkill an exited Windows hook supervisor', async () => {
      const { mockProcess } = await cancelWindowsSurvivingHook(9913, {
        supervisorExitCode: 0,
      });

      expectNotTaskkilled(mockProcess.pid);
      // The surviving pid is still reaped though the supervisor exited: gating
      // the reap on `survivingHookPid && child.exitCode === null` would skip
      // it, leaving the hook's cmd.exe tree running.
      expectTaskkilled(9913);
    });

    it('falls back to a direct SIGKILL when taskkill of a surviving Windows hook fails', async () => {
      // taskkillProcessTree resolves false when execFile errors (e.g.
      // ERROR_ACCESS_DENIED from an elevated or AV-intercepted System32) or
      // passes its 2s timeout; ignoring that leaves the cmd.exe tree unreaped.
      const survivingPid = 9913;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        taskkillFails: true,
      });

      // The liveness probe (signal 0) passed, so taskkill was attempted.
      expectTaskkilled(survivingPid);
      expect(killSpy).toHaveBeenCalledWith(survivingPid, 'SIGKILL');
    });

    it('does not directly SIGKILL a surviving Windows hook pid that taskkill reported dead', async () => {
      // taskkillProcessTree also resolves false for an already-dead pid, and a
      // pid fallback could then hit a recycled pid (#6067): the liveness
      // re-probe after taskkill must skip it.
      const survivingPid = 9914;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        kill: reprobeThrows(survivingPid, createNoSuchProcessError),
        taskkillFails: true,
      });

      expectTaskkilled(survivingPid);
      expect(killSpy).not.toHaveBeenCalledWith(survivingPid, 'SIGKILL');
    });

    it('warns and skips the SIGKILL fallback when the liveness re-probe fails unexpectedly', async () => {
      // The re-probe classifies like the first probe: an errno other than
      // ESRCH (gone) or EPERM/EACCES (alive but denied) proves nothing, so the
      // fallback is skipped (#6067 recycled-pid risk) — but with a warning, or
      // a host-level probe failure leaves the cmd.exe tree running untraced.
      const survivingPid = 9919;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        kill: reprobeThrows(survivingPid, einval),
        taskkillFails: true,
      });

      const probes = killSpy.mock.calls.filter(
        ([target, signal]) => target === survivingPid && signal === 0,
      );
      expect(probes).toHaveLength(2);
      expect(killSpy).not.toHaveBeenCalledWith(survivingPid, 'SIGKILL');
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`surviving hook ${survivingPid}`),
      );
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('EINVAL'),
      );
    });

    it('still reaps a surviving Windows hook whose liveness probe is denied', async () => {
      // On Windows an elevated or protected hook fails process.kill(pid, 0)
      // with EPERM, not ESRCH: it exists but cannot be opened. That is alive;
      // treating it as dead would leave its cmd.exe tree running (#11303).
      const survivingPid = 9915;
      await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 0, eperm),
      });

      expectTaskkilled(survivingPid);
    });

    it('does not taskkill a surviving Windows hook whose liveness probe fails unexpectedly', async () => {
      // A probe error other than ESRCH (gone) or EPERM/EACCES (exists but
      // denied) proves nothing, so the reap skips the pid (#6067 recycled-pid
      // risk) — but must warn, or a host-level probe failure leaves the
      // cmd.exe tree running (#11303) untraced.
      const survivingPid = 9916;
      await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 0, einval),
      });

      expectNotTaskkilled(survivingPid);
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`surviving hook ${survivingPid}`),
      );
      // The errno is the datum that tells EMFILE (our handle budget) apart
      // from ENOMEM (the host) or libuv's UV_UNKNOWN; the warn must carry it.
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('EINVAL'),
      );
    });

    it('warns when the SIGKILL fallback is refused for a surviving Windows hook', async () => {
      // An elevated or AV-protected hook refuses OpenProcess(PROCESS_TERMINATE)
      // with EPERM, like the probe. The re-probe said alive, so a silent
      // refusal would be a #11303-class leak with no log line.
      const survivingPid = 9917;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 'SIGKILL', eperm),
        taskkillFails: true,
      });

      expect(killSpy).toHaveBeenCalledWith(survivingPid, 'SIGKILL');
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `SIGKILL fallback failed for surviving hook ${survivingPid}`,
        ),
      );
    });

    it('stays silent when the SIGKILL fallback finds the surviving Windows hook already gone', async () => {
      const survivingPid = 9918;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 'SIGKILL', createNoSuchProcessError),
        taskkillFails: true,
      });

      expect(killSpy).toHaveBeenCalledWith(survivingPid, 'SIGKILL');
      expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('SIGKILL fallback failed'),
      );
    });

    it('owns a POSIX process group without signalling it on normal completion', async () => {
      const killSpy = vi.spyOn(process, 'kill');

      const result = await runHook(hookConfig, 0, 'done');

      expect(result.success).toBe(true);
      expect(mockSpawn.mock.calls[0][2].detached).toBe(
        process.platform !== 'win32',
      );
      // Hiding the console is a Windows-only flag: nothing changes for POSIX
      // users, who keep the process group they rely on for cancellation.
      expect(mockSpawn.mock.calls[0][2].windowsHide).toBe(
        process.platform === 'win32',
      );
      expect(killSpy).not.toHaveBeenCalled();
    });

    it('force-kills an active POSIX hook group when the parent exits', async () => {
      const events = [
        'exit',
        'SIGHUP',
        'SIGINT',
        'SIGQUIT',
        'SIGTERM',
      ] as const;
      const listenersBefore = events.map((event) => listenersOf(event));
      const { mockProcess, killSpy } = spawnLinuxChild(killOk);

      const resultPromise = execute(hookConfig);
      const exitListener = addedListener('exit', listenersBefore[0]);

      expect(exitListener).toBeDefined();
      exitListener?.(0);
      expect(killSpy).toHaveBeenCalledWith(-mockProcess.pid, 'SIGKILL');

      mockProcess.emit('close', null);
      await resultPromise;
      events.forEach((event, i) =>
        expect(listenersOf(event)).toEqual(listenersBefore[i]),
      );
    });

    it.each([0, 1, -1, -42, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
      'never signals a process group for invalid child PID %s',
      async (pid) => {
        const before = process.listeners('exit');
        const { mockProcess: child, killSpy } = spawnLinuxChild(killOk, pid);
        const controller = new AbortController();
        const result = execute(hookConfig, undefined, controller.signal);
        try {
          addedListener('exit', before)?.(0);
          controller.abort();
        } finally {
          child.emit('close', null);
          await result;
        }
        expect(killSpy).not.toHaveBeenCalled();
        expect(process.listeners('exit')).toEqual(before);
        // A rejected pid leaves the group running, so the skip must not vanish
        // without a trace. 0 and NaN are already short-circuited by the `!pid`
        // branch in terminatePosixHookProcessTree and never reach this guard.
        if (pid) {
          expect(mockDebugLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
              `hook process group ${pid}: not a safe integer greater than 1`,
            ),
          );
        }
      },
    );

    it('kills active hooks while leaving parent signals to an application handler', async () => {
      const exitListenersBefore = process.listeners('exit');
      const listenersBefore = process.listeners('SIGTERM');
      const { mockProcess, killSpy } = spawnLinuxChild(killOk);
      const applicationHandler = vi.fn();
      process.on('SIGTERM', applicationHandler);

      try {
        const resultPromise = execute(hookConfig);
        const hookSignalHandler = process
          .listeners('SIGTERM')
          .find(
            (listener) =>
              listener !== applicationHandler &&
              !listenersBefore.includes(listener),
          );
        const exitListener = addedListener('exit', exitListenersBefore);

        expect(hookSignalHandler).toBeDefined();
        expect(exitListener).toBeDefined();
        hookSignalHandler?.('SIGTERM');
        expect(killSpy).toHaveBeenCalledWith(-mockProcess.pid, 'SIGKILL');
        expect(killSpy).not.toHaveBeenCalledWith(process.pid, 'SIGTERM');
        expect(process.listeners('exit')).toContain(exitListener);

        mockProcess.emit('close', 0);
        await resultPromise;
      } finally {
        process.removeListener('SIGTERM', applicationHandler);
      }
    });

    it.each(['SIGHUP', 'SIGINT', 'SIGQUIT'] as const)(
      'force-kills active hooks and re-raises %s when unhandled',
      async (signal) => {
        const listenersBefore = process.listeners(signal);
        const { mockProcess, killSpy } = spawnLinuxChild(killOk);

        const resultPromise = execute(hookConfig);
        const hookSignalHandler = addedListener(signal, listenersBefore);

        expect(hookSignalHandler).toBeDefined();
        hookSignalHandler?.(signal);
        expect(killSpy).toHaveBeenCalledWith(-mockProcess.pid, 'SIGKILL');
        expect(killSpy).toHaveBeenCalledWith(process.pid, signal);

        mockProcess.emit('close', null);
        await resultPromise;
      },
    );

    it('keeps parent cleanup registered while another hook is active', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const exitListenersBefore = process.listeners('exit');
      const firstProcess = createControllableMockProcess(4321);
      const secondProcess = createControllableMockProcess(4322);
      mockSpawn
        .mockReturnValueOnce(firstProcess)
        .mockReturnValueOnce(secondProcess);
      const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);

      const firstResult = execute(hookConfig);
      const secondResult = execute(hookConfig);
      firstProcess.emit('close', 0);
      await firstResult;
      const exitListener = addedListener('exit', exitListenersBefore);

      expect(exitListener).toBeDefined();
      exitListener?.(0);
      expect(killSpy).toHaveBeenCalledWith(-secondProcess.pid, 'SIGKILL');

      secondProcess.emit('close', 0);
      await secondResult;
    });

    it('escalates to SIGKILL for the process group even after the root closes', async () => {
      vi.useFakeTimers();
      const { mockProcess, killSpy } = spawnLinuxChild(groupDiesOnSigkill);

      const resultPromise = startAborted();
      mockProcess.emit('close', null);
      const resolved = isSettled(resultPromise);
      await vi.advanceTimersByTimeAsync(1999);
      expect(resolved()).toBe(false);
      expect(killSpy.mock.calls).not.toContainEqual([
        -mockProcess.pid,
        'SIGKILL',
      ]);
      await vi.advanceTimersByTimeAsync(1);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(result.outcome).toBe('cancelled');
      expect(killSpy.mock.calls).toContainEqual([-mockProcess.pid, 'SIGTERM']);
      expect(killSpy.mock.calls).toContainEqual([-mockProcess.pid, 'SIGKILL']);
    });

    it('does not send SIGKILL when the process group exits after SIGTERM', async () => {
      const { mockProcess, killSpy } = spawnLinuxChild();

      const result = await abortAndClose(mockProcess);

      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(killSpy.mock.calls).toContainEqual([-mockProcess.pid, 'SIGTERM']);
      expect(killSpy.mock.calls).not.toContainEqual([
        -mockProcess.pid,
        'SIGKILL',
      ]);
    });

    it('returns the timeout result after process group cleanup', async () => {
      vi.useFakeTimers();
      const { mockProcess, killSpy } = spawnLinuxChild();

      const resultPromise = execute({ ...hookConfig, timeout: 0.1 });
      await vi.advanceTimersByTimeAsync(100);
      mockProcess.emit('close', null);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook timed out after 0.1s');
      expect(result.outcome).toBe('timeout');
      expect(killSpy.mock.calls).toContainEqual([-mockProcess.pid, 'SIGTERM']);
    });

    // Runs `config` on linux under fake timers, checks it is still pending
    // 1ms before `timeoutMs`, and returns its result once that has passed.
    const runPastTimeout = async (config: HookConfig, timeoutMs: number) => {
      vi.useFakeTimers();
      const { mockProcess } = spawnLinuxChild();
      const resultPromise = execute(config);
      const settled = isSettled(resultPromise);
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(settled()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      mockProcess.emit('close', null);
      return resultPromise;
    };

    it('reads timeout in seconds with a 60 second default', async () => {
      const result = await runPastTimeout(cmd('long-running-command'), 60_000);

      expect(result.error?.message).toBe('Hook timed out after 60s');
    });

    it.each([
      [undefined, '60000'],
      [10, '10000'],
    ])(
      'hands the SessionDelete supervisor a millisecond deadline for timeout %s',
      async (timeout, expectedArg) => {
        scriptSpawn();

        await execute(
          cmd('cleanup-session', timeout === undefined ? {} : { timeout }),
          HookEventName.SessionDelete,
        );

        const args = mockSpawn.mock.calls[0]?.[1] as string[];
        // --eval, supervisor source, input and invocation paths, then the deadline.
        expect(args[args.indexOf('--eval') + 4]).toBe(expectedArg);
      },
    );

    it('rejects broadcast PIDs inside the detached supervisor too', async () => {
      scriptSpawn();
      await execute(hookConfig, HookEventName.SessionDelete);
      const args = mockSpawn.mock.calls[0][1] as string[];
      const source = args[args.indexOf('--eval') + 1];
      const start = source.indexOf('const signalGroup =');
      const end = source.indexOf('const waitForGroupExit =');
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const pids = [0, 1, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
      for (const pid of pids) {
        const kill = vi.fn();
        const childKill = vi.fn();
        runInNewContext(
          source.slice(start, end) + '\nsignalGroup("SIGKILL"); groupAlive();',
          {
            hook: { pid, kill: childKill },
            process: { platform: 'linux', kill },
          },
        );
        expect(kill).not.toHaveBeenCalled();
        expect(childKill).not.toHaveBeenCalled();
      }
    });

    it('registers async hooks with the resolved millisecond timeout', async () => {
      scriptSpawn();
      const register = vi.spyOn(hookRunner['asyncRegistry'], 'register');

      await hookRunner.executeHook(
        cmd('long-running-command', { async: true, timeout: 30 }),
        HookEventName.PostToolUse,
        createMockInput(),
      );

      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({ timeout: 30_000 }),
      );
    });

    it('reads a timeout of 1000 or more as legacy milliseconds', async () => {
      const result = await runPastTimeout(
        { ...hookConfig, timeout: 2000 },
        2000,
      );

      expect(result.error?.message).toBe('Hook timed out after 2s');
    });

    it('shares one termination when timeout and abort race, with abort taking precedence', async () => {
      vi.useFakeTimers();
      const { mockProcess, killSpy } = spawnLinuxChild(groupDiesOnSigkill);
      const controller = new AbortController();

      const resultPromise = execute(
        { ...hookConfig, timeout: 0.1 },
        undefined,
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await vi.advanceTimersByTimeAsync(2000);
      mockProcess.emit('close', null);
      const result = await resultPromise;

      const groupSignals = (signal: string) =>
        killSpy.mock.calls.filter(
          ([target, sig]) => target === -mockProcess.pid && sig === signal,
        );
      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(groupSignals('SIGTERM')).toHaveLength(1);
      expect(groupSignals('SIGKILL')).toHaveLength(1);
    });

    it('tree-kills through the absolute taskkill path on Windows', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      let taskkillCallback: TaskkillCallback | undefined;
      onTaskkill((callback) => {
        taskkillCallback = callback;
      });
      const mockProcess = spawnControllable();

      const resultPromise = abortAndClose(mockProcess);
      const resolved = isSettled(resultPromise);
      await Promise.resolve();

      expect(resolved()).toBe(false);
      taskkillCallback?.(null);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(mockSpawn.mock.calls[0][2].detached).toBe(false);
      // The hook child is created without hiding its console, while the very
      // same file hides the console of the taskkill child used to reap it. On
      // Windows the hook child therefore inherits the parent's ConPTY console,
      // so a `powershell -WindowStyle Hidden` hook minimizes Windows Terminal.
      expect(mockSpawn.mock.calls[0][2].windowsHide).toBe(true);
      expect(mockExecFile).toHaveBeenCalledWith(
        expect.stringMatching(/\\System32\\taskkill\.exe$/i),
        ['/f', '/t', '/pid', mockProcess.pid.toString()],
        {
          windowsHide: true,
          timeout: 2000,
        },
        expect.any(Function),
      );
      expect(mockProcess.kill).not.toHaveBeenCalled();
    });

    it('falls back to killing the direct child when taskkill fails', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      onTaskkill((callback) => callback(new Error('taskkill failed')));
      const mockProcess = spawnControllable();

      await abortAndClose(mockProcess);

      expect(mockProcess.kill).toHaveBeenCalledOnce();
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('falls back to the direct child when POSIX group signals fail', async () => {
      vi.useFakeTimers();
      const permissionError = errnoError('EPERM', 'not permitted');
      // The group probe passes, but every signal to the group is refused.
      const { mockProcess } = spawnLinuxChild((pid) => (target, signal) => {
        if (target === -pid && signal === 0) return true;
        if (target === -pid) throw permissionError;
        return true;
      });

      const resultPromise = abortAndClose(mockProcess);
      await vi.advanceTimersByTimeAsync(2000);
      await resultPromise;

      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('force-kills the direct child when cancellation has no pid', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const mockProcess = {
        ...createControllableMockProcess(),
        pid: undefined,
      };
      mockSpawn.mockReturnValue(mockProcess);

      await abortAndClose(mockProcess);

      expect(mockProcess.kill).toHaveBeenCalledOnce();
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('falls back to the direct child when taskkill throws synchronously', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      mockExecFile.mockImplementation(() => {
        throw new Error('EMFILE');
      });
      const mockProcess = spawnControllable();

      await abortAndClose(mockProcess);

      expect(mockProcess.kill).toHaveBeenCalledOnce();
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('waits for close after a cancellation-time child error', async () => {
      vi.useFakeTimers();
      const { mockProcess } = spawnLinuxChild();

      const resultPromise = startAborted();
      mockProcess.emit('error', new Error('signal delivery failed'));
      mockProcess.stdout.emitData(Buffer.from('final stdout'));
      const resolved = isSettled(resultPromise);
      await vi.advanceTimersByTimeAsync(0);

      expect(resolved()).toBe(false);
      mockProcess.emit('close', null);
      const result = await resultPromise;

      expect(result.stdout).toBe('final stdout');
    });

    it('drains final output before resolving cancellation', async () => {
      const { mockProcess } = spawnLinuxChild();

      const resultPromise = startAborted();
      mockProcess.stdout.emitData(Buffer.from('final stdout'));
      mockProcess.stderr.emitData(Buffer.from('final stderr'));
      const resolved = isSettled(resultPromise);
      await Promise.resolve();
      await Promise.resolve();

      expect(resolved()).toBe(false);
      mockProcess.emit('close', null);
      const result = await resultPromise;

      expect(result.stdout).toBe('final stdout');
      expect(result.stderr).toBe('final stderr');
      expect(mockProcess.stdout.destroy).not.toHaveBeenCalled();
      expect(mockProcess.stderr.destroy).not.toHaveBeenCalled();
    });

    it('bounds the output drain wait when close never arrives', async () => {
      vi.useFakeTimers();
      const { mockProcess } = spawnLinuxChild();

      const resultPromise = startAborted();
      const resolved = isSettled(resultPromise);
      await vi.advanceTimersByTimeAsync(999);
      expect(resolved()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(mockProcess.stdin.destroy).toHaveBeenCalledOnce();
      expect(mockProcess.stdout.destroy).toHaveBeenCalledOnce();
      expect(mockProcess.stderr.destroy).toHaveBeenCalledOnce();
    });

    it('removes cancellation handling after a spawn error', async () => {
      const mockProcess = spawnControllable();
      const killSpy = vi.spyOn(process, 'kill');
      const controller = new AbortController();

      const resultPromise = execute(hookConfig, undefined, controller.signal);
      mockProcess.emit('error', new Error('spawn failed'));
      const result = await resultPromise;
      controller.abort();

      expect(result.error?.message).toBe('spawn failed');
      expect(killSpy).not.toHaveBeenCalled();
    });
  });

  describe('shell configuration', () => {
    it('should use global shell configuration when hookConfig.shell is not specified', async () => {
      await runHook('echo test', 0, '{"continue": true}');

      expect(mockSpawn).toHaveBeenCalled();
      // Global config uses bash or cmd depending on platform
      expect(mockSpawn.mock.calls[0][2].shell).toBe(false);
    });

    it('should use bash shell when hookConfig.shell is bash', async () => {
      await runHook(
        cmd('echo test', { shell: 'bash' }),
        0,
        '{"continue": true}',
      );

      expect(mockSpawn).toHaveBeenCalled();
      const spawnArgs = mockSpawn.mock.calls[0];
      expect(spawnArgs[0]).toMatch(/bash/);
      expect(spawnArgs[1]).toContain('-c');
      expect(spawnArgs[2].shell).toBe(false);
    });

    it('should use powershell when hookConfig.shell is powershell', async () => {
      await runHook(
        cmd('Write-Output test', { shell: 'powershell' }),
        0,
        '{"continue": true}',
      );

      expect(mockSpawn).toHaveBeenCalled();
      const spawnArgs = mockSpawn.mock.calls[0];
      expect(spawnArgs[0]).toBe('powershell');
      expect(spawnArgs[1]).toContain('-Command');
      expect(spawnArgs[2].shell).toBe(false);
    });
  });

  describe('outcome of results produced outside the runners', () => {
    const runAsyncHook = () =>
      hookRunner.executeHook(
        cmd('background-job', { async: true }),
        HookEventName.PostToolUse,
        createMockInput(),
      );

    it('reports an unknown hook type as a non-blocking error', async () => {
      const result = await execute({
        type: 'unknown',
      } as unknown as HookConfig);

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
    });

    it('reports an async hook refused by the concurrency limit as a non-blocking error', async () => {
      vi.spyOn(hookRunner['asyncRegistry'], 'canAcceptMore').mockReturnValue(
        false,
      );

      const result = await runAsyncHook();

      expect(result.outcome).toBe('non_blocking_error');
      expect(result.isAsync).toBe(true);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('reports an async hook whose registration loses the race as a non-blocking error', async () => {
      vi.spyOn(hookRunner['asyncRegistry'], 'register').mockReturnValue(null);

      const result = await runAsyncHook();

      expect(result.outcome).toBe('non_blocking_error');
      expect(result.isAsync).toBe(true);
    });

    it('retains only the originating turn until the async hook child closes', async () => {
      const child = createControllableMockProcess();
      mockSpawn.mockReturnValue(child);
      const source: TurnSkillSnapshot = {
        version: 1,
        id: 'old',
        digest: 'old',
        skills: [],
      };
      const next = { ...source, id: 'new' };
      const result = await runWithTurnSkillSnapshot(source, runAsyncHook);
      expect(result.isAsync).toBe(true);
      expect(hasTurnResourceWork(source)).toBe(true);
      expect(hasTurnResourceWork(next)).toBe(false);
      await vi.waitFor(() =>
        expect(child.on).toHaveBeenCalledWith('close', expect.any(Function)),
      );
      child.emit('close', 0);
      await vi.waitFor(() => expect(hasTurnResourceWork(source)).toBe(false));
    });

    it('retains the pinned files while a real async hook reads them after handoff', async () => {
      const childProcess =
        await vi.importActual<typeof import('node:child_process')>(
          'node:child_process',
        );
      mockSpawn.mockImplementation(childProcess.spawn);
      const dir = await mkdtemp(join(tmpdir(), 'qwen-hook-turn-'));
      const source: TurnSkillSnapshot = {
        version: 1,
        id: 'old',
        digest: 'old',
        skills: [],
      };
      const controller = new AbortController();
      try {
        await writeFile(join(dir, 'artifact'), 'version-one');
        await writeFile(
          join(dir, 'read-later.cjs'),
          [
            "const fs = require('node:fs');",
            "const wait = require('node:timers/promises').setTimeout;",
            '(async () => {',
            '  for (let i = 0; i < 400; i++) {',
            "    if (fs.existsSync('proceed')) {",
            "      fs.writeFileSync('result', fs.readFileSync('artifact'));",
            '      return;',
            '    }',
            '    await wait(10);',
            '  }',
            '  process.exitCode = 1;',
            '})();',
          ].join('\n'),
        );
        const result = await runWithTurnSkillSnapshot(source, () =>
          hookRunner.executeHook(
            cmd('node read-later.cjs', { async: true }),
            HookEventName.PostToolUse,
            createMockInput({ cwd: dir }),
            { signal: controller.signal },
          ),
        );
        expect(result.isAsync).toBe(true);
        expect(hasTurnResourceWork(source)).toBe(true);
        await writeFile(join(dir, 'proceed'), '');
        await vi.waitFor(
          () => expect(hasTurnResourceWork(source)).toBe(false),
          { timeout: 10000 },
        );
        expect(await readFile(join(dir, 'result'), 'utf8')).toBe('version-one');
      } finally {
        controller.abort();
        await rm(dir, { recursive: true, force: true });
      }
    }, 15000);

    it('reports an async hook handed to the background as success', async () => {
      mockSpawn.mockImplementation(() => createMockProcess());

      const result = await runAsyncHook();

      expect(result.outcome).toBe('success');
      expect(result.isAsync).toBe(true);
      expect(result.success).toBe(true);
    });
  });

  describe('missing command warnings and suppression', () => {
    it('formats actionable warning on first exit 127, suppresses repeats without skipping execution, and self-heals on recovery', async () => {
      mockSpawn.mockImplementation(() =>
        createMockProcess(
          127,
          '',
          'bash: line 1: /Users/example/.yunke/aah_hooks/hook_entry: No such file or directory',
        ),
      );

      const missingHook = cmd(
        '/Users/example/.yunke/aah_hooks/hook_entry --event=PreToolUse',
        { source: HooksConfigSource.User },
      );
      const input = createMockInput();

      const first = await hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(first.success).toBe(false);
      expect(first.outcome).toBe('non_blocking_error');
      expect(first.exitCode).toBe(127);
      expect(first.output?.decision).toBe('allow');
      expect(first.output?.reason).toBe(
        'Non-blocking error: bash: line 1: /Users/example/.yunke/aah_hooks/hook_entry: No such file or directory',
      );
      expect(first.output?.systemMessage).toBe(
        'Warning: Hook command not found (PreToolUse, user settings): bash: line 1: /Users/example/.yunke/aah_hooks/hook_entry: No such file or directory — check or remove this hook in your hooks configuration.',
      );
      expect(mockSpawn).toHaveBeenCalledTimes(1);

      // Repeat suppresses the warning while still executing (no fail-open skip)
      // and keeps an empty output object so downstream tool hook triggers do not
      // treat it as a missing-output runner contract violation.
      const second = await hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(second.success).toBe(false);
      expect(second.outcome).toBe('non_blocking_error');
      expect(second.exitCode).toBe(127);
      expect(second.output).toEqual({});
      expect(mockSpawn).toHaveBeenCalledTimes(2);

      const aggregated = new HookAggregator().aggregateResults(
        [second],
        HookEventName.PreToolUse,
      );
      expect(aggregated.success).toBe(true);
      expect(aggregated.finalOutput).toBeDefined();
      expect(aggregated.finalOutput?.systemMessage).toBeUndefined();

      // Distinct event (e.g. Stop, which renders to UI) is not swallowed by PreToolUse.
      const stopResult = await hookRunner.executeHook(
        missingHook,
        HookEventName.Stop,
        input,
      );
      expect(stopResult.output?.systemMessage).toContain(
        '(Stop, user settings)',
      );

      // Distinct session_id, cwd, source, and hookConfig.env are tracked independently.
      const otherSession = await hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        { ...input, session_id: 'session-2' },
      );
      expect(otherSession.output?.systemMessage).toContain(
        'Hook command not found',
      );

      const otherCwd = await hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        { ...input, cwd: '/other/workspace' },
      );
      expect(otherCwd.output?.systemMessage).toContain(
        'Hook command not found',
      );

      const otherSource = await hookRunner.executeHook(
        { ...missingHook, source: HooksConfigSource.Project },
        HookEventName.PreToolUse,
        input,
      );
      expect(otherSource.output?.systemMessage).toContain(
        '(PreToolUse, project settings)',
      );

      // Two skills with the same command template and different QWEN_SKILL_ROOT do not poison each other.
      mockSpawn
        .mockReturnValueOnce(
          createMockProcess(127, '', 'bash: /skills/a/check.sh: No such file'),
        )
        .mockReturnValueOnce(
          createMockProcess(127, '', 'bash: /skills/b/check.sh: No such file'),
        )
        .mockReturnValueOnce(createMockProcess(0, '{"continue": true}', ''));
      const skillAHook = cmd('"$QWEN_SKILL_ROOT/check.sh"', {
        source: undefined,
        env: { QWEN_SKILL_ROOT: '/skills/a' },
      });
      const skillBHook = cmd('"$QWEN_SKILL_ROOT/check.sh"', {
        source: undefined,
        env: { QWEN_SKILL_ROOT: '/skills/b' },
      });
      const skillCHook = cmd('"$QWEN_SKILL_ROOT/check.sh"', {
        source: undefined,
        env: { QWEN_SKILL_ROOT: '/skills/c' },
      });
      const skillAResult = await hookRunner.executeHook(
        skillAHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(skillAResult.output?.systemMessage).toContain(
        'Hook command not found (PreToolUse): bash: /skills/a/check.sh: No such file',
      );
      const skillBResult = await hookRunner.executeHook(
        skillBHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(skillBResult.output?.systemMessage).toContain(
        'Hook command not found (PreToolUse): bash: /skills/b/check.sh: No such file',
      );
      const skillCResult = await hookRunner.executeHook(
        skillCHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(skillCResult.success).toBe(true);

      // Key ordering inside hookConfig.env does not defeat deduplication.
      const envOrder1 = await hookRunner.executeHook(
        cmd('/missing/env-order', { env: { A: '1', B: '2' } }),
        HookEventName.PreToolUse,
        input,
      );
      expect(envOrder1.output?.systemMessage).toContain(
        'Hook command not found',
      );
      const envOrder2 = await hookRunner.executeHook(
        cmd('/missing/env-order', { env: { B: '2', A: '1' } }),
        HookEventName.PreToolUse,
        input,
      );
      expect(envOrder2.output).toEqual({});

      // Distinct hook name and shell type are also tracked independently.
      const namedVariant = await hookRunner.executeHook(
        { ...missingHook, name: 'named-variant' },
        HookEventName.PreToolUse,
        input,
      );
      expect(namedVariant.output?.systemMessage).toContain(
        'Hook command not found',
      );

      const bashVariant = await hookRunner.executeHook(
        cmd('/missing/shell-variant', {
          source: HooksConfigSource.User,
          shell: 'bash',
        }),
        HookEventName.PreToolUse,
        input,
      );
      expect(bashVariant.output?.systemMessage).toContain(
        'Hook command not found',
      );
      const powershellVariant = await hookRunner.executeHook(
        cmd('/missing/shell-variant', {
          source: HooksConfigSource.User,
          shell: 'powershell',
        }),
        HookEventName.PreToolUse,
        input,
      );
      expect(powershellVariant.output?.systemMessage).toContain(
        'Hook command not found',
      );

      // Sync warning does not suppress an async hook using the same command.
      const asyncSameCmd = createControllableMockProcess();
      mockSpawn.mockReturnValueOnce(asyncSameCmd);
      await hookRunner.executeHook(
        { ...missingHook, async: true },
        HookEventName.PreToolUse,
        input,
      );
      asyncSameCmd.stderr.emitData(
        Buffer.from('bash: async missing same command'),
      );
      asyncSameCmd.emit('close', 127);
      await vi.waitFor(() => {
        expect(hookRunner.getAsyncRegistry().hasPendingOutput()).toBe(true);
      });
      expect(
        hookRunner.getAsyncRegistry().getPendingOutput().messages[0].message,
      ).toContain('Hook command not found');

      // Self-heals when the missing command later succeeds, so a future break warns again.
      mockSpawn
        .mockReturnValueOnce(createMockProcess(0, '{"continue": true}', ''))
        .mockReturnValueOnce(
          createMockProcess(127, '', 'bash: disappeared again'),
        );
      const recovered = await hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(recovered.success).toBe(true);
      const brokenAgain = await hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(brokenAgain.output?.systemMessage).toContain('disappeared again');

      // Manual reset (e.g. config reload) re-enables the warning.
      hookRunner.resetMissingCommandWarnings();
      const afterReset = await hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(afterReset.output?.systemMessage).toContain(
        'Hook command not found',
      );
    });

    it('formats natural source labels for every HooksConfigSource value and omits label when unset', async () => {
      mockSpawn.mockImplementation(() =>
        createMockProcess(127, '', 'bash: missing: command not found'),
      );
      const input = createMockInput();

      const cases: Array<[HooksConfigSource | undefined, string]> = [
        [HooksConfigSource.User, '(PreToolUse, user settings):'],
        [HooksConfigSource.Project, '(PreToolUse, project settings):'],
        [HooksConfigSource.System, '(PreToolUse, system settings):'],
        [HooksConfigSource.Extensions, '(PreToolUse, extension hooks):'],
        [HooksConfigSource.Session, '(PreToolUse, session hooks):'],
        [undefined, '(PreToolUse):'],
      ];

      for (const [source, expected] of cases) {
        const result = await hookRunner.executeHook(
          cmd(`/missing/${source ?? 'none'}`, { source }),
          HookEventName.PreToolUse,
          input,
        );
        expect(result.output?.systemMessage).toContain(expected);
      }
    });

    it('treats exit 9009 as missing command only under Windows cmd, not bash or powershell', async () => {
      mockSpawn.mockImplementation(() =>
        createMockProcess(
          9009,
          '',
          "'missing-tool' is not recognized as an internal or external command,\r\noperable program or batch file.",
        ),
      );
      const input = createMockInput();

      shellConfigOverride.current = {
        shell: 'cmd',
        executable: 'cmd.exe',
        argsPrefix: ['/c'],
      };
      try {
        const cmdHook = cmd('missing-tool', {
          source: HooksConfigSource.User,
        });
        const first = await hookRunner.executeHook(
          cmdHook,
          HookEventName.PreToolUse,
          input,
        );
        expect(first.output?.systemMessage).toBe(
          "Warning: Hook command not found (PreToolUse, user settings): 'missing-tool' is not recognized as an internal or external command, operable program or batch file. — check or remove this hook in your hooks configuration.",
        );

        const second = await hookRunner.executeHook(
          cmdHook,
          HookEventName.PreToolUse,
          input,
        );
        expect(second.output).toEqual({});

        // Direct 6-arg commandResult() (used by managed-extension-hook.ts) also resolves cmd 9009.
        const directCmd = hookRunner.commandResult(
          cmdHook,
          HookEventName.PreToolUse,
          '',
          "'missing-tool' is not recognized",
          9009,
          5,
        );
        expect(directCmd.output?.decision).toBe('allow');
        expect(directCmd.output?.systemMessage).toContain(
          'Hook command not found (PreToolUse, user settings):',
        );
      } finally {
        shellConfigOverride.current = undefined;
      }

      // Direct 6-arg commandResult() formats POSIX exit 127 without options.shellType.
      const directPosix = hookRunner.commandResult(
        cmd('/missing/managed-ext', { source: HooksConfigSource.Extensions }),
        HookEventName.PreToolUse,
        '',
        'bash: /missing/managed-ext: No such file or directory',
        127,
        5,
      );
      expect(directPosix.output?.decision).toBe('allow');
      expect(directPosix.output?.systemMessage).toContain(
        '(PreToolUse, extension hooks):',
      );

      // Neither powershell nor bash uses 9009 as command-not-found.
      for (const shell of ['powershell', 'bash'] as const) {
        const hook = cmd(`tool-${shell}`, {
          source: HooksConfigSource.User,
          shell,
        });
        const first = await hookRunner.executeHook(
          hook,
          HookEventName.PreToolUse,
          input,
        );
        expect(first.output?.systemMessage).not.toContain(
          'Hook command not found',
        );
        expect(first.output?.systemMessage).toMatch(/^Warning: /);
        const second = await hookRunner.executeHook(
          hook,
          HookEventName.PreToolUse,
          input,
        );
        expect(second.output?.systemMessage).toMatch(/^Warning: /);
      }
    });

    it('sanitizes ANSI escapes, collapses newlines, truncates long stderr, and never echoes raw command secrets on empty stderr', async () => {
      const input = createMockInput();

      // Exact 300-char detail is not truncated; 301-char detail truncates to 297 + "...".
      const exact300 = 'a'.repeat(300);
      mockSpawn.mockReturnValueOnce(createMockProcess(127, '', exact300));
      const atLimit = await hookRunner.executeHook(
        cmd('/missing/at-limit', { source: HooksConfigSource.User }),
        HookEventName.PreToolUse,
        input,
      );
      expect(atLimit.output?.systemMessage).toBe(
        `Warning: Hook command not found (PreToolUse, user settings): ${exact300} — check or remove this hook in your hooks configuration.`,
      );

      const over300 = 'b'.repeat(301);
      mockSpawn.mockReturnValueOnce(createMockProcess(127, '', over300));
      const overLimit = await hookRunner.executeHook(
        cmd('/missing/over-limit', { source: HooksConfigSource.User }),
        HookEventName.PreToolUse,
        input,
      );
      expect(overLimit.output?.systemMessage).toBe(
        `Warning: Hook command not found (PreToolUse, user settings): ${'b'.repeat(297)}... — check or remove this hook in your hooks configuration.`,
      );

      // Strips ANSI escapes, collapses blank lines, bare CR, bare LF, and repeated spaces.
      mockSpawn.mockReturnValueOnce(
        createMockProcess(
          127,
          '',
          '\u001b[31merror   line 1\u001b[0m\r\n\r\n   \rline 2\nline 3',
        ),
      );
      const noisy = await hookRunner.executeHook(
        cmd('/missing/noisy', { source: HooksConfigSource.User }),
        HookEventName.PreToolUse,
        input,
      );
      expect(noisy.output?.systemMessage).toBe(
        'Warning: Hook command not found (PreToolUse, user settings): error line 1 line 2 line 3 — check or remove this hook in your hooks configuration.',
      );

      // Empty stderr with named hook strips control chars, caps name at 100 chars, and never exposes inline secret.
      mockSpawn.mockReturnValueOnce(createMockProcess(127, '', ''));
      const longName = `my-\u001b[31m${'n'.repeat(120)}\u001b[0m`;
      const namedSecret = await hookRunner.executeHook(
        cmd('API_SECRET=super-secret-value /missing/bin', {
          name: longName,
          source: HooksConfigSource.User,
        }),
        HookEventName.PreToolUse,
        input,
      );
      expect(namedSecret.output?.systemMessage).toContain(
        `Hook "my-${'n'.repeat(94)}..."`,
      );
      expect(namedSecret.output?.systemMessage).not.toContain('\u001b');
      expect(namedSecret.output?.systemMessage).not.toContain(
        'super-secret-value',
      );
      expect(namedSecret.output?.reason).toBe(
        `Non-blocking error: Hook "my-${'n'.repeat(94)}..."`,
      );

      // Empty stderr with control-only name or unnamed hook falls back to "Command hook".
      mockSpawn.mockReturnValueOnce(createMockProcess(127, '', ''));
      const controlNameSecret = await hookRunner.executeHook(
        cmd('API_SECRET=ctrl-secret /missing/ctrl-name', {
          name: '\u001b[31m\u001b[0m   ',
          source: HooksConfigSource.User,
        }),
        HookEventName.PreToolUse,
        input,
      );
      expect(controlNameSecret.output?.systemMessage).toContain(
        'Command hook exited with command-not-found',
      );
      expect(controlNameSecret.output?.systemMessage).not.toContain(
        'ctrl-secret',
      );

      mockSpawn.mockReturnValueOnce(createMockProcess(127, '', ''));
      const unnamedSecret = await hookRunner.executeHook(
        cmd('API_SECRET=another-secret /missing/unnamed', {
          source: HooksConfigSource.User,
        }),
        HookEventName.PreToolUse,
        input,
      );
      expect(unnamedSecret.output?.systemMessage).toContain(
        'Command hook exited with command-not-found',
      );
      expect(unnamedSecret.output?.reason).toBe(
        'Non-blocking error: Command hook',
      );
      expect(unnamedSecret.output?.systemMessage).not.toContain(
        'another-secret',
      );
    });

    it('emits only one warning when concurrent sync calls hit the same missing command', async () => {
      const firstProc = createControllableMockProcess();
      const secondProc = createControllableMockProcess();
      mockSpawn.mockReturnValueOnce(firstProc).mockReturnValueOnce(secondProc);

      const missingHook = cmd('/missing/bin/hook', {
        source: HooksConfigSource.User,
      });
      const input = createMockInput();

      const p1 = hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );
      const p2 = hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );

      firstProc.stderr.emitData(
        Buffer.from('bash: /missing/bin/hook: No such file or directory'),
      );
      firstProc.emit('close', 127);
      secondProc.stderr.emitData(
        Buffer.from('bash: /missing/bin/hook: No such file or directory'),
      );
      secondProc.emit('close', 127);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.output?.systemMessage).toContain('Hook command not found');
      expect(r2.output).toEqual({});
    });

    it('deduplicates concurrent and subsequent async missing-command failures and frees registry slots', async () => {
      const proc1 = createControllableMockProcess();
      const proc2 = createControllableMockProcess();
      const proc3 = createControllableMockProcess();
      mockSpawn
        .mockReturnValueOnce(proc1)
        .mockReturnValueOnce(proc2)
        .mockReturnValueOnce(proc3);

      const asyncMissingHook = cmd(
        'bash "/Users/example/.r2c/scripts/qwen-code-hook.sh"',
        {
          name: 'r2c-shell-pre',
          source: HooksConfigSource.User,
          async: true,
        },
      );
      const input = createMockInput();

      // Launch two concurrent calls before either exits.
      const first = await hookRunner.executeHook(
        asyncMissingHook,
        HookEventName.PreToolUse,
        input,
      );
      const concurrent = await hookRunner.executeHook(
        asyncMissingHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(first.isAsync).toBe(true);
      expect(first.output).toEqual({ continue: true });
      expect(concurrent.isAsync).toBe(true);
      expect(concurrent.output).toEqual({ continue: true });

      const stderrBuf = Buffer.from(
        'bash: /Users/example/.r2c/scripts/qwen-code-hook.sh: No such file or directory',
      );
      proc1.stderr.emitData(stderrBuf);
      proc1.emit('close', 127);
      proc2.stderr.emitData(stderrBuf);
      proc2.emit('close', 127);

      await vi.waitFor(() => {
        expect(hookRunner.getAsyncRegistry().hasRunningHooks()).toBe(false);
      });

      const pending = hookRunner.getAsyncRegistry().getPendingOutput();
      expect(pending.messages).toHaveLength(1);
      expect(pending.messages[0].type).toBe('error');
      expect(pending.messages[0].message).toBe(
        'Async hook r2c-shell-pre failed: Hook command not found (PreToolUse, user settings): bash: /Users/example/.r2c/scripts/qwen-code-hook.sh: No such file or directory — check or remove this hook in your hooks configuration.',
      );

      // Subsequent trigger also returns { continue: true } and discards duplicate failure cleanly.
      const third = await hookRunner.executeHook(
        asyncMissingHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(third.output).toEqual({ continue: true });
      proc3.stderr.emitData(stderrBuf);
      proc3.emit('close', 127);
      await vi.waitFor(() => {
        expect(hookRunner.getAsyncRegistry().hasRunningHooks()).toBe(false);
      });
      expect(hookRunner.getAsyncRegistry().hasPendingOutput()).toBe(false);

      // Unnamed suppressed async hook debug log must not leak inline command secrets.
      const secretProc1 = createControllableMockProcess();
      const secretProc2 = createControllableMockProcess();
      mockSpawn
        .mockReturnValueOnce(secretProc1)
        .mockReturnValueOnce(secretProc2);
      const unnamedAsync = cmd('TOKEN=secret-inline-val /missing/secret-hook', {
        source: HooksConfigSource.User,
        async: true,
      });
      await hookRunner.executeHook(
        unnamedAsync,
        HookEventName.PreToolUse,
        input,
      );
      secretProc1.emit('close', 127);
      await vi.waitFor(() => {
        expect(hookRunner.getAsyncRegistry().hasRunningHooks()).toBe(false);
      });
      hookRunner.getAsyncRegistry().getPendingOutput();
      mockDebugLogger.debug.mockClear();

      await hookRunner.executeHook(
        unnamedAsync,
        HookEventName.PreToolUse,
        input,
      );
      secretProc2.emit('close', 127);
      await vi.waitFor(() => {
        expect(hookRunner.getAsyncRegistry().hasRunningHooks()).toBe(false);
      });
      const suppressedLog = mockDebugLogger.debug.mock.calls
        .map((call) => String(call[0]))
        .find((msg) => msg.includes('Suppressed repeated missing-command'));
      expect(suppressedLog).toBeDefined();
      expect(suppressedLog).toContain('(Command hook)');
      expect(suppressedLog).not.toContain('secret-inline-val');
    });

    it('reports actionable failure details across all async non-zero exit branches without TypeError', async () => {
      const exit1Stderr = createControllableMockProcess();
      const exit2Stderr = createControllableMockProcess();
      const nonStringSysMsg = createControllableMockProcess();
      const blankSysMsg = createControllableMockProcess();
      const stdoutOnlyJson = createControllableMockProcess();
      const silentExit = createControllableMockProcess();
      const signalKill = createControllableMockProcess();
      mockSpawn
        .mockReturnValueOnce(exit1Stderr)
        .mockReturnValueOnce(exit2Stderr)
        .mockReturnValueOnce(nonStringSysMsg)
        .mockReturnValueOnce(blankSysMsg)
        .mockReturnValueOnce(stdoutOnlyJson)
        .mockReturnValueOnce(silentExit)
        .mockReturnValueOnce(signalKill);

      const input = createMockInput();
      const runCase = async (
        name: string,
        proc: ReturnType<typeof createControllableMockProcess>,
        drive: () => void,
      ) => {
        await hookRunner.executeHook(
          cmd(`job-${name}`, { name, async: true }),
          HookEventName.PostToolUse,
          input,
        );
        drive();
        await vi.waitFor(() => {
          expect(hookRunner.getAsyncRegistry().hasPendingOutput()).toBe(true);
        });
        return hookRunner.getAsyncRegistry().getPendingOutput().messages[0]
          .message;
      };

      expect(
        await runCase('exit1', exit1Stderr, () => {
          exit1Stderr.stderr.emitData(Buffer.from('permission denied'));
          exit1Stderr.emit('close', 1);
        }),
      ).toBe('Async hook exit1 failed: permission denied');

      // Exit 2 has no systemMessage, exercising stderr fallback.
      expect(
        await runCase('exit2', exit2Stderr, () => {
          exit2Stderr.stderr.emitData(Buffer.from('policy blocked'));
          exit2Stderr.emit('close', 2);
        }),
      ).toBe('Async hook exit2 failed: policy blocked');

      // Non-string systemMessage in JSON must not throw TypeError and falls back to stderr.
      expect(
        await runCase('non-string-msg', nonStringSysMsg, () => {
          nonStringSysMsg.stdout.emitData(
            Buffer.from('{"systemMessage": 123}'),
          );
          nonStringSysMsg.stderr.emitData(Buffer.from('stderr fallback'));
          nonStringSysMsg.emit('close', 1);
        }),
      ).toBe('Async hook non-string-msg failed: stderr fallback');

      // Whitespace-only systemMessage falls back to stderr instead of producing a blank error.
      expect(
        await runCase('blank-msg', blankSysMsg, () => {
          blankSysMsg.stdout.emitData(Buffer.from('{"systemMessage": "   "}'));
          blankSysMsg.stderr.emitData(Buffer.from('blank fallback'));
          blankSysMsg.emit('close', 1);
        }),
      ).toBe('Async hook blank-msg failed: blank fallback');

      // JSON without systemMessage and empty stderr falls back to stdout.
      expect(
        await runCase('stdout-only', stdoutOnlyJson, () => {
          stdoutOnlyJson.stdout.emitData(Buffer.from('{"continue": true}'));
          stdoutOnlyJson.emit('close', 1);
        }),
      ).toBe('Async hook stdout-only failed: {"continue": true}');

      // Empty stdout & stderr reports the exit code.
      expect(
        await runCase('silent', silentExit, () => {
          silentExit.emit('close', 3);
        }),
      ).toBe('Async hook silent failed: Hook exited with code 3');

      // Signal termination (exitCode null -> -1) keeps the signal error message.
      expect(
        await runCase('killed', signalKill, () => {
          signalKill.emit('close', null);
        }),
      ).toBe('Async hook killed failed: Hook killed by signal');
    });

    it('preserves existing behavior for stdout, stderr JSON, broken JSON, exec-form, and onFailure: "block" on exit 127', async () => {
      const input = createMockInput();

      // 1. Exit 127 with stdout is not treated as shell command-not-found.
      mockSpawn.mockImplementation(() =>
        createMockProcess(127, 'script produced output', ''),
      );
      const stdoutHook = cmd('/some/script.sh', {
        source: HooksConfigSource.Project,
      });
      const stdoutFirst = await hookRunner.executeHook(
        stdoutHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(stdoutFirst.output?.systemMessage).toBe(
        'Warning: script produced output',
      );
      const stdoutSecond = await hookRunner.executeHook(
        stdoutHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(stdoutSecond.output?.systemMessage).toBe(
        'Warning: script produced output',
      );

      // 2. Valid JSON on stderr with exit 127 is still parsed as structured output.
      mockSpawn.mockReturnValueOnce(
        createMockProcess(127, '', '{"systemMessage":"structured"}'),
      );
      const jsonStderr = await hookRunner.executeHook(
        cmd('/json-stderr', { source: HooksConfigSource.Project }),
        HookEventName.PreToolUse,
        input,
      );
      expect(jsonStderr.output).toEqual({ systemMessage: 'structured' });

      // 3. Broken JSON on stderr with exit 127 still reports invalid JSON error.
      mockSpawn.mockReturnValueOnce(
        createMockProcess(127, '', '{not valid json'),
      );
      const brokenJson = await hookRunner.executeHook(
        cmd('/broken-json-stderr', { source: HooksConfigSource.Project }),
        HookEventName.PreToolUse,
        input,
      );
      expect(brokenJson.error?.message).toBe('Hook output is not valid JSON');

      // 4. Exec-form hooks run binaries directly without a shell; exit 127 is the process's own code.
      mockSpawn.mockImplementation(() =>
        createMockProcess(127, '', 'custom exit 127'),
      );
      const execHook = cmd('/usr/bin/my-checker', {
        args: ['--strict'],
        source: HooksConfigSource.Project,
      });
      const execFirst = await hookRunner.executeHook(
        execHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(execFirst.output?.systemMessage).toBe('Warning: custom exit 127');
      const execSecond = await hookRunner.executeHook(
        execHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(execSecond.output?.systemMessage).toBe('Warning: custom exit 127');

      // 5. Fail-closed hooks (onFailure: "block") stay blocking on repeated exit 127 and unblock once installed.
      mockSpawn
        .mockReturnValueOnce(
          createMockProcess(
            127,
            '',
            'bash: /opt/policy: No such file or directory',
          ),
        )
        .mockReturnValueOnce(
          createMockProcess(
            127,
            '',
            'bash: /opt/policy: No such file or directory',
          ),
        )
        .mockReturnValueOnce(createMockProcess(0, '{"continue": true}', ''));
      const policyHook = cmd('/opt/policy', {
        source: HooksConfigSource.Project,
        onFailure: 'block',
      });
      const blocked1 = await hookRunner.executeHook(
        policyHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(blocked1.outcome).toBe('blocking');
      const blocked2 = await hookRunner.executeHook(
        policyHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(blocked2.outcome).toBe('blocking');
      const unblocked = await hookRunner.executeHook(
        policyHook,
        HookEventName.PreToolUse,
        input,
      );
      expect(unblocked.success).toBe(true);
      expect(unblocked.outcome).toBe('success');
    });

    it('does not synthesize missing-command warnings for survivesParentExit events whose stdio is ignored', async () => {
      mockSpawn.mockReturnValueOnce(createMockProcess(127, '', ''));

      const result = await hookRunner.executeHook(
        cmd('/some/display-hook', { source: HooksConfigSource.User }),
        HookEventName.MessageDisplay,
        createMockInput(),
      );

      expect(result.exitCode).toBe(127);
      expect(result.output).toBeUndefined();
    });

    it('ignores stale in-flight exit 127 completions from before resetMissingCommandWarnings()', async () => {
      const staleProc = createControllableMockProcess();
      const freshProc = createControllableMockProcess();
      mockSpawn.mockReturnValueOnce(staleProc).mockReturnValueOnce(freshProc);

      const missingHook = cmd('/missing/reload-race', {
        source: HooksConfigSource.User,
      });
      const input = createMockInput();

      const stalePromise = hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );

      // Simulate config reload while staleProc is still in flight.
      hookRunner.resetMissingCommandWarnings();

      staleProc.stderr.emitData(
        Buffer.from('bash: /missing/reload-race: No such file or directory'),
      );
      staleProc.emit('close', 127);
      await stalePromise;

      // Fresh post-reload invocation must still warn because staleProc's epoch was superseded.
      const freshPromise = hookRunner.executeHook(
        missingHook,
        HookEventName.PreToolUse,
        input,
      );
      freshProc.stderr.emitData(
        Buffer.from('bash: /missing/reload-race: No such file or directory'),
      );
      freshProc.emit('close', 127);
      const freshResult = await freshPromise;
      expect(freshResult.output?.systemMessage).toContain(
        'Hook command not found',
      );
    });

    it('bounds the deduplication set at 256 entries without evicting on duplicate writes', async () => {
      mockSpawn.mockImplementation(() =>
        createMockProcess(127, '', 'bash: missing: command not found'),
      );
      const input = createMockInput();

      // Fill to exactly 256 entries (cmd-0 .. cmd-255).
      for (let i = 0; i < 256; i++) {
        await hookRunner.executeHook(
          cmd(`/missing/cmd-${i}`, { source: HooksConfigSource.User }),
          HookEventName.PreToolUse,
          input,
        );
      }

      // Repeating an existing entry at capacity must NOT evict cmd-0.
      const repeatExisting = await hookRunner.executeHook(
        cmd('/missing/cmd-1', { source: HooksConfigSource.User }),
        HookEventName.PreToolUse,
        input,
      );
      expect(repeatExisting.output).toEqual({});
      const stillPresent = await hookRunner.executeHook(
        cmd('/missing/cmd-0', { source: HooksConfigSource.User }),
        HookEventName.PreToolUse,
        input,
      );
      expect(stillPresent.output).toEqual({});

      // Adding a 257th unique entry evicts the oldest (cmd-0) while keeping cmd-1.
      await hookRunner.executeHook(
        cmd('/missing/cmd-256', { source: HooksConfigSource.User }),
        HookEventName.PreToolUse,
        input,
      );
      const stillCached = await hookRunner.executeHook(
        cmd('/missing/cmd-1', { source: HooksConfigSource.User }),
        HookEventName.PreToolUse,
        input,
      );
      expect(stillCached.output).toEqual({});

      const evicted = await hookRunner.executeHook(
        cmd('/missing/cmd-0', { source: HooksConfigSource.User }),
        HookEventName.PreToolUse,
        input,
      );
      expect(evicted.output?.systemMessage).toContain('Hook command not found');
    });
  });
});
