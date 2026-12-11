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
import { getCircuitBreakerKey } from './hook-circuit-breaker.js';
import { computeHookKey } from './hook-key.js';
import { registerSkillHooks } from './registerSkillHooks.js';
import {
  HookEventName,
  HookType,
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
  userHooks?: { [K in HookEventName]?: HookDefinition[] };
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
    getAllowedHttpHookUrls: () => [],
    getAllowPrivateNetworkHooks: () => false,
    getSystemHooks: () => undefined,
    getUserHooks: () => options.userHooks,
    getProjectHooks: () => undefined,
    getExtensions: () => [],
    setDisabled: (value: boolean) => {
      disabled = value;
    },
  };
  return stub;
}

const hook: CommandHookConfig = {
  type: HookType.Command,
  command: 'exit 1',
  name: 'noisy',
};

async function makeSystem(
  options: { userHooks?: { [K in HookEventName]?: HookDefinition[] } } = {},
) {
  const stub = makeStub(options);
  const system = new HookSystem(stub as unknown as Config);
  await system.initialize({ skipFileWatching: true });
  return { system, stub };
}

describe('HookSystem resilience wiring', () => {
  it('reload() clears session auto-mutes and async failure dedup signatures', async () => {
    const asyncBroken: CommandHookConfig = {
      type: HookType.Command,
      command: 'exit 127',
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
    expect(breaker.isMuted(key, asyncBroken)).toBe(true);
    expect(system.getPendingAsyncOutput().messages).toHaveLength(1);

    await system.reload();
    expect(breaker.isMuted(key, asyncBroken)).toBe(false);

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
    const unnamed: CommandHookConfig = {
      type: HookType.Command,
      command: 'exit 127',
    };
    const { system } = await makeSystem({
      userHooks: {
        [HookEventName.PreToolUse]: [{ hooks: [hook, unnamed] }],
      },
    });
    const breaker = system.getHookCircuitBreaker();
    const namedKey = getCircuitBreakerKey(hook, HookEventName.PreToolUse);
    const unnamedBreakerKey = getCircuitBreakerKey(
      unnamed,
      HookEventName.PreToolUse,
    );
    const unnamedStableKey = computeHookKey(unnamed, HookEventName.PreToolUse);
    breaker.recordFailure(namedKey, hook, {
      hookConfig: hook,
      eventName: HookEventName.PreToolUse,
      success: false,
      outcome: 'non_blocking_error',
      exitCode: 127,
      duration: 1,
    });
    breaker.recordFailure(unnamedBreakerKey, unnamed, {
      hookConfig: unnamed,
      eventName: HookEventName.PreToolUse,
      success: false,
      outcome: 'non_blocking_error',
      exitCode: 127,
      duration: 1,
    });
    expect(breaker.isMuted(namedKey, hook)).toBe(true);
    expect(breaker.isMuted(unnamedBreakerKey, unnamed)).toBe(true);

    system.setHookEnabled('noisy', true);
    expect(breaker.isMuted(namedKey, hook)).toBe(false);
    expect(breaker.isMuted(unnamedBreakerKey, unnamed)).toBe(true);

    system.setHookEnabled(unnamedStableKey, true);
    expect(breaker.isMuted(unnamedBreakerKey, unnamed)).toBe(false);
  });

  it('re-enabling named and unnamed async hooks clears the dedup notice too', async () => {
    for (const hookName of ['named-recovery', undefined]) {
      const marker = join(tmpRoot(), `recovery-${hookName ?? 'unnamed'}.log`);
      const asyncBroken: CommandHookConfig = {
        type: HookType.Command,
        command: `echo ran >> "${marker}"; exit 127`,
        async: true,
        ...(hookName ? { name: hookName } : {}),
      };
      const { system } = await makeSystem({
        userHooks: { [HookEventName.PreToolUse]: [{ hooks: [asyncBroken] }] },
      });
      const breaker = system.getHookCircuitBreaker();
      const key = getCircuitBreakerKey(asyncBroken, HookEventName.PreToolUse);
      await system.firePreToolUseEvent(
        'Bash',
        {},
        `recovery-before-${hookName ?? 'unnamed'}`,
        PermissionMode.Default,
      );
      await vi.waitFor(
        () => expect(system.getPendingAsyncHooks()).toHaveLength(0),
        { timeout: 15000, interval: 25 },
      );
      expect(breaker.isMuted(key, asyncBroken)).toBe(true);
      expect(system.getPendingAsyncOutput().messages).toHaveLength(1);

      const identifier =
        hookName ?? computeHookKey(asyncBroken, HookEventName.PreToolUse);
      system.setHookEnabled(identifier, true);
      expect(breaker.isMuted(key, asyncBroken)).toBe(false);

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
      expect(readFileSync(marker, 'utf8').trim().split('\n')).toHaveLength(2);
    }
  });

  it('auto-muted hooks emit no progress events or outputs on subsequent fires', async () => {
    const progressEvents: unknown[] = [];
    const stub = {
      ...makeStub({
        userHooks: {
          [HookEventName.Stop]: [
            {
              hooks: [
                {
                  type: HookType.Command,
                  command: 'exit 127',
                  name: 'bad-stop',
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

    await system.fireStopEvent(false);
    const firstCount = progressEvents.length;
    expect(firstCount).toBeGreaterThan(0);

    // Second fire: already auto-muted, so neither progress events nor outputs fire.
    const second = await system.fireStopEvent(false);
    expect(progressEvents.length).toBe(firstCount);
    expect(second?.allOutputs).toEqual([]);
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
    expect(system.hasHooksForEvent(HookEventName.PreToolUse, 'session-1')).toBe(
      false,
    );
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
    expect(system.hasHooksMatchingTool(HookEventName.PreToolUse, 'Bash')).toBe(
      true,
    );

    stub.setDisabled(true);
    expect(system.hasHooksForEvent(HookEventName.PreToolUse)).toBe(false);
    expect(system.hasHooksMatchingTool(HookEventName.PreToolUse, 'Bash')).toBe(
      false,
    );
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
});
