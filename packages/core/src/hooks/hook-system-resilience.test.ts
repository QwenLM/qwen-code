/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import { HookSystem } from './hookSystem.js';
import { buildHooksListing } from './hooks-listing.js';
import { getCircuitBreakerKey } from './hook-circuit-breaker.js';
import { computeHookKey } from './hook-key.js';
import { registerSkillHooks } from './registerSkillHooks.js';
import {
  HookEventName,
  HookType,
  NotificationType,
  PermissionMode,
  type CommandHookConfig,
  type HookDefinition,
} from './types.js';

let root: string | undefined;
function tmpRoot(): string {
  root ??= mkdtempSync(join(tmpdir(), 'hook-system-resilience-'));
  return root;
}
afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = undefined;
  }
});

function makeStub(options: {
  userHooks?: { [K in HookEventName]?: HookDefinition[] } & {
    disabled?: string[];
  };
  projectHooks?: { [K in HookEventName]?: HookDefinition[] } & {
    disabled?: string[];
  };
}) {
  let disabled = false;
  const stub = {
    getSessionId: () => 'session-1',
    getProjectRoot: () => tmpRoot(),
    getTargetDir: () => tmpRoot(),
    getWorkingDir: () => tmpRoot(),
    getTranscriptPath: () => join(tmpRoot(), 'transcript.jsonl'),
    getSessionSourceType: () => undefined,
    getSessionSourceId: () => undefined,
    getApprovalMode: () => 'default',
    isTrustedFolder: () => true,
    isExplicitlyTrustedFolder: () => true,
    getDisableAllHooks: () => disabled,
    isSafeMode: () => false,
    getBareMode: () => false,
    getAllowedHttpHookUrls: () => [],
    getAllowPrivateNetworkHooks: () => false,
    getSystemHooks: () => undefined,
    getUserHooks: () => options.userHooks,
    getProjectHooks: () => options.projectHooks,
    getExtensions: () => [],
    setDisabled: (value: boolean) => {
      disabled = value;
    },
  };
  return stub;
}

async function makeSystem(options: Parameters<typeof makeStub>[0] = {}) {
  const stub = makeStub(options);
  const system = new HookSystem(stub as unknown as Config);
  await system.initialize({ skipFileWatching: true });
  return {
    system,
    stub: Object.assign(stub, { getHookSystem: () => system }),
  };
}

describe.skipIf(process.platform === 'win32')(
  'HookSystem resilience wiring',
  () => {
    it('reload() clears session auto-mutes and async failure dedup signatures', async () => {
      const asyncBroken: CommandHookConfig = {
        type: HookType.Command,
        command: '/nonexistent/hook-pr1-reload-missing.sh',
        async: true,
        name: 'noisy-async',
      };
      const { system } = await makeSystem({
        userHooks: { [HookEventName.PreToolUse]: [{ hooks: [asyncBroken] }] },
      });
      const breaker = system.getHookCircuitBreaker();
      const key = getCircuitBreakerKey(asyncBroken, HookEventName.PreToolUse);
      await system.firePreToolUseEvent(
        'Bash',
        {},
        'tool-1',
        PermissionMode.Default,
      );
      await vi.waitFor(
        () => expect(system.getPendingAsyncHooks()).toHaveLength(0),
        { timeout: 15000, interval: 25 },
      );
      expect(breaker.isMuted(key, asyncBroken, HookEventName.PreToolUse)).toBe(
        true,
      );
      expect(system.getPendingAsyncOutput().messages).toHaveLength(1);

      await system.reload();
      expect(breaker.isMuted(key, asyncBroken, HookEventName.PreToolUse)).toBe(
        false,
      );

      // After reload, if it still fails, the user receives a fresh failure notice.
      await system.firePreToolUseEvent(
        'Bash',
        {},
        'tool-2',
        PermissionMode.Default,
      );
      await vi.waitFor(
        () => expect(system.getPendingAsyncHooks()).toHaveLength(0),
        { timeout: 15000, interval: 25 },
      );
      expect(system.getPendingAsyncOutput().messages).toHaveLength(1);
    });

    it('programmatically re-enabling a hook by name or stable key clears its auto-mute', async () => {
      const missingNamed: CommandHookConfig = {
        type: HookType.Command,
        command: '/nonexistent/hook-pr1-named.sh',
        name: 'noisy',
      };
      const unnamed: CommandHookConfig = {
        type: HookType.Command,
        command: '/nonexistent/hook-pr1-unnamed.sh',
      };
      const { system } = await makeSystem({
        userHooks: {
          [HookEventName.Notification]: [{ hooks: [missingNamed, unnamed] }],
        },
      });
      const breaker = system.getHookCircuitBreaker();
      const namedKey = getCircuitBreakerKey(
        missingNamed,
        HookEventName.Notification,
      );
      const unnamedBreakerKey = getCircuitBreakerKey(
        unnamed,
        HookEventName.Notification,
      );
      const unnamedStableKey = computeHookKey(
        unnamed,
        HookEventName.Notification,
      );
      breaker.recordFailure(namedKey, missingNamed, {
        hookConfig: missingNamed,
        eventName: HookEventName.Notification,
        success: false,
        outcome: 'non_blocking_error',
        exitCode: 127,
        duration: 1,
      });
      breaker.recordFailure(unnamedBreakerKey, unnamed, {
        hookConfig: unnamed,
        eventName: HookEventName.Notification,
        success: false,
        outcome: 'non_blocking_error',
        exitCode: 127,
        duration: 1,
      });
      expect(
        breaker.isMuted(namedKey, missingNamed, HookEventName.Notification),
      ).toBe(true);
      expect(
        breaker.isMuted(unnamedBreakerKey, unnamed, HookEventName.Notification),
      ).toBe(true);

      system.setHookEnabled('noisy', true);
      expect(
        breaker.isMuted(namedKey, missingNamed, HookEventName.Notification),
      ).toBe(false);
      expect(
        breaker.isMuted(unnamedBreakerKey, unnamed, HookEventName.Notification),
      ).toBe(true);

      system.setHookEnabled(unnamedStableKey, true);
      expect(
        breaker.isMuted(unnamedBreakerKey, unnamed, HookEventName.Notification),
      ).toBe(false);
    });

    it('re-enabling named and unnamed async hooks clears the dedup notice too', async () => {
      for (const hookName of ['named-recovery', undefined]) {
        const marker = join(tmpRoot(), `recovery-${hookName ?? 'unnamed'}.log`);
        const asyncBroken: CommandHookConfig = {
          type: HookType.Command,
          command: `echo ran >> "${marker}"; exit 1`,
          async: true,
          ...(hookName ? { name: hookName } : {}),
        };
        const { system } = await makeSystem({
          userHooks: { [HookEventName.PreToolUse]: [{ hooks: [asyncBroken] }] },
        });
        const breaker = system.getHookCircuitBreaker();
        const key = getCircuitBreakerKey(asyncBroken, HookEventName.PreToolUse);
        for (let i = 0; i < 3; i++) {
          await system.firePreToolUseEvent(
            'Bash',
            {},
            `recovery-before-${hookName ?? 'unnamed'}-${i}`,
            PermissionMode.Default,
          );
          await vi.waitFor(
            () => expect(system.getPendingAsyncHooks()).toHaveLength(0),
            { timeout: 15000, interval: 25 },
          );
        }
        expect(
          breaker.isMuted(key, asyncBroken, HookEventName.PreToolUse),
        ).toBe(true);
        expect(system.getPendingAsyncOutput().messages).toHaveLength(1);

        const identifier =
          hookName ?? computeHookKey(asyncBroken, HookEventName.PreToolUse);
        system.setHookEnabled(identifier, true);
        expect(
          breaker.isMuted(key, asyncBroken, HookEventName.PreToolUse),
        ).toBe(false);

        // Both named and unnamed hooks must report a fresh failure notice on the
        // next invocation after recovery, not stay silently deduplicated.
        await system.firePreToolUseEvent(
          'Bash',
          {},
          `recovery-after-${hookName ?? 'unnamed'}`,
          PermissionMode.Default,
        );
        await vi.waitFor(
          () => expect(system.getPendingAsyncHooks()).toHaveLength(0),
          { timeout: 15000, interval: 25 },
        );
        expect(system.getPendingAsyncOutput().messages).toHaveLength(1);
        expect(readFileSync(marker, 'utf8').trim().split('\n')).toHaveLength(4);
      }
    });

    it('applies hooks.disabled by stable key to session execution and listing, and resets it on reload', async () => {
      const marker = join(tmpRoot(), 'session-persisted.log');
      const config: CommandHookConfig = {
        type: HookType.Command,
        command: `touch ${marker}`,
      };
      const key = computeHookKey(config, HookEventName.PreToolUse, '*');
      const userHooks: { disabled?: string[] } = { disabled: [key] };
      const { system, stub } = await makeSystem({ userHooks });
      const manager = system.getSessionHooksManager();
      manager.addSessionHook(
        'session-1',
        HookEventName.PreToolUse,
        '*',
        config,
      );
      expect(
        manager.getHooksForEvent('session-1', HookEventName.PreToolUse),
      ).toEqual([]);
      expect(
        manager.hasHooksForEvent(HookEventName.PreToolUse, 'session-1'),
      ).toBe(false);
      expect(
        buildHooksListing(stub as unknown as Config).rows[0],
      ).toMatchObject({
        enabled: false,
        disabledReason: 'settingsDisabled',
        hookKey: key,
      });
      await system.firePreToolUseEvent(
        'Bash',
        {},
        'session-off',
        PermissionMode.Default,
      );
      expect(existsSync(marker)).toBe(false);

      delete userHooks.disabled;
      await system.reload();
      expect(
        manager.hasHooksForEvent(HookEventName.PreToolUse, 'session-1'),
      ).toBe(true);
      await system.firePreToolUseEvent(
        'Bash',
        {},
        'session-on',
        PermissionMode.Default,
      );
      expect(existsSync(marker)).toBe(true);
    });

    it('un-mutes a session hook by stable key, but refuses when disabled by settings', async () => {
      const userHooks: {
        [K in HookEventName]?: HookDefinition[];
      } & { disabled?: string[] } = {};
      const { system } = await makeSystem({ userHooks });
      const config: CommandHookConfig = {
        type: HookType.Command,
        command: '/nonexistent/hook-pr1-skill-guard.sh',
        name: 'skill-guard',
      };
      const stableKey = computeHookKey(
        config,
        HookEventName.Notification,
        'idle_prompt',
      );
      system
        .getSessionHooksManager()
        .addSessionHook(
          'session-1',
          HookEventName.Notification,
          'idle_prompt',
          config,
        );
      const key = getCircuitBreakerKey(config, HookEventName.Notification);

      // When disabled via hooks.disabled, setHookEnabled must refuse to un-mute.
      userHooks.disabled = [stableKey];
      await system.reload();
      system.getHookCircuitBreaker().recordFailure(key, config, {
        hookConfig: config,
        eventName: HookEventName.Notification,
        success: false,
        outcome: 'non_blocking_error',
        exitCode: 127,
        duration: 1,
      });
      expect(
        system
          .getHookCircuitBreaker()
          .isMuted(key, config, HookEventName.Notification),
      ).toBe(true);
      system.setHookEnabled(stableKey, true);
      expect(
        system
          .getHookCircuitBreaker()
          .isMuted(key, config, HookEventName.Notification),
      ).toBe(true);

      // Removing from hooks.disabled and reloading restores programmatic un-mute.
      userHooks.disabled = [];
      await system.reload();
      system.getHookCircuitBreaker().recordFailure(key, config, {
        hookConfig: config,
        eventName: HookEventName.Notification,
        success: false,
        outcome: 'non_blocking_error',
        exitCode: 127,
        duration: 1,
      });
      expect(
        system
          .getHookCircuitBreaker()
          .isMuted(key, config, HookEventName.Notification),
      ).toBe(true);
      system.setHookEnabled(stableKey, true);
      expect(
        system
          .getHookCircuitBreaker()
          .isMuted(key, config, HookEventName.Notification),
      ).toBe(false);
    });

    it('clears a recovered session hook async failure notice', async () => {
      const { system } = await makeSystem();
      const config: CommandHookConfig = {
        type: HookType.Command,
        command: 'exit 127',
        async: true,
        name: 'async-skill-guard',
      };
      system
        .getSessionHooksManager()
        .addSessionHook('session-1', HookEventName.PreToolUse, 'Bash', config);
      const fire = async (toolUseId: string) => {
        await system.firePreToolUseEvent(
          'Bash',
          {},
          toolUseId,
          PermissionMode.Default,
        );
        await vi.waitFor(
          () => expect(system.getPendingAsyncHooks()).toHaveLength(0),
          { timeout: 15000, interval: 25 },
        );
        expect(system.getPendingAsyncOutput().messages).toHaveLength(1);
      };
      await fire('before-session-recovery');

      system.setHookEnabled('async-skill-guard', true);
      await fire('after-session-recovery');
    });

    it('auto-muted hooks emit no progress events or outputs on subsequent fires', async () => {
      const progressEvents: unknown[] = [];
      const stub = {
        ...makeStub({
          userHooks: {
            [HookEventName.Notification]: [
              {
                hooks: [
                  {
                    type: HookType.Command,
                    command: '/nonexistent/hook-pr1-notify-missing.sh',
                    name: 'bad-notify',
                  },
                ],
              },
            ],
          },
        }),
        getMessageBus: () => ({
          publish: (event: unknown) => progressEvents.push(event),
        }),
      };
      const system = new HookSystem(stub as unknown as Config);
      await system.initialize({ skipFileWatching: true });

      await system.fireNotificationEvent('hello', NotificationType.IdlePrompt);
      const firstCount = progressEvents.length;
      expect(firstCount).toBeGreaterThan(0);

      // Second fire: already auto-muted, so neither progress events nor outputs fire.
      const second = await system.fireNotificationEvent(
        'hello',
        NotificationType.IdlePrompt,
      );
      expect(progressEvents.length).toBe(firstCount);
      expect(second).toBeUndefined();
    });

    it('disabled session hooks stay listed, do not trigger hasHooksForEvent, and do not duplicate on skill reload', async () => {
      const { system } = await makeSystem();
      const manager = system.getSessionHooksManager();
      const skill = {
        name: 'demo-skill',
        description: 'demo',
        level: 'user' as const,
        filePath: join(tmpRoot(), 'SKILL.md'),
        body: '',
        skillRoot: tmpRoot(),
        hooks: {
          [HookEventName.PreToolUse]: [
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: HookType.Command,
                  command: 'echo off',
                  enabled: false,
                } as CommandHookConfig,
              ],
            },
          ],
        },
      };
      expect(registerSkillHooks(manager, 'session-1', skill)).toBe(1);
      // Re-registering the same skill must deduplicate the disabled hook too.
      expect(registerSkillHooks(manager, 'session-1', skill)).toBe(0);
      expect(manager.getAllSessionHooks('session-1')).toHaveLength(1);
      expect(
        manager.getHooksForEvent('session-1', HookEventName.PreToolUse),
      ).toEqual([]);
      expect(
        manager.hasHooksForEvent(HookEventName.PreToolUse, 'session-1'),
      ).toBe(false);
      expect(
        system.hasHooksForEvent(HookEventName.PreToolUse, 'session-1'),
      ).toBe(false);
    });

    it('a live disableAllHooks toggle stops events without a restart', async () => {
      const marker = join(tmpRoot(), 'ran');
      const touchHook: CommandHookConfig = {
        type: HookType.Command,
        command: `touch ${marker}`,
        name: 'touch',
      };
      const { system, stub } = await makeSystem({
        userHooks: { [HookEventName.PreToolUse]: [{ hooks: [touchHook] }] },
      });
      expect(system.hasHooksForEvent(HookEventName.PreToolUse)).toBe(true);
      expect(
        system.hasHooksMatchingTool(HookEventName.PreToolUse, 'Bash'),
      ).toBe(true);

      stub.setDisabled(true);
      expect(system.hasHooksForEvent(HookEventName.PreToolUse)).toBe(false);
      expect(
        system.hasHooksMatchingTool(HookEventName.PreToolUse, 'Bash'),
      ).toBe(false);
      await system.firePreToolUseEvent(
        'Bash',
        {},
        'tool-1',
        PermissionMode.Default,
      );
      expect(existsSync(marker)).toBe(false);

      stub.setDisabled(false);
      expect(system.hasHooksForEvent(HookEventName.PreToolUse)).toBe(true);
      await system.firePreToolUseEvent(
        'Bash',
        {},
        'tool-2',
        PermissionMode.Default,
      );
      expect(existsSync(marker)).toBe(true);
    });

    it('retains async failure signatures when setHookEnabled refuses a persistently disabled hook', async () => {
      const asyncBroken: CommandHookConfig = {
        type: HookType.Command,
        command: 'exit 1',
        async: true,
        name: 'persisted-off',
      };
      const userHooks: {
        [K in HookEventName]?: HookDefinition[];
      } & { disabled?: string[] } = {
        [HookEventName.PreToolUse]: [{ hooks: [asyncBroken] }],
      };
      const { system } = await makeSystem({ userHooks });
      await system.firePreToolUseEvent(
        'Bash',
        {},
        's2-before',
        PermissionMode.Default,
      );
      await vi.waitFor(
        () => expect(system.getPendingAsyncHooks()).toHaveLength(0),
        { timeout: 15000, interval: 25 },
      );
      const asyncRegistry = (
        system as unknown as {
          hookRunner: {
            getAsyncRegistry(): {
              emittedFailureSignatures: Set<string>;
            };
          };
        }
      ).hookRunner.getAsyncRegistry();
      expect(asyncRegistry.emittedFailureSignatures.size).toBe(1);

      // Persistently disable via settings and reload (simulate a fresh
      // signature recorded while persistently disabled).
      userHooks.disabled = ['persisted-off'];
      await system.reload();
      const breakerKey = getCircuitBreakerKey(
        asyncBroken,
        HookEventName.PreToolUse,
      );
      asyncRegistry.emittedFailureSignatures.add(
        `session-1\0${breakerKey}\0synthetic`,
      );
      system.setHookEnabled('persisted-off', true);
      expect(asyncRegistry.emittedFailureSignatures.size).toBe(1);

      // Removing the persistent disable and reloading lets recovery clear it.
      userHooks.disabled = [];
      await system.reload();
      asyncRegistry.emittedFailureSignatures.add(
        `session-1\0${breakerKey}\0synthetic`,
      );
      system.setHookEnabled('persisted-off', true);
      expect(asyncRegistry.emittedFailureSignatures.size).toBe(0);
    });
  },
);
