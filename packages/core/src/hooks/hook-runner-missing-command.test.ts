/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HookRunner } from './hookRunner.js';
import { HookAggregator } from './hookAggregator.js';
import { HookEventName, HookType, HooksConfigSource } from './types.js';
import type { CommandHookConfig, HookInput } from './types.js';

const mockSpawn = vi.hoisted(() => vi.fn());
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
  };
});

vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => mockDebugLogger,
}));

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

describe('HookRunner missing command warnings and async failure details', () => {
  let hookRunner: HookRunner;

  beforeEach(() => {
    hookRunner = new HookRunner();
    shellConfigOverride.current = undefined;
    vi.clearAllMocks();
  });

  afterEach(() => {
    shellConfigOverride.current = undefined;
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

  const missingHook = cmd(
    '/Users/example/.yunke/aah_hooks/hook_entry --event=PreToolUse',
    { source: HooksConfigSource.User },
  );

  const runPreTool = (
    hook: CommandHookConfig,
    inputOverrides?: Partial<HookInput>,
  ) =>
    hookRunner.executeHook(
      hook,
      HookEventName.PreToolUse,
      createMockInput(inputOverrides),
    );

  it('formats actionable warning on first exit 127, suppresses repeats with empty output, and keeps aggregation healthy', async () => {
    mockSpawn.mockImplementation(() =>
      createMockProcess(
        127,
        '',
        'bash: line 1: /Users/example/.yunke/aah_hooks/hook_entry: No such file or directory',
      ),
    );

    const first = await runPreTool(missingHook);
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
    const second = await runPreTool(missingHook);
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
  });

  it('tracks missing-command deduplication independently across event, session, cwd, source, name, shell, and mode', async () => {
    mockSpawn.mockImplementation(() =>
      createMockProcess(127, '', 'bash: missing: No such file or directory'),
    );

    expect((await runPreTool(missingHook)).output?.systemMessage).toContain(
      'Hook command not found',
    );

    // Distinct event (e.g. Stop, which renders to UI) is not swallowed by PreToolUse.
    const stopResult = await hookRunner.executeHook(
      missingHook,
      HookEventName.Stop,
      createMockInput(),
    );
    expect(stopResult.output?.systemMessage).toContain('(Stop, user settings)');

    // Distinct session_id, cwd, source, and name each warn independently.
    expect(
      (await runPreTool(missingHook, { session_id: 'session-2' })).output
        ?.systemMessage,
    ).toContain('Hook command not found');
    expect(
      (await runPreTool(missingHook, { cwd: '/other/workspace' })).output
        ?.systemMessage,
    ).toContain('Hook command not found');
    expect(
      (await runPreTool({ ...missingHook, source: HooksConfigSource.Project }))
        .output?.systemMessage,
    ).toContain('(PreToolUse, project settings)');
    expect(
      (await runPreTool({ ...missingHook, name: 'named-variant' })).output
        ?.systemMessage,
    ).toContain('Hook command not found');

    // Distinct shell types (explicit bash vs powershell) do not collide.
    expect(
      (
        await runPreTool(
          cmd('/missing/shell-variant', {
            source: HooksConfigSource.User,
            shell: 'bash',
          }),
        )
      ).output?.systemMessage,
    ).toContain('Hook command not found');
    expect(
      (
        await runPreTool(
          cmd('/missing/shell-variant', {
            source: HooksConfigSource.User,
            shell: 'powershell',
          }),
        )
      ).output?.systemMessage,
    ).toContain('Hook command not found');

    // Sync warning does not suppress an async hook using the same command.
    const asyncSameCmd = createControllableMockProcess();
    mockSpawn.mockReturnValueOnce(asyncSameCmd);
    await runPreTool({ ...missingHook, async: true });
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
  });

  it('isolates skill hooks by hookConfig.env and ignores env key ordering', async () => {
    mockSpawn
      .mockReturnValueOnce(
        createMockProcess(127, '', 'bash: /skills/a/check.sh: No such file'),
      )
      .mockReturnValueOnce(
        createMockProcess(127, '', 'bash: /skills/b/check.sh: No such file'),
      )
      .mockReturnValueOnce(createMockProcess(0, '{"continue": true}', ''))
      .mockReturnValueOnce(
        createMockProcess(127, '', 'bash: /missing/env-order: No such file'),
      )
      .mockReturnValueOnce(
        createMockProcess(127, '', 'bash: /missing/env-order: No such file'),
      );

    expect(
      (
        await runPreTool(
          cmd('"$QWEN_SKILL_ROOT/check.sh"', {
            source: undefined,
            env: { QWEN_SKILL_ROOT: '/skills/a' },
          }),
        )
      ).output?.systemMessage,
    ).toContain(
      'Hook command not found (PreToolUse): bash: /skills/a/check.sh: No such file',
    );
    expect(
      (
        await runPreTool(
          cmd('"$QWEN_SKILL_ROOT/check.sh"', {
            source: undefined,
            env: { QWEN_SKILL_ROOT: '/skills/b' },
          }),
        )
      ).output?.systemMessage,
    ).toContain(
      'Hook command not found (PreToolUse): bash: /skills/b/check.sh: No such file',
    );
    expect(
      (
        await runPreTool(
          cmd('"$QWEN_SKILL_ROOT/check.sh"', {
            source: undefined,
            env: { QWEN_SKILL_ROOT: '/skills/c' },
          }),
        )
      ).success,
    ).toBe(true);

    // Key ordering inside hookConfig.env does not defeat deduplication.
    expect(
      (await runPreTool(cmd('/missing/env-order', { env: { A: '1', B: '2' } })))
        .output?.systemMessage,
    ).toContain('Hook command not found');
    expect(
      (await runPreTool(cmd('/missing/env-order', { env: { B: '2', A: '1' } })))
        .output,
    ).toEqual({});
  });

  it('self-heals when a missing command recovers with exit 0 and re-arms on resetMissingCommandWarnings()', async () => {
    mockSpawn
      .mockReturnValueOnce(createMockProcess(127, '', 'bash: initially gone'))
      .mockReturnValueOnce(createMockProcess(0, '{"continue": true}', ''))
      .mockReturnValueOnce(
        createMockProcess(127, '', 'bash: disappeared again'),
      )
      .mockReturnValueOnce(createMockProcess(127, '', 'bash: still gone'))
      .mockReturnValueOnce(createMockProcess(127, '', 'bash: after reset'));

    expect((await runPreTool(missingHook)).output?.systemMessage).toContain(
      'initially gone',
    );
    expect((await runPreTool(missingHook)).success).toBe(true);
    expect((await runPreTool(missingHook)).output?.systemMessage).toContain(
      'disappeared again',
    );
    expect((await runPreTool(missingHook)).output).toEqual({});

    hookRunner.resetMissingCommandWarnings();
    expect((await runPreTool(missingHook)).output?.systemMessage).toContain(
      'after reset',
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

    // Strips ANSI escapes, converts tabs, collapses blank lines, bare CR, bare LF, and repeated spaces.
    mockSpawn.mockReturnValueOnce(
      createMockProcess(
        127,
        '',
        '\u001b[31merror\t  line 1\u001b[0m\r\n\r\n   \rline 2\nline 3',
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
    expect(unnamedSecret.output?.systemMessage).not.toContain('another-secret');
  });

  it('emits only one warning when concurrent sync calls hit the same missing command', async () => {
    const firstProc = createControllableMockProcess();
    const secondProc = createControllableMockProcess();
    mockSpawn.mockReturnValueOnce(firstProc).mockReturnValueOnce(secondProc);

    const hook = cmd('/missing/bin/hook', { source: HooksConfigSource.User });
    const input = createMockInput();

    const p1 = hookRunner.executeHook(hook, HookEventName.PreToolUse, input);
    const p2 = hookRunner.executeHook(hook, HookEventName.PreToolUse, input);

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

  it('deduplicates concurrent and subsequent async missing-command failures, frees registry slots, and avoids logging inline secrets', async () => {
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
    mockSpawn.mockReturnValueOnce(secretProc1).mockReturnValueOnce(secretProc2);
    const unnamedAsync = cmd('TOKEN=secret-inline-val /missing/secret-hook', {
      source: HooksConfigSource.User,
      async: true,
    });
    // Launch concurrently so secretProc2 completes through the duplicate
    // missing-command suppression path before the circuit breaker mutes later
    // invocations of the missing binary.
    await hookRunner.executeHook(unnamedAsync, HookEventName.PreToolUse, input);
    await hookRunner.executeHook(unnamedAsync, HookEventName.PreToolUse, input);
    mockDebugLogger.debug.mockClear();
    secretProc1.emit('close', 127);
    secretProc2.emit('close', 127);
    await vi.waitFor(() => {
      expect(hookRunner.getAsyncRegistry().hasRunningHooks()).toBe(false);
    });
    hookRunner.getAsyncRegistry().getPendingOutput();
    const suppressedLog = mockDebugLogger.debug.mock.calls
      .map((call) => String(call[0]))
      .find((msg) => msg.includes('Suppressed repeated missing-command'));
    expect(suppressedLog).toBeDefined();
    expect(suppressedLog).toContain('(Command hook)');
    expect(suppressedLog).not.toContain('secret-inline-val');

    // A subsequent call is auto-muted by the circuit breaker and must not leak
    // inline secrets into debug logs either.
    mockDebugLogger.debug.mockClear();
    await hookRunner.executeHook(unnamedAsync, HookEventName.PreToolUse, input);
    for (const call of mockDebugLogger.debug.mock.calls) {
      expect(String(call[0])).not.toContain('secret-inline-val');
    }
  });

  it('reports sanitized, single-line, bounded failure details across all async non-zero exit branches without TypeError', async () => {
    const input = createMockInput();
    const runCase = async (
      name: string,
      drive: (proc: ReturnType<typeof createControllableMockProcess>) => void,
      extra: Partial<CommandHookConfig> = {},
    ) => {
      const proc = createControllableMockProcess();
      mockSpawn.mockReturnValueOnce(proc);
      await hookRunner.executeHook(
        cmd(`job-${name}`, { name, async: true, ...extra }),
        HookEventName.PostToolUse,
        input,
      );
      drive(proc);
      await vi.waitFor(() => {
        expect(hookRunner.getAsyncRegistry().hasPendingOutput()).toBe(true);
      });
      return hookRunner.getAsyncRegistry().getPendingOutput().messages[0]
        .message;
    };

    expect(
      await runCase('exit1', (p) => {
        p.stderr.emitData(Buffer.from('permission denied'));
        p.emit('close', 1);
      }),
    ).toBe('Async hook exit1 failed: permission denied');

    // Exit 2 has no systemMessage, exercising sanitizedStderr ANSI/tab/newline folding and 500-char cap.
    const exit2Msg = await runCase('exit2', (p) => {
      p.stderr.emitData(
        Buffer.from(`\u001b[31mpolicy\tblocked\u001b[0m\r\n${'x'.repeat(600)}`),
      );
      p.emit('close', 2);
    });
    expect(exit2Msg).toBe(
      `Async hook exit2 failed: policy blocked ${'x'.repeat(482)}...`,
    );

    // Oversized multi-line ANSI stderr on exit 1 exercises systemMessage sanitization and 500-char cap.
    const hugeStderrMsg = await runCase('huge-stderr', (p) => {
      p.stderr.emitData(
        Buffer.from(`\u001b[31mboom\u001b[0m\n${'z'.repeat(800)}`),
      );
      p.emit('close', 1);
    });
    expect(hugeStderrMsg).toBe(
      `Async hook huge-stderr failed: boom ${'z'.repeat(492)}...`,
    );

    // Non-string systemMessage in JSON must not throw TypeError and falls back to stderr.
    expect(
      await runCase('non-string-msg', (p) => {
        p.stdout.emitData(Buffer.from('{"systemMessage": 123}'));
        p.stderr.emitData(Buffer.from('stderr fallback'));
        p.emit('close', 1);
      }),
    ).toBe('Async hook non-string-msg failed: stderr fallback');

    // Control-wrapped empty "Warning:" systemMessage strips ANSI before stripping prefix and falls back to stderr.
    expect(
      await runCase('ctrl-msg', (p) => {
        p.stdout.emitData(
          Buffer.from('{"systemMessage": "\\u001b[31mWarning:   \\u001b[0m"}'),
        );
        p.stderr.emitData(Buffer.from('ctrl fallback'));
        p.emit('close', 1);
      }),
    ).toBe('Async hook ctrl-msg failed: ctrl fallback');

    // Exit 2 ignores stdout for parsing; control-only stderr falls back to sanitized, bounded stdout.
    const stdoutFallback = await runCase('stdout-only', (p) => {
      p.stdout.emitData(
        Buffer.from(
          `\u001b[33mout\tline 1\u001b[0m\r\n  line 2 ${'q'.repeat(600)}`,
        ),
      );
      p.stderr.emitData(Buffer.from('\u001b[31m\u001b[0m\n'));
      p.emit('close', 2);
    });
    expect(stdoutFallback).toBe(
      `Async hook stdout-only failed: out line 1 line 2 ${'q'.repeat(479)}...`,
    );

    // Missing-command warning with max 300-char stderr retains the complete guidance suffix.
    const maxMissing = await runCase(
      'max-missing',
      (p) => {
        p.stderr.emitData(Buffer.from('m'.repeat(300)));
        p.emit('close', 127);
      },
      { source: HooksConfigSource.Project },
    );
    expect(maxMissing).toBe(
      `Async hook max-missing failed: Hook command not found (PostToolUse, project settings): ${'m'.repeat(300)} — check or remove this hook in your hooks configuration.`,
    );

    // Empty stdout & stderr reports the exit code.
    expect(
      await runCase('silent', (p) => {
        p.emit('close', 3);
      }),
    ).toBe('Async hook silent failed: Hook exited with code 3');

    // Signal termination (exitCode null -> -1) keeps the signal error message.
    expect(
      await runCase('killed', (p) => {
        p.emit('close', null);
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

    // 5. Fail-closed hooks (onFailure: "block") stay blocking on repeated exit 127,
    // do not silence a sibling onFailure: "continue" hook, and unblock once installed.
    mockSpawn
      .mockReturnValueOnce(
        createMockProcess(127, '', 'bash: /opt/policy: No such file'),
      )
      .mockReturnValueOnce(
        createMockProcess(127, '', 'bash: /opt/policy: No such file'),
      )
      .mockReturnValueOnce(
        createMockProcess(127, '', 'bash: /opt/policy: No such file'),
      )
      .mockReturnValueOnce(createMockProcess(0, '{"continue": true}', ''));
    const policyHook = cmd('/opt/policy', {
      source: HooksConfigSource.Project,
      onFailure: 'block',
    });
    expect((await runPreTool(policyHook)).outcome).toBe('blocking');
    expect((await runPreTool(policyHook)).outcome).toBe('blocking');
    expect(
      (await runPreTool({ ...policyHook, onFailure: 'continue' })).output
        ?.systemMessage,
    ).toContain('Hook command not found');
    const unblocked = await runPreTool(policyHook);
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
    const hook = cmd('/missing/reload-race', {
      source: HooksConfigSource.User,
    });

    const stalePromise = runPreTool(hook);

    // Simulate config reload while staleProc is still in flight.
    hookRunner.resetMissingCommandWarnings();

    staleProc.stderr.emitData(
      Buffer.from('bash: /missing/reload-race: No such file or directory'),
    );
    staleProc.emit('close', 127);
    await stalePromise;

    // Fresh post-reload invocation must still warn because staleProc's epoch was superseded.
    const freshPromise = runPreTool(hook);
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
    const makeHook = (i: number) =>
      cmd(`/missing/cmd-${i}`, { source: HooksConfigSource.User });

    for (let i = 0; i < 256; i++) {
      await runPreTool(makeHook(i));
    }

    // Repeating an existing entry at capacity must NOT evict cmd-0.
    expect((await runPreTool(makeHook(1))).output).toEqual({});
    expect((await runPreTool(makeHook(0))).output).toEqual({});

    // Adding a 257th unique entry evicts the oldest (cmd-0) while keeping cmd-1.
    await runPreTool(makeHook(256));
    expect((await runPreTool(makeHook(1))).output).toEqual({});
    expect((await runPreTool(makeHook(0))).output?.systemMessage).toContain(
      'Hook command not found',
    );
  });
});
