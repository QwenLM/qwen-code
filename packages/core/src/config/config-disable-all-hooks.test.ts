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
import { HookSystem } from '../hooks/hookSystem.js';
import { HookRunner } from '../hooks/hookRunner.js';
import { Storage } from './storage.js';
import { getCircuitBreakerKey } from '../hooks/hook-circuit-breaker.js';
import {
  HookEventName,
  HookType,
  PermissionMode,
  type CommandHookConfig,
} from '../hooks/types.js';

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
  vi.restoreAllMocks();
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
    await config.initialize({ ...INIT_OPTIONS, skipFileWatching: true });
    expect(config.getHookSystem()).toBeUndefined();
    expect(config.getMessageBus()).toBeUndefined();
    const initializeSpy = vi.spyOn(HookSystem.prototype, 'initialize');

    await config.setDisableAllHooks(false);
    expect(initializeSpy).toHaveBeenCalledWith({ skipFileWatching: true });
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
    const config = createConfig({ bareMode: true, disableAllHooks: true });
    await config.initialize(INIT_OPTIONS);
    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('never enables hooks in safe mode', async () => {
    const config = createConfig({ safeMode: true, disableAllHooks: true });
    await config.initialize(INIT_OPTIONS);
    await config.setDisableAllHooks(false);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('never enables hooks in a shell execution sandbox', async () => {
    const config = createConfig({ disableAllHooks: true }, { sandbox: true });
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
    const config = createConfig({ disableAllHooks: true });
    await config.initialize({ ...INIT_OPTIONS, skipHooks: true });
    expect(config.getHookSystem()).toBeUndefined();
    await config.setDisableAllHooks(false);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('defers a pre-initialization enable until startup completes', async () => {
    const config = createConfig({ disableAllHooks: true });
    const initializing = config.initialize({
      ...INIT_OPTIONS,
      skipFileWatching: true,
    });
    await config.setDisableAllHooks(false);
    expect(config.getHookSystem()).toBeUndefined();
    await initializing;
    expect(config.getDisableAllHooks()).toBe(false);
    expect(config.getHookSystem()).toBeDefined();
  });

  it('gates execution immediately when disabled during initialization', async () => {
    const config = createConfig({ disableAllHooks: false });
    const original = HookSystem.prototype.initialize;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const initializeSpy = vi
      .spyOn(HookSystem.prototype, 'initialize')
      .mockImplementation(async function (this: HookSystem, options) {
        await gate;
        return original.call(this, options);
      });
    const initializing = config.initialize({
      ...INIT_OPTIONS,
      skipFileWatching: true,
    });
    await vi.waitFor(() => expect(initializeSpy).toHaveBeenCalled());
    expect(config.isHookSystemInitializing()).toBe(true);
    const readiness = config.waitForHookSystemInitialization();

    await config.setDisableAllHooks(true);
    expect(config.getDisableAllHooks()).toBe(true);
    release();
    await readiness;
    await initializing;
    expect(config.isHookSystemInitializing()).toBe(false);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.hasHooksForEvent(HookEventName.PreToolUse)).toBe(false);
  });

  it('keeps the latest request when initialization finishes between queued toggles', async () => {
    const config = createConfig({ disableAllHooks: true });
    const initializing = config.initialize({
      ...INIT_OPTIONS,
      skipFileWatching: true,
    });
    const enable = config.setDisableAllHooks(false);
    const disable = config.setDisableAllHooks(true);
    await Promise.all([initializing, enable, disable]);
    expect(config.getDisableAllHooks()).toBe(true);
    expect(config.getHookSystem()).toBeUndefined();
  });

  it('serializes later toggles behind the deferred startup enable', async () => {
    const config = createConfig({ disableAllHooks: true });
    const original = HookSystem.prototype.initialize;
    let release!: () => void;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const initializeSpy = vi
      .spyOn(HookSystem.prototype, 'initialize')
      .mockImplementation(async function (this: HookSystem, options) {
        started();
        await gate;
        return original.call(this, options);
      });
    const initializing = config.initialize({
      ...INIT_OPTIONS,
      skipFileWatching: true,
    });
    await config.setDisableAllHooks(false);
    await firstStarted;

    let joined = false;
    const joining = config
      .initialize({ ...INIT_OPTIONS, skipFileWatching: true })
      .then(() => {
        joined = true;
      });
    await new Promise(setImmediate);
    expect(joined).toBe(false);
    const enable = config.setDisableAllHooks(false);
    await Promise.resolve();
    expect(initializeSpy).toHaveBeenCalledTimes(1);
    const disable = config.setDisableAllHooks(true);
    const atInitialization = initializing.then(() =>
      config.getDisableAllHooks(),
    );
    const atJoin = joining.then(() => config.getDisableAllHooks());
    release();
    expect(await atInitialization).toBe(true);
    expect(await atJoin).toBe(true);
    await Promise.all([initializing, joining, enable, disable]);
  });

  it('keeps the initialization flight open until queued toggles finish', async () => {
    const config = createConfig({ disableAllHooks: true });
    const internals = config as unknown as {
      initializeOnce: () => Promise<void>;
      applyDisableAllHooks: (disabled: boolean) => Promise<void>;
      disableAllHooks: boolean;
    };
    let coreReady!: () => void;
    const coreGate = new Promise<void>((resolve) => {
      coreReady = resolve;
    });
    internals.initializeOnce = () => coreGate;
    let disableStarted!: () => void;
    const disabling = new Promise<void>((resolve) => {
      disableStarted = resolve;
    });
    let finishDisable!: () => void;
    const disableGate = new Promise<void>((resolve) => {
      finishDisable = resolve;
    });
    let calls = 0;
    let firstApplied!: () => void;
    const firstApply = new Promise<void>((resolve) => {
      firstApplied = resolve;
    });
    internals.applyDisableAllHooks = async (disabled) => {
      calls++;
      if (calls === 1) {
        firstApplied();
      } else if (disabled) {
        disableStarted();
        await disableGate;
      }
      internals.disableAllHooks = disabled;
    };

    const initializing = config.initialize({
      ...INIT_OPTIONS,
      skipFileWatching: true,
    });
    await config.setDisableAllHooks(false);
    coreReady();
    await firstApply;
    const enable = config.setDisableAllHooks(false);
    const disable = config.setDisableAllHooks(true);
    await disabling;
    let initialized = false;
    const joined = initializing.then(() => {
      initialized = true;
    });
    await new Promise(setImmediate);
    expect(initialized).toBe(false);
    expect(calls).toBeGreaterThan(0);

    finishDisable();
    await Promise.all([initializing, joined, enable, disable]);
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
    const config = createConfig({ disableAllHooks: true });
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

  it('re-applies approval rather than letting enable manufacture it', async () => {
    const hooks = {
      [HookEventName.PreToolUse]: [
        { hooks: [{ type: 'command', command: 'echo approved-project' }] },
      ],
    };
    const subject = {
      root: '/tmp',
      hooks,
      resolved: hooks,
      env: { files: {}, settings: null },
    };
    const approved = createConfig({
      disableAllHooks: true,
      projectHooks: subject.hooks,
    });
    await approved.initialize({ ...INIT_OPTIONS, skipFileWatching: true });
    approved.setProjectHooksApproval(subject, 'approved');
    await approved.setDisableAllHooks(false);
    expect(approved.getProjectHooks()).toBeDefined();
  });

  it('keeps the current pending subject withheld after enable', async () => {
    const hooks = {
      [HookEventName.PreToolUse]: [
        { hooks: [{ type: 'command', command: 'echo unapproved-project' }] },
      ],
    };
    const subject = {
      root: '/tmp',
      hooks,
      resolved: hooks,
      env: { files: {}, settings: null },
    };
    const pending = createConfig({
      disableAllHooks: true,
      projectHooks: subject.hooks,
    });
    await pending.initialize({ ...INIT_OPTIONS, skipFileWatching: true });
    pending.setProjectHooksApproval(subject, 'pending');
    expect(pending.getProjectHooksApprovalSubject()).toBe(subject);
    await pending.setDisableAllHooks(false);
    expect(pending.isProjectHooksPendingApproval()).toBe(true);
    expect(pending.getProjectHooks()).toBeUndefined();
  });

  it('clears breaker and async dedup only on a real session transition', async () => {
    const config = createConfig({
      disableAllHooks: true,
      sessionId: 'first-session',
    });
    await config.initialize({ ...INIT_OPTIONS, skipFileWatching: true });
    await config.setDisableAllHooks(false);
    const system = config.getHookSystem()!;
    const onceReset = vi.spyOn(HookRunner.prototype, 'resetOnceHooks');
    const hook: CommandHookConfig = {
      type: HookType.Command,
      command: '/nonexistent/hook-pr1-transition-missing.sh',
      async: true,
    };
    const key = getCircuitBreakerKey(hook, HookEventName.PreToolUse);
    system.getHookCircuitBreaker().recordFailure(key, hook, {
      hookConfig: hook,
      eventName: HookEventName.PreToolUse,
      success: false,
      outcome: 'non_blocking_error',
      exitCode: 127,
      duration: 0,
    });
    expect(system.getHookCircuitBreaker().isMuted(key, hook)).toBe(true);
    config.setHooksFromSettings({
      userHooks: { [HookEventName.PreToolUse]: [{ hooks: [hook] }] },
    });
    await system.reload();

    const registerAndFail = async () => {
      await system.firePreToolUseEvent(
        'Bash',
        {},
        'async-session-echo',
        PermissionMode.Default,
      );
      await vi.waitFor(
        () => expect(system.getPendingAsyncHooks()).toHaveLength(0),
        { timeout: 15000, interval: 25 },
      );
    };
    await registerAndFail();
    expect(system.getPendingAsyncOutput().messages).toHaveLength(1);

    config.startNewSession('first-session');
    expect(system.getHookCircuitBreaker().isMuted(key, hook)).toBe(true);
    expect(onceReset).not.toHaveBeenCalled();

    config.startNewSession('second-session');
    expect(system.getHookCircuitBreaker().isMuted(key, hook)).toBe(false);
    expect(onceReset).toHaveBeenCalledOnce();
    // A hook still broken after /clear must notify once again rather than
    // staying silent behind the prior session's identical-error dedup.
    await registerAndFail();
    expect(system.getPendingAsyncOutput().messages).toHaveLength(1);
  });
});
