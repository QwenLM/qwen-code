/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config, type ConfigParameters } from './config.js';
import { Storage } from './storage.js';
import { HookEventName } from '../hooks/types.js';

// The capability probe needs bundled sandbox assets this unit environment
// does not have; the behavior under test is the setter's fail-closed guard,
// not the host's sandbox capability.
vi.mock('../sandbox/runtime-shell-policy.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../sandbox/runtime-shell-policy.js')>();
  return {
    ...actual,
    probeShellSandbox: vi.fn(
      async (policy: Parameters<typeof actual.probeShellSandbox>[0]) => ({
        ...policy,
        effectiveBackend: 'landlock' as const,
        enforcement: 'partial' as const,
      }),
    ),
  };
});

const roots: string[] = [];
function tmpRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'config-disable-hooks-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const USER_HOOKS = {
  [HookEventName.PreToolUse]: [
    { hooks: [{ type: 'command', command: 'exit 0', name: 'h' }] },
  ],
};

const INIT_OPTIONS = {
  skipLlmInitialization: true,
  skipMcpDiscovery: true,
  skipSkillManager: true,
  skipFileCheckpointing: true,
  lenientToolWarmup: true,
} as const;

function createConfig(
  extra: Partial<ConfigParameters> = {},
  options: { sandbox?: boolean } = {},
): Config {
  const projectRoot = tmpRoot();
  const runtimeBaseDir = tmpRoot();
  return Storage.runWithRuntimeBaseDir(
    runtimeBaseDir,
    projectRoot,
    () =>
      new Config({
        cwd: projectRoot,
        targetDir: projectRoot,
        debugMode: false,
        model: 'test-model',
        chatRecording: false,
        telemetry: { enabled: false },
        usageStatisticsEnabled: false,
        overrideExtensions: [],
        userHooks: USER_HOOKS,
        ...(options.sandbox
          ? {
              shellExecutionSandbox: {
                // The admitted workspace must contain cwd; installation and
                // state must not overlap it.
                workspace: projectRoot,
                installation: tmpRoot(),
                state: tmpRoot(),
                filesystem: 'read-only' as const,
                network: 'closed' as const,
              },
            }
          : {}),
        ...extra,
      }),
  );
}

describe('Config.setDisableAllHooks hot toggle', () => {
  it('disables a running hook system live', async () => {
    const config = createConfig({ disableAllHooks: false });
    await config.initialize(INIT_OPTIONS);
    expect(config.getHookSystem()).toBeDefined();
    expect(config.hasHooksForEvent(HookEventName.PreToolUse)).toBe(true);

    await config.setDisableAllHooks(true);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.hasHooksForEvent(HookEventName.PreToolUse)).toBe(false);
    // The system stays alive so a re-enable does not need a rebuild.
    expect(config.getHookSystem()).toBeDefined();

    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(false);
    expect(config.hasHooksForEvent(HookEventName.PreToolUse)).toBe(true);
  });

  it('builds the hook system when enabling after a disabled startup', async () => {
    const config = createConfig({ disableAllHooks: true });
    await config.initialize(INIT_OPTIONS);
    expect(config.getHookSystem()).toBeUndefined();
    expect(config.getMessageBus()).toBeUndefined();

    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(false);
    expect(config.getHookSystem()).toBeDefined();
    expect(config.getMessageBus()).toBeDefined();
    expect(config.hasHooksForEvent(HookEventName.PreToolUse)).toBe(true);
  });

  it('is idempotent and keeps the same hook system instance', async () => {
    const config = createConfig({ disableAllHooks: true });
    await config.initialize(INIT_OPTIONS);
    await config.setDisableAllHooks(false);
    const system = config.getHookSystem();
    await config.setDisableAllHooks(false);
    expect(config.getHookSystem()).toBe(system);
  });

  it('never enables hooks in bare mode', async () => {
    const config = createConfig({ bareMode: true, disableAllHooks: false });
    await config.initialize(INIT_OPTIONS);
    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('never enables hooks in safe mode', async () => {
    const config = createConfig({ safeMode: true, disableAllHooks: false });
    await config.initialize(INIT_OPTIONS);
    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('never enables hooks in a shell execution sandbox', async () => {
    const config = createConfig({ disableAllHooks: false }, { sandbox: true });
    await config.initialize(INIT_OPTIONS);
    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('never enables hooks when the policy lock is set', async () => {
    const config = createConfig({
      disableAllHooks: true,
      disableAllHooksLocked: true,
    });
    await config.initialize(INIT_OPTIONS);
    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('never enables hooks for a replay helper that skipped hook loading', async () => {
    const config = createConfig({ disableAllHooks: false });
    await config.initialize({ ...INIT_OPTIONS, skipHooks: true });
    expect(config.getHookSystem()).toBeUndefined();
    await config.setDisableAllHooks(false);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('ignores toggles before initialization', async () => {
    const config = createConfig({ disableAllHooks: true });
    await config.setDisableAllHooks(false);
    expect(config.getHookSystem()).toBeUndefined();
    expect(config.getDisableAllHooks()).toBe(true);
  });

  it('serializes concurrent toggles without racing hook-system initialization', async () => {
    const config = createConfig({ disableAllHooks: true });
    await config.initialize({ ...INIT_OPTIONS, skipFileWatching: true });
    await Promise.all([
      config.setDisableAllHooks(false),
      config.setDisableAllHooks(true),
    ]);
    // Final state reflects the last queued toggle, and a single HookSystem exists.
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.hasHooksForEvent(HookEventName.PreToolUse)).toBe(false);
    expect(config.getHookSystem()).toBeDefined();
  });

  it('never builds a hook system after shutdown', async () => {
    const config = createConfig({ disableAllHooks: true });
    await config.initialize({ ...INIT_OPTIONS, skipFileWatching: true });
    await config.shutdown();
    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('ignores toggles when a managed hook dispatcher is installed', async () => {
    const config = createConfig({ disableAllHooks: false });
    await config.initialize({
      ...INIT_OPTIONS,
      skipFileWatching: true,
      managedHookDispatcher: {
        hasHooksForEvent: () => true,
        execute: async () => ({
          success: true,
          allOutputs: [],
          errors: [],
          totalDuration: 0,
        }),
      },
    });
    expect(config.getDisableAllHooks()).toBe(false);
    await config.setDisableAllHooks(true);
    expect(config.getDisableAllHooks()).toBe(false);
    expect(config.hasHooksForEvent(HookEventName.PreToolUse)).toBe(true);
  });
});
