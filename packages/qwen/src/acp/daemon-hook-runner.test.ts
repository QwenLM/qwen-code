/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonHookRunner } from './daemon-hook-runner.js';
import {
  hashProjectHooksBlock,
  persistHookApproval,
  setProjectHooksRuntimeState,
  type ProjectHooksRuntimeState,
} from './ext/workspace-hooks-control.js';

type Args = Parameters<DaemonHookRunner['executeHook']>;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function run(
  hook: Record<string, unknown>,
  /** Where the registry says it comes from; nowhere for an agent or skill. */
  registered?: string,
  options: {
    trusted?: boolean;
    projectHooksState?: ProjectHooksRuntimeState;
  } = {},
) {
  const config = {
    isInteractive: () => true,
    isTrustedFolder: () => options.trusted ?? false,
    getBuiltinSessionContext: () => ({}),
    getSetting: () => undefined,
    getHookSystem: () => ({
      getAllHooks: () =>
        registered ? [{ config: hook, source: registered }] : [],
    }),
  } as unknown as Config;
  if (options.projectHooksState !== undefined) {
    setProjectHooksRuntimeState(config, options.projectHooksState);
  }
  const runner = new DaemonHookRunner(config);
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

  it('runs approved project hooks in an untrusted folder without allowing project agent hooks', async () => {
    const action = vi.fn(async () => undefined);
    const approvedResult = await run(
      { type: 'runtime', name: 'approved-project-hook', action },
      'project',
      { trusted: false, projectHooksState: 'approved' },
    );
    expect(approvedResult.success).toBe(true);
    expect(action).toHaveBeenCalledOnce();

    const agentResult = await run(
      { type: 'agent', prompt: 'check' },
      'project',
      { trusted: false, projectHooksState: 'approved' },
    );
    expect(agentResult.success).toBe(false);
    expect(agentResult.error?.message).toContain('untrusted folder');
  });

  it('blocks suppressed project hooks even when the folder is trusted', async () => {
    const action = vi.fn(async () => undefined);
    const result = await run(
      { type: 'runtime', name: 'rejected-project-hook', action },
      'project',
      { trusted: true, projectHooksState: 'suppressed' },
    );
    expect(result.success).toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  it('re-evaluates hookApprovals.json on each execution so external rejections take effect immediately', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-runner-recheck-'));
    tempDirs.push(dir);
    const approvalsPath = path.join(dir, 'hookApprovals.json');
    const prevPath = process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
    process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = approvalsPath;
    try {
      const hooks = {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo ok' }] }],
      };
      await mkdir(path.join(dir, '.qwen'), { recursive: true });
      await writeFile(
        path.join(dir, '.qwen', 'settings.json'),
        JSON.stringify({ hooks }),
      );
      const hash = hashProjectHooksBlock(hooks, { files: {}, settings: null });
      await persistHookApproval(dir, 'approved', hash, approvalsPath);

      const action = vi.fn(async () => undefined);
      const hook = { type: 'runtime', name: 'disk-checked-hook', action };
      const config = {
        isInteractive: () => true,
        isTrustedFolder: () => false,
        getWorkingDir: () => dir,
        getBuiltinSessionContext: () => ({}),
        getSetting: () => undefined,
        getHookSystem: () => ({
          getAllHooks: () => [{ config: hook, source: 'project' }],
        }),
      } as unknown as Config;

      const runner = new DaemonHookRunner(config);
      const first = await runner.executeHook(
        hook as unknown as Args[0],
        'PreToolUse' as Args[1],
        {} as Args[2],
      );
      expect(first.success).toBe(true);
      expect(action).toHaveBeenCalledTimes(1);

      // External process rewrites hookApprovals.json to rejected without reloading the child.
      await persistHookApproval(dir, 'rejected', hash, approvalsPath);
      const second = await runner.executeHook(
        hook as unknown as Args[0],
        'PreToolUse' as Args[1],
        {} as Args[2],
      );
      expect(second.success).toBe(false);
      expect(action).toHaveBeenCalledTimes(1);
    } finally {
      if (prevPath === undefined) {
        delete process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
      } else {
        process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = prevPath;
      }
    }
  });
});
