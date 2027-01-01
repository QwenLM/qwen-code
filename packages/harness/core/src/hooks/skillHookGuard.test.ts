/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { HookRunner } from './hookRunner.js';
import { HookEventName, HookType, type HookInput } from './types.js';
import { invalidateSkillHook, setSkillHookGuard } from './skillHookGuard.js';
import type { Config } from '../config/config.js';

describe('skill hook dispatch gate', () => {
  it('does not start a queued runtime hook removed while waiting for settings', async () => {
    let resume!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const action = vi.fn();
    const hook = {
      type: HookType.Runtime,
      name: 'queued-skill',
      action,
    } as const;
    setSkillHookGuard(hook, {
      wait: () => {
        started();
        return gate;
      },
      assert: () => {},
    });
    const runner = new HookRunner({ isInteractive: () => false } as Config);
    const executing = runner.executeHook(
      hook,
      HookEventName.PreToolUse,
      {} as HookInput,
    );
    await waiting;
    invalidateSkillHook(hook);
    resume();
    const result = await executing;
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('removed');
    expect(action).not.toHaveBeenCalled();
  });
});
