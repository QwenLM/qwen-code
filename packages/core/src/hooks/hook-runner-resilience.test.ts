/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HookRunner } from './hookRunner.js';
import {
  getHookKey,
  HookEventName,
  HookType,
  type CommandHookConfig,
  type HookInput,
} from './types.js';

const input: HookInput = {
  session_id: 'session-1',
  transcript_path: '/tmp/transcript.jsonl',
  cwd: '/tmp',
  hook_event_name: HookEventName.PreToolUse,
  timestamp: new Date().toISOString(),
};

function asyncCommand(command: string, name: string): CommandHookConfig {
  return { type: HookType.Command, command, async: true, name };
}

async function drain(runner: HookRunner): Promise<void> {
  await vi.waitFor(
    () => {
      expect(runner.getAsyncRegistry().getPendingHooks()).toHaveLength(0);
    },
    { timeout: 15000, interval: 25 },
  );
}

describe('async hook failure reporting', () => {
  it('names the exit code instead of "Unknown error" (exit 127, no output)', async () => {
    const runner = new HookRunner();
    const config = asyncCommand('exit 127', 'broken-127');
    const launched = await runner.executeHook(
      config,
      HookEventName.PreToolUse,
      input,
    );
    expect(launched.isAsync).toBe(true);
    await drain(runner);
    const { messages } = runner.getAsyncRegistry().getPendingOutput();
    expect(messages).toHaveLength(1);
    expect(messages[0].message).toContain('exit code 127');
    expect(messages[0].message).not.toContain('Unknown error');
  });

  it('includes the first non-empty stderr line, truncated', async () => {
    const runner = new HookRunner();
    const config = asyncCommand(
      'echo "boom: missing tool" >&2; echo second >&2; exit 3',
      'broken-stderr',
    );
    await runner.executeHook(config, HookEventName.PreToolUse, input);
    await drain(runner);
    const { messages } = runner.getAsyncRegistry().getPendingOutput();
    expect(messages).toHaveLength(1);
    expect(messages[0].message).toContain('exit code 3');
    expect(messages[0].message).toContain('boom: missing tool');
    expect(messages[0].message).not.toContain('second');
  });

  it('reports an identical repeated failure only once per session', async () => {
    const runner = new HookRunner();
    const config = asyncCommand('exit 1', 'repeat-fail');
    for (let i = 0; i < 2; i++) {
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      await drain(runner);
    }
    const { messages } = runner.getAsyncRegistry().getPendingOutput();
    expect(messages).toHaveLength(1);
    expect(messages[0].message).toContain('exit code 1');
  });

  it('a different error signature is still reported', async () => {
    const runner = new HookRunner();
    await runner.executeHook(
      asyncCommand('exit 1', 'sig-a'),
      HookEventName.PreToolUse,
      input,
    );
    await drain(runner);
    await runner.executeHook(
      asyncCommand('exit 4', 'sig-a'),
      HookEventName.PreToolUse,
      input,
    );
    await drain(runner);
    const { messages } = runner.getAsyncRegistry().getPendingOutput();
    expect(messages).toHaveLength(2);
  });
});

describe('HookRunner circuit breaker integration', () => {
  it('mutes immediately on ENOENT and skips later executions', async () => {
    const runner = new HookRunner();
    const config: CommandHookConfig = {
      type: HookType.Command,
      command: '/nonexistent/hook-pr1-enoent-executable',
      args: [],
      async: true,
      name: 'enoent-hook',
    };
    await runner.executeHook(config, HookEventName.PreToolUse, input);
    await drain(runner);
    const key = getHookKey(config, HookEventName.PreToolUse);
    expect(runner.getCircuitBreaker().isMuted(key)).toBe(true);
    expect(runner.getCircuitBreaker().getMuteState(key)?.reason).toBe(
      'missing',
    );

    const skipped = await runner.executeHook(
      config,
      HookEventName.PreToolUse,
      input,
    );
    expect(skipped.success).toBe(true);
    expect(skipped.duration).toBe(0);
    expect(skipped.isAsync).toBeUndefined();
    expect(runner.getAsyncRegistry().getPendingHooks()).toHaveLength(0);
  });

  it('auto-mutes a sync hook after 3 consecutive failures; the 4th call skips', async () => {
    const runner = new HookRunner();
    const config: CommandHookConfig = {
      type: HookType.Command,
      command: 'exit 1',
      name: 'flaky',
    };
    for (let i = 0; i < 3; i++) {
      const result = await runner.executeHook(
        config,
        HookEventName.PreToolUse,
        input,
      );
      expect(result.success).toBe(false);
    }
    const key = getHookKey(config, HookEventName.PreToolUse);
    expect(runner.getCircuitBreaker().isMuted(key)).toBe(true);
    expect(runner.getCircuitBreaker().getMuteState(key)?.reason).toBe(
      'consecutiveFailures',
    );
    const skipped = await runner.executeHook(
      config,
      HookEventName.PreToolUse,
      input,
    );
    expect(skipped.success).toBe(true);
    expect(skipped.duration).toBe(0);
    expect(skipped.output?.continue).toBe(true);
  });

  it('never auto-mutes an onFailure:block hook (fail-closed negative witness)', async () => {
    const runner = new HookRunner();
    const config: CommandHookConfig = {
      type: HookType.Command,
      command: 'exit 1',
      name: 'blocker',
      onFailure: 'block',
    };
    for (let i = 0; i < 5; i++) {
      const result = await runner.executeHook(
        config,
        HookEventName.PreToolUse,
        input,
      );
      expect(result.success).toBe(false);
      expect(result.outcome).toBe('blocking');
    }
    expect(
      runner
        .getCircuitBreaker()
        .isMuted(getHookKey(config, HookEventName.PreToolUse)),
    ).toBe(false);
  });

  it('a success between failures resets the streak', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hook-runner-streak-'));
    const marker = join(root, 'ok');
    const runner = new HookRunner();
    // One identity whose exit depends on a marker file, so a real success
    // lands on the same breaker key as the failures around it.
    const config: CommandHookConfig = {
      type: HookType.Command,
      command: `test -f ${marker} && exit 0 || exit 1`,
      name: 'intermittent',
    };
    const key = getHookKey(config, HookEventName.PreToolUse);
    try {
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      writeFileSync(marker, '');
      const success = await runner.executeHook(
        config,
        HookEventName.PreToolUse,
        input,
      );
      expect(success.success).toBe(true);
      rmSync(marker);
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      expect(runner.getCircuitBreaker().isMuted(key)).toBe(false);
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      expect(runner.getCircuitBreaker().isMuted(key)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
