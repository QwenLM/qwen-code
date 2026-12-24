/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import { DaemonHookRunner } from './daemon-hook-runner.js';

type Args = Parameters<DaemonHookRunner['executeHook']>;

async function run(hook: Record<string, unknown>) {
  const runner = new DaemonHookRunner({
    isInteractive: () => true,
    isTrustedFolder: () => false,
    getBuiltinSessionContext: () => ({}),
    getSetting: () => undefined,
  } as unknown as Config);
  return runner.executeHook(
    hook as unknown as Args[0],
    'PreToolUse' as Args[1],
    {} as Args[2],
  );
}

describe('DaemonHookRunner in an untrusted folder', () => {
  it('runs an internal hook, as the tool guard is', async () => {
    const action = vi.fn(async () => undefined);
    await run({ type: 'runtime', name: 'guard', internal: true, action });
    expect(action).toHaveBeenCalledOnce();
  });

  it.each([
    [{ type: 'runtime', name: 'other', action: vi.fn() }],
    [{ type: 'command', command: 'exit 0', source: 'project' }],
    [{ type: 'command', command: 'exit 0' }],
    [{ type: 'agent', prompt: 'check', source: 'user' }],
  ])('leaves %j to the kernel, which refuses it', async (hook) => {
    const { success, error } = await run(hook);
    expect(success).toBe(false);
    expect(error?.message).toContain('untrusted folder');
  });
});
