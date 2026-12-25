/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import { DaemonHookRunner } from './daemon-hook-runner.js';

type Args = Parameters<DaemonHookRunner['executeHook']>;

async function run(
  hook: Record<string, unknown>,
  /** Where the registry says it comes from; nowhere for an agent or skill. */
  registered?: string,
) {
  const runner = new DaemonHookRunner({
    isInteractive: () => true,
    isTrustedFolder: () => false,
    getBuiltinSessionContext: () => ({}),
    getSetting: () => undefined,
    getHookSystem: () => ({
      getAllHooks: () =>
        registered ? [{ config: hook, source: registered }] : [],
    }),
  } as unknown as Config);
  return runner.executeHook(
    hook as unknown as Args[0],
    'PreToolUse' as Args[1],
    {} as Args[2],
  );
}

describe('DaemonHookRunner in an untrusted folder', () => {
  it.each(['system', 'user', 'plugins'])('runs a %s hook', async (source) => {
    const action = vi.fn(async () => undefined);
    await run({ type: 'runtime', name: 'hook', action }, source);
    expect(action).toHaveBeenCalledOnce();
  });

  it.each([
    [{ type: 'command', command: 'exit 0' }, 'project'],
    [{ type: 'command', command: 'exit 0' }, 'local'],
    [{ type: 'agent', prompt: 'check' }, 'user'],
    [{ type: 'agent', prompt: 'check' }, 'plugins'],
    // As a skill in the project could write it.
    [{ type: 'command', command: 'exit 0', source: 'user' }, undefined],
  ])(
    'leaves %j from %s to the kernel, which refuses it',
    async (hook, from) => {
      const { success, error } = await run(hook, from);
      expect(success).toBe(false);
      expect(error?.message).toContain('untrusted folder');
    },
  );
});
