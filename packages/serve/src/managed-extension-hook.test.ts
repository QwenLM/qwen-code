/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXECUTION_POLICY_BWRAP_PATH_ENV,
  EXECUTION_POLICY_ENABLED_ENV,
} from '@qwen-code/qwen-code-core/services/shell-execution-policy.js';
import type { HookRunner } from '@qwen-code/qwen-code-core/hooks/hookRunner.js';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { executeManagedExtensionCommandHook } from './managed-extension-hook.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';

describe('executeManagedExtensionCommandHook executionPolicy', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('fails closed before allocating a process owner when execution policy cannot launch', async () => {
    vi.stubEnv(EXECUTION_POLICY_ENABLED_ENV, '1');
    vi.stubEnv(EXECUTION_POLICY_BWRAP_PATH_ENV, '/nonexistent/bwrap');

    const start = vi.fn();
    const owners = {
      start,
      stop: vi.fn(),
    } as unknown as ManagedExtensionProcessOwners;
    const runner = {
      commandInvocation: () => ({
        executable: '/bin/sh',
        args: ['-c', 'echo should-not-run'],
        env: { PATH: '/usr/bin:/bin' },
        cwd: '/mnt/workspace/sessions/s1',
      }),
    } as unknown as HookRunner;

    const result = await executeManagedExtensionCommandHook(
      runner,
      owners,
      's1',
      1,
      { type: HookType.Command, command: 'echo should-not-run', timeout: 5 },
      {
        session_id: 's1',
        transcript_path: '',
        cwd: '/mnt/workspace/sessions/s1',
        hook_event_name: HookEventName.PreToolUse,
        timestamp: new Date().toISOString(),
        tool_name: 'Bash',
        tool_input: {},
      },
      new AbortController().signal,
      { PATH: '/usr/bin:/bin' },
    );

    expect(result.success).toBe(false);
    expect(result.processTreeDrained).toBe(true);
    expect(start).not.toHaveBeenCalled();
  });
});
