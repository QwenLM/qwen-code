/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  hook_event_name: HookEventName.Notification,
  timestamp: new Date().toISOString(),
};

const ALL_BLOCKING_CAPABLE_EVENTS: HookEventName[] = [
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolBatch,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.PreCompact,
  HookEventName.PermissionRequest,
  HookEventName.TodoCreated,
  HookEventName.Stop,
  HookEventName.SubagentStop,
  HookEventName.PostToolUseFailure,
  HookEventName.TodoCompleted,
];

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
    it('reports actionable failure instead of "Unknown error" on silent exit 127', async () => {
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
      expect(messages[0].message).toContain('command not found');
      expect(messages[0].message).not.toContain('Unknown error');
    });

    it('includes sanitized stderr detail without leaking "Unknown error"', async () => {
      const runner = new HookRunner();
      const config = asyncCommand(
        'echo "boom: missing tool" >&2; echo second >&2; exit 3',
        'broken-stderr',
      );
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      await drain(runner);
      const { messages } = runner.getAsyncRegistry().getPendingOutput();
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('boom: missing tool');
      expect(messages[0].message).not.toContain('Unknown error');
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
      expect(messages[0].message).toContain('Hook exited with code 1');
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

    it('strips ANSI and control characters from the stderr detail', async () => {
      const runner = new HookRunner();
      const config = asyncCommand(
        'printf "\\033[31m\\033[0m\\n\\033[31mred error\\033[0m\\n" >&2; exit 3',
        'ansi-stderr',
      );
      await runner.executeHook(config, HookEventName.PreToolUse, input);
      await drain(runner);
      const { messages } = runner.getAsyncRegistry().getPendingOutput();
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toContain('red error');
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
      expect(
        runner.getAsyncRegistry().getPendingOutput().messages,
      ).toHaveLength(2);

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
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(key, config, HookEventName.PreToolUse),
      ).toBe(true);
      expect(
        runner
          .getCircuitBreaker()
          .getMuteState(key, config, HookEventName.PreToolUse)?.reason,
      ).toBe('missing');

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

    it('auto-mutes an eligible observational sync hook after 3 consecutive failures; the 4th call skips', async () => {
      const runner = new HookRunner();
      const config: CommandHookConfig = {
        type: HookType.Command,
        command: 'exit 1',
        name: 'flaky',
      };
      for (let i = 0; i < 3; i++) {
        const result = await runner.executeHook(
          config,
          HookEventName.Notification,
          input,
        );
        expect(result.success).toBe(false);
      }
      const key = getCircuitBreakerKey(config, HookEventName.Notification);
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(key, config, HookEventName.Notification),
      ).toBe(true);
      expect(
        runner
          .getCircuitBreaker()
          .getMuteState(key, config, HookEventName.Notification)?.reason,
      ).toBe('consecutiveFailures');
      const skipped = await runner.executeHook(
        config,
        HookEventName.Notification,
        input,
      );
      expect(skipped.success).toBe(true);
      expect(skipped.duration).toBe(0);
      expect(skipped.output).toBeUndefined();
    });

    it('executes the 4th exit-2 denial after 3 transient failures on every blocking-capable event', async () => {
      const root = mkdtempSync(join(tmpdir(), 'hook-runner-blocking-events-'));
      try {
        for (const eventName of ALL_BLOCKING_CAPABLE_EVENTS) {
          const runner = new HookRunner();
          const counter = join(root, `${eventName}.count`);
          const script = join(root, `${eventName}.sh`);
          writeFileSync(
            script,
            `#!/bin/sh\nn=$(wc -l < "${counter}" 2>/dev/null || printf 0)\nprintf 'run\\n' >> "${counter}"\nif [ "$n" -lt 3 ]; then exit 1; fi\necho "denied-${eventName}" >&2\nexit 2\n`,
            { mode: 0o755 },
          );
          const config: CommandHookConfig = {
            type: HookType.Command,
            command: '/bin/sh',
            args: [script],
            name: `guard-${eventName}`,
          };
          for (let i = 0; i < 3; i++) {
            const failRes = await runner.executeHook(config, eventName, {
              ...input,
              hook_event_name: eventName,
            });
            expect(failRes.success).toBe(false);
          }
          const denyRes = await runner.executeHook(config, eventName, {
            ...input,
            hook_event_name: eventName,
          });
          expect(denyRes.outcome).toBe('blocking');
          expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(
            4,
          );
          expect(
            runner
              .getCircuitBreaker()
              .isMuted(
                getCircuitBreakerKey(config, eventName),
                config,
                eventName,
              ),
          ).toBe(false);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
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
          HookEventName.PostToolUse,
          input,
        );
        expect(result.success).toBe(false);
        expect(result.outcome).toBe('blocking');
      }
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(
            getCircuitBreakerKey(config, HookEventName.PostToolUse),
            config,
            HookEventName.PostToolUse,
          ),
      ).toBe(false);
    });

    it('does not cross-mute the same missing command on a different observational event', async () => {
      const runner = new HookRunner();
      const shared: CommandHookConfig = {
        type: HookType.Command,
        command: '/nonexistent/hook-pr1-event-isolation.sh',
      };
      await runner.executeHook(shared, HookEventName.Notification, input);
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(
            getCircuitBreakerKey(shared, HookEventName.Notification),
            shared,
            HookEventName.Notification,
          ),
      ).toBe(true);

      // SessionStart with the exact same command still executes (not muted by Notification).
      const startResult = await runner.executeHook(
        shared,
        HookEventName.SessionStart,
        input,
      );
      expect(startResult.success).toBe(false);
      expect(startResult.exitCode).toBe(127);
    });

    it('waits for 3 failures on exit 127 when the hook executable itself exists (inner command missing)', async () => {
      const runner = new HookRunner();
      const innerMissing: CommandHookConfig = {
        type: HookType.Command,
        command: 'sh -c "definitely_not_a_real_inner_cmd_xyz"',
        name: 'inner-127',
      };
      const key = getCircuitBreakerKey(
        innerMissing,
        HookEventName.Notification,
      );
      await runner.executeHook(innerMissing, HookEventName.Notification, input);
      await runner.executeHook(innerMissing, HookEventName.Notification, input);
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(key, innerMissing, HookEventName.Notification),
      ).toBe(false);
      await runner.executeHook(innerMissing, HookEventName.Notification, input);
      expect(
        runner
          .getCircuitBreaker()
          .isMuted(key, innerMissing, HookEventName.Notification),
      ).toBe(true);
      expect(
        runner
          .getCircuitBreaker()
          .getMuteState(key, innerMissing, HookEventName.Notification)?.message,
      ).toContain('a command invoked by the hook was not found');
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
            HookEventName.PreToolUse,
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
            HookEventName.PreToolUse,
          ),
      ).toBe(false);
    });

    it('a success between failures resets the streak', async () => {
      const root = mkdtempSync(join(tmpdir(), 'hook-runner-streak-'));
      const marker = join(root, 'ok');
      const runner = new HookRunner();
      const config: CommandHookConfig = {
        type: HookType.Command,
        command: `test -f ${marker} && exit 0 || exit 1`,
        name: 'intermittent',
      };
      const key = getCircuitBreakerKey(config, HookEventName.Notification);
      try {
        await runner.executeHook(config, HookEventName.Notification, input);
        await runner.executeHook(config, HookEventName.Notification, input);
        writeFileSync(marker, '');
        const success = await runner.executeHook(
          config,
          HookEventName.Notification,
          input,
        );
        expect(success.success).toBe(true);
        rmSync(marker);
        await runner.executeHook(config, HookEventName.Notification, input);
        await runner.executeHook(config, HookEventName.Notification, input);
        expect(
          runner
            .getCircuitBreaker()
            .isMuted(key, config, HookEventName.Notification),
        ).toBe(false);
        await runner.executeHook(config, HookEventName.Notification, input);
        expect(
          runner
            .getCircuitBreaker()
            .isMuted(key, config, HookEventName.Notification),
        ).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('auto-mutes an observational HTTP hook after 3 real HTTP 500s while never muting an onFailure:block HTTP hook', async () => {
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
            HookEventName.Notification,
            input,
          );
        }
        expect(hits).toBe(3);
        expect(
          runner
            .getCircuitBreaker()
            .isMuted(
              getCircuitBreakerKey(nonBlocking, HookEventName.Notification),
              nonBlocking,
              HookEventName.Notification,
            ),
        ).toBe(true);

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
            HookEventName.PostToolUse,
            input,
          );
          expect(res.outcome).toBe('blocking');
        }
        expect(hits).toBe(5);
        expect(
          runner
            .getCircuitBreaker()
            .isMuted(
              getCircuitBreakerKey(blocking, HookEventName.PostToolUse),
              blocking,
              HookEventName.PostToolUse,
            ),
        ).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  },
);
