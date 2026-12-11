/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import { HookRunner } from './hookRunner.js';
import { getCircuitBreakerKey } from './hook-circuit-breaker.js';
import {
  HookEventName,
  HookType,
  type CommandHookConfig,
  type HttpHookConfig,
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

describe.skipIf(process.platform === 'win32')(
  'async hook failure reporting',
  () => {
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

    it('strips ANSI and control characters from the stderr summary line', async () => {
      const runner = new HookRunner();
      const config = asyncCommand(
        'printf "\\033[31m\\033[0m\\n\\033[31mred error\\033[0m\\n" >&2; exit 3',
        'ansi-stderr',
      );
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      await drain(runner);
      const { messages } = runner.getAsyncRegistry().getPendingOutput();
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('exit code 3: red error');
      expect(messages[0].message).not.toContain('\x1b');
    });

    it('keeps distinct exec-form hooks with shared executable separate in dedup and resets on clearSession', async () => {
      const runner = new HookRunner();
      const hookA: CommandHookConfig = {
        type: HookType.Command,
        command: 'sh',
        args: ['-c', 'exit 1'],
        async: true,
      };
      const hookB: CommandHookConfig = {
        type: HookType.Command,
        command: 'sh',
        args: ['-c', 'true && exit 1'],
        async: true,
      };
      await runner.executeHook(hookA, HookEventName.PreToolUse, input);
      await drain(runner);
      await runner.executeHook(hookB, HookEventName.PreToolUse, input);
      await drain(runner);
      // Both hooks share `command: 'sh'` and fail with identical exit-code text,
      // yet each reports once because dedup keys on per-hook identity.
      expect(
        runner.getAsyncRegistry().getPendingOutput().messages,
      ).toHaveLength(2);

      // Repeating hookA in the same session stays deduplicated; clearSession
      // forgets that session's signatures so a fresh notice is emitted again.
      await runner.executeHook(hookA, HookEventName.PreToolUse, input);
      await drain(runner);
      expect(
        runner.getAsyncRegistry().getPendingOutput().messages,
      ).toHaveLength(0);

      runner.getAsyncRegistry().clearSession(input.session_id);
      await runner.executeHook(hookA, HookEventName.PreToolUse, input);
      await drain(runner);
      expect(
        runner.getAsyncRegistry().getPendingOutput().messages,
      ).toHaveLength(1);
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'HookRunner circuit breaker integration',
  () => {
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
      const key = getCircuitBreakerKey(config, HookEventName.PreToolUse);
      expect(runner.getCircuitBreaker().isMuted(key, config)).toBe(true);
      expect(runner.getCircuitBreaker().getMuteState(key, config)?.reason).toBe(
        'missing',
      );

      const skipped = await runner.executeHook(
        config,
        HookEventName.PreToolUse,
        input,
      );
      expect(skipped.success).toBe(true);
      expect(skipped.duration).toBe(0);
      expect(skipped.output).toBeUndefined();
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
      const key = getCircuitBreakerKey(config, HookEventName.PreToolUse);
      expect(runner.getCircuitBreaker().isMuted(key, config)).toBe(true);
      expect(runner.getCircuitBreaker().getMuteState(key, config)?.reason).toBe(
        'consecutiveFailures',
      );
      const skipped = await runner.executeHook(
        config,
        HookEventName.PreToolUse,
        input,
      );
      expect(skipped.success).toBe(true);
      expect(skipped.duration).toBe(0);
      expect(skipped.output).toBeUndefined();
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
          .isMuted(
            getCircuitBreakerKey(config, HookEventName.PreToolUse),
            config,
          ),
      ).toBe(false);
    });

    it('does not cross-mute the same command on a different event', async () => {
      const runner = new HookRunner();
      const shared: CommandHookConfig = {
        type: HookType.Command,
        command: 'exit 127',
      };
      await runner.executeHook(shared, HookEventName.PostToolUse, input);
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(
            getCircuitBreakerKey(shared, HookEventName.PostToolUse),
            shared,
          ),
      ).toBe(true);

      // PreToolUse with the exact same command still executes (not muted by PostToolUse).
      const preResult = await runner.executeHook(
        shared,
        HookEventName.PreToolUse,
        input,
      );
      expect(preResult.success).toBe(false);
      expect(preResult.exitCode).toBe(127);
    });

    it('mutes an async hook exiting 2 after 3 failures, while never muting a sync exit-2 block', async () => {
      const runner = new HookRunner();
      const asyncExit2 = asyncCommand('exit 2', 'async-exit-2');
      for (let i = 0; i < 3; i++) {
        await runner.executeHook(asyncExit2, HookEventName.PreToolUse, input);
        await drain(runner);
      }
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(
            getCircuitBreakerKey(asyncExit2, HookEventName.PreToolUse),
            asyncExit2,
          ),
      ).toBe(true);

      const syncExit2: CommandHookConfig = {
        type: HookType.Command,
        command: 'echo blocked >&2; exit 2',
        name: 'sync-exit-2',
      };
      for (let i = 0; i < 4; i++) {
        const result = await runner.executeHook(
          syncExit2,
          HookEventName.PreToolUse,
          input,
        );
        expect(result.outcome).toBe('blocking');
      }
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(
            getCircuitBreakerKey(syncExit2, HookEventName.PreToolUse),
            syncExit2,
          ),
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
      const key = getCircuitBreakerKey(config, HookEventName.PreToolUse);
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
        expect(runner.getCircuitBreaker().isMuted(key, config)).toBe(false);
        await runner.executeHook(config, HookEventName.PreToolUse, input);
        expect(runner.getCircuitBreaker().isMuted(key, config)).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('auto-mutes a non-blocking HTTP hook after 3 real HTTP 500s while never muting an onFailure:block HTTP hook', async () => {
      let hits = 0;
      const server = createServer((_req, res) => {
        hits++;
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('server error');
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const url = `http://127.0.0.1:${port}/hook`;
      const stubConfig = {
        getAllowPrivateNetworkHooks: () => true,
      } as unknown as Config;
      const runner = new HookRunner([`http://127.0.0.1:${port}/*`], stubConfig);
      try {
        const nonBlocking: HttpHookConfig = {
          type: HookType.Http,
          url,
          name: 'http-500',
        };
        for (let i = 0; i < 4; i++) {
          await runner.executeHook(
            nonBlocking,
            HookEventName.PreToolUse,
            input,
          );
        }
        // 3 failures hit the server and tripped the breaker; the 4th skipped.
        expect(hits).toBe(3);
        expect(
          runner
            .getCircuitBreaker()
            .isMuted(
              getCircuitBreakerKey(nonBlocking, HookEventName.PreToolUse),
              nonBlocking,
            ),
        ).toBe(true);

        // Fail-closed negative witness: onFailure:block HTTP hook keeps hitting
        // the server and blocking on every call.
        hits = 0;
        const blocking: HttpHookConfig = {
          type: HookType.Http,
          url,
          name: 'http-block',
          onFailure: 'block',
        };
        for (let i = 0; i < 5; i++) {
          const res = await runner.executeHook(
            blocking,
            HookEventName.PreToolUse,
            input,
          );
          expect(res.outcome).toBe('blocking');
        }
        expect(hits).toBe(5);
        expect(
          runner
            .getCircuitBreaker()
            .isMuted(
              getCircuitBreakerKey(blocking, HookEventName.PreToolUse),
              blocking,
            ),
        ).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  },
);
