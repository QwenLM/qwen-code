/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runWithCwdContext } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonToolGuardPlugin } from './daemon-tool-guard.js';

const PREPARE = 'qwen/control/external_tool_guard/prepare';

function setup(extMethod?: () => Promise<Record<string, unknown>>) {
  const plugin = new DaemonToolGuardPlugin();
  const send = vi.fn(extMethod);
  if (extMethod) plugin.connect({ extMethod: send });
  const [hook] = plugin.getHooks();
  const check = (tool_name: string, cwd = '/work/sub') =>
    runWithCwdContext({ cwd, originalCwd: '/work/sub' }, () =>
      hook!.action({
        hook_event_name: 'PreToolUse',
        session_id: 'session-1',
        transcript_path: '/t.jsonl',
        cwd: '/work',
        tool_use_id: 'call-1',
        tool_name,
        tool_input: { command: 'git status' },
      }),
    );
  return { hook: hook!, send, check };
}

describe('DaemonToolGuardPlugin', () => {
  afterEach(() => vi.useRealTimers());

  it('registers an internal hook for exactly the shell tools', () => {
    const { hook } = setup();
    expect(hook).toMatchObject({
      event: 'PreToolUse',
      internal: true,
      sequential: true,
    });
    const matcher = new RegExp(hook.matcher!);
    for (const name of ['Bash', 'PowerShell', 'Monitor', 'BashInput']) {
      expect(matcher.test(name)).toBe(true);
    }
    for (const name of ['BashOutput', 'BashResize', 'Read', 'mcp__a__Bash']) {
      expect(matcher.test(name)).toBe(false);
    }
  });

  it.each([
    ['Bash', 'run_shell_command'],
    ['PowerShell', 'run_shell_command'],
    ['Monitor', 'monitor'],
  ])('asks the daemon about %s as %s', async (tool, toolName) => {
    const { send, check } = setup(async () => ({ allowed: true }));
    await expect(check(tool)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledExactlyOnceWith(PREPARE, {
      sessionId: 'session-1',
      toolCallId: 'call-1',
      toolName,
      arguments: { command: 'git status' },
      invocationCwd: '/work/sub',
    });
  });

  it('tells the daemon where an earlier cd left the shell', async () => {
    const { send, check } = setup(async () => ({ allowed: true }));
    await check('Bash', "/other/it's");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      PREPARE,
      expect.objectContaining({
        arguments: { command: "cd '/other/it'\\''s'\ngit status" },
        invocationCwd: '/work/sub',
      }),
    );
  });

  it('denies with the reason from the daemon', async () => {
    const { check } = setup(async () => ({ allowed: false, reason: 'no' }));
    await expect(check('Bash')).resolves.toEqual({
      decision: 'deny',
      reason: 'no',
    });
  });

  it.each([
    ['a malformed reply', async () => ({})],
    ['a truthy non-boolean', async () => ({ allowed: 'true' })],
    ['a failed request', () => Promise.reject(new Error('closed'))],
    ['a missing connection', undefined],
  ])('denies on %s', async (_name, reply) => {
    await expect(setup(reply).check('Bash')).resolves.toMatchObject({
      decision: 'deny',
    });
  });

  it('denies when the daemon does not answer, before the hook times out', async () => {
    vi.useFakeTimers();
    const { hook, check } = setup(() => new Promise(() => {}));
    const result = check('Bash');
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(result).resolves.toMatchObject({ decision: 'deny' });
    expect(hook.timeout).toBeGreaterThan(30);
  });

  it('denies terminal input without asking', async () => {
    const { send, check } = setup(async () => ({ allowed: true }));
    await expect(check('BashInput')).resolves.toMatchObject({
      decision: 'deny',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('denies without calling the daemon when tool_use_id is missing', async () => {
    const { hook, send } = setup(async () => ({ allowed: true }));
    const result = await runWithCwdContext(
      { cwd: '/work/sub', originalCwd: '/work/sub' },
      () =>
        hook.action({
          hook_event_name: 'PreToolUse',
          session_id: 'session-1',
          transcript_path: '/t.jsonl',
          cwd: '/work',
          tool_name: 'Bash',
          tool_input: { command: 'git status' },
        }),
    );
    expect(result).toMatchObject({ decision: 'deny' });
    expect(send).not.toHaveBeenCalled();
  });
});
