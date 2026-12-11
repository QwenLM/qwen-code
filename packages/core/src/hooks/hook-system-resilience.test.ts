/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import { HookSystem } from './hookSystem.js';
import {
  getHookKey,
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
  it('reload() clears session auto-mutes', async () => {
    const { system } = await makeSystem({
      userHooks: { [HookEventName.PreToolUse]: [{ hooks: [hook] }] },
    });
    const breaker = system.getHookCircuitBreaker();
    const key = getHookKey(hook, HookEventName.PreToolUse);
    breaker.recordFailure(key, hook, {
      hookConfig: hook,
      eventName: HookEventName.PreToolUse,
      success: false,
      outcome: 'non_blocking_error',
      exitCode: 127,
      duration: 1,
    });
    expect(breaker.isMuted(key)).toBe(true);
    await system.reload();
    expect(breaker.isMuted(key)).toBe(false);
  });

  it('manually re-enabling a hook clears its auto-mute', async () => {
    const { system } = await makeSystem({
      userHooks: { [HookEventName.PreToolUse]: [{ hooks: [hook] }] },
    });
    const breaker = system.getHookCircuitBreaker();
    const key = getHookKey(hook, HookEventName.PreToolUse);
    breaker.recordFailure(key, hook, {
      hookConfig: hook,
      eventName: HookEventName.PreToolUse,
      success: false,
      outcome: 'non_blocking_error',
      exitCode: 127,
      duration: 1,
    });
    expect(breaker.isMuted(key)).toBe(true);
    system.setHookEnabled('noisy', true);
    expect(breaker.isMuted(key)).toBe(false);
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
