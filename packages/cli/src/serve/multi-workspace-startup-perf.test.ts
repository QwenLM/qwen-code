/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readFilePaths = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrappedReadFileSync = ((
    ...args: Parameters<typeof actual.readFileSync>
  ) => {
    readFilePaths.push(String(args[0]));
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return {
    ...actual,
    readFileSync: wrappedReadFileSync,
    default: {
      ...actual,
      readFileSync: wrappedReadFileSync,
    },
  };
});

const reaperCtor = vi.hoisted(() => ({ calls: 0, instances: [] as unknown[] }));

vi.mock('@qwen-code/acp-bridge/sharedSessionReaper', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/acp-bridge/sharedSessionReaper')
    >();
  return {
    ...actual,
    createSharedSessionReaper: (...args: unknown[]) => {
      reaperCtor.calls += 1;
      const instance = (
        actual.createSharedSessionReaper as (...a: unknown[]) => unknown
      )(...args);
      reaperCtor.instances.push(instance);
      return instance;
    },
  };
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
// Pre-warm lazy modules dynamically imported by runQwenServe so Vitest
// transforms them during collect rather than inside the first test's timeout.
import './server.js';
import './core-runtime.js';
import './workspace-service/index.js';
import {
  SETTINGS_VERSION,
  SETTINGS_VERSION_KEY,
} from '@qwen-code/settings/config/settings.js';
import { resetTrustedFoldersForTesting } from '@qwen-code/settings/config/trustedFolders.js';
import * as branchPreparation from './branch-worktree-preparation.js';
import * as recoveryTracker from './branch-worktree-recovery-tracker.js';
import * as workspaceSkillsStatus from './workspace-skills-status.js';
import * as workspaceProvidersStatus from './workspace-providers-status.js';
import * as daemonStatusProvider from './daemon-status-provider.js';
import * as statCacheUtils from '@qwen-code/serve/support/serve/stat-cache-utils.js';
import * as worktreeRetention from './server/worktree-retention.js';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/environment.js';
import { runQwenServe } from './run-qwen-serve.js';

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('multi-workspace daemon startup scalability (P1-5)', () => {
  let tmpRoot: string;
  let qwenHome: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    readFilePaths.length = 0;
    tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-multi-perf-')),
    );
    const fakeHome = path.join(tmpRoot, 'home');
    qwenHome = path.join(tmpRoot, 'qwen-home');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(qwenHome, { recursive: true });
    // Isolate HOME / XDG / every inherited QWEN_* var: ConversationWorkspace
    // derives its default root from HOME (not QWEN_HOME), so a real host
    // conversations dir triggers an async readLiveConversationScheduledTasks()
    // loadSettings() that injects +2 user-settings reads into the boot budget.
    savedEnv = {
      HOME: process.env['HOME'],
      USERPROFILE: process.env['USERPROFILE'],
      XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
      XDG_CACHE_HOME: process.env['XDG_CACHE_HOME'],
    };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('QWEN_')) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
    process.env['HOME'] = fakeHome;
    process.env['USERPROFILE'] = fakeHome;
    process.env['XDG_CONFIG_HOME'] = path.join(fakeHome, '.config');
    process.env['XDG_CACHE_HOME'] = path.join(fakeHome, '.cache');
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_RUNTIME_DIR'] = path.join(tmpRoot, 'runtime');
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
      tmpRoot,
      'missing-system.json',
    );
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
      tmpRoot,
      'missing-defaults.json',
    );
    resetHomeEnvBootstrapForTesting();
    resetTrustedFoldersForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('QWEN_') && !(key in savedEnv)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetHomeEnvBootstrapForTesting();
    resetTrustedFoldersForTesting();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('keeps global settings reads O(1), emits zero session reaper logs, and skips eager secondary providers across 6 workspaces', async () => {
    const userSettingsPath = path.join(qwenHome, 'settings.json');
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        security: { folderTrust: { enabled: true } },
        serve: { maxSessions: 8 },
      }),
    );

    const workspaces: string[] = [];
    const trustedFolders: Record<string, string> = {};
    for (let i = 0; i < 6; i++) {
      const ws = path.join(tmpRoot, `ws-${i}`);
      fs.mkdirSync(path.join(ws, '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, '.qwen', 'settings.json'),
        JSON.stringify({
          [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
          context: { fileName: `WS_${i}.md` },
        }),
      );
      workspaces.push(ws);
      trustedFolders[ws] = 'TRUST_FOLDER';
    }
    fs.writeFileSync(
      path.join(qwenHome, 'trustedFolders.json'),
      JSON.stringify(trustedFolders),
    );

    const stderrLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        stderrLines.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

    const skillsFactorySpy = vi.spyOn(
      workspaceSkillsStatus,
      'createWorkspaceSkillsStatusProvider',
    );
    const providersFactorySpy = vi.spyOn(
      workspaceProvidersStatus,
      'createWorkspaceProvidersStatusProvider',
    );
    const statusFactorySpy = vi.spyOn(
      daemonStatusProvider,
      'createDaemonStatusProvider',
    );

    const countUserSettingsReads = () =>
      readFilePaths.filter((p) => p === userSettingsPath).length;
    const countReadsOf = (file: string) =>
      readFilePaths.filter((p) => p === file).length;

    // Arm A: 1 workspace baseline
    readFilePaths.length = 0;
    const h1 = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: [workspaces[0]!],
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: path.join(tmpRoot, 'logs-1'),
      },
    );
    let readsFor1Ws = 0;
    try {
      await h1.runtimeReady;
      readsFor1Ws = countUserSettingsReads();
    } finally {
      await h1.close();
    }

    // Arm B: 6 workspaces
    stderrLines.length = 0;
    reaperCtor.calls = 0;
    reaperCtor.instances.length = 0;
    skillsFactorySpy.mockClear();
    providersFactorySpy.mockClear();
    statusFactorySpy.mockClear();
    readFilePaths.length = 0;
    const h6 = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: workspaces,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: path.join(tmpRoot, 'logs-6'),
      },
    );
    let readsFor6Ws = 0;
    let joinedStderr = '';
    let idleActiveCount = -1;
    let workspaceReadCounts: number[] = [];
    try {
      await h6.runtimeReady;
      readsFor6Ws = countUserSettingsReads();
      joinedStderr = stderrLines.join('');
      // Sample BEFORE close(): disposal empties the reaper, so a post-close
      // read of activeCount is unconditionally 0 and pins nothing.
      idleActiveCount = (reaperCtor.instances[0] as { activeCount: number })
        .activeCount;
      workspaceReadCounts = workspaces.map((ws) =>
        countReadsOf(path.join(ws, '.qwen', 'settings.json')),
      );
    } finally {
      await h6.close();
    }

    stderrSpy.mockRestore();

    // Instrument liveness: every bound below is an upper bound, so a counter
    // that stopped seeing reads would pass all of them. The boot must read the
    // global user file, and each workspace's own file must still be read.
    expect(readsFor1Ws).toBeGreaterThan(0);
    expect(readsFor6Ws).toBeGreaterThan(0);
    for (const count of workspaceReadCounts) {
      expect(count).toBeGreaterThan(0);
    }

    // Global user settings read count stays O(1) — does not scale linearly with 5 extra workspaces.
    expect(readsFor6Ws - readsFor1Ws).toBeLessThanOrEqual(2);
    // The differential bound above is blind to a per-BOOT regression: dropping
    // the snapshot at a single boot-time call site adds one read to both arms
    // and leaves the difference untouched. Pin the absolute boot budget too
    // (measured: 12 reads for 1 workspace, 12 for 6 with current $version;
    // upstream daemon cleanup adds one boot-time loadSettings = 2 reads).
    expect(readsFor6Ws).toBeLessThanOrEqual(12);
    expect(readsFor1Ws).toBeLessThanOrEqual(12);
    // Idle multi-workspace startup starts 0 session reapers and writes 0 reaper logs.
    expect(joinedStderr).not.toContain('session reaper started');
    // Pin CONSTRUCTION, not the log: the startup line only fires on an
    // idle->active transition, so a reaper-per-workspace regression would keep
    // the stderr assertion green. Exactly one shared reaper for the daemon, and
    // it holds no active bridge while every workspace is idle.
    expect(reaperCtor.calls).toBe(1);
    expect(reaperCtor.instances).toHaveLength(1);
    expect(idleActiveCount).toBe(0);
    // Upstream now defers every workspace's skills provider until first use.
    // The independent provider-status construction below keeps this probe
    // non-vacuous; no eager skills construction is allowed at startup.
    expect(providersFactorySpy.mock.calls.length).toBe(1);
    expect(skillsFactorySpy.mock.calls.length).toBe(0);
    // Same for the daemon-status provider: the secondary call site wraps the
    // factory in createLazyDaemonStatusProvider, so boot must not construct one
    // per secondary workspace.
    expect(statusFactorySpy.mock.calls.length).toBe(2);
  });

  it('does not block runtimeReady on recoverBranchWorktreePreparations and aborts/drains cleanly on close', async () => {
    const ws = path.join(tmpRoot, 'ws-recovery');
    fs.mkdirSync(ws, { recursive: true });

    const createTracker = recoveryTracker.createBranchWorktreeRecoveryTracker;
    const factory = vi
      .spyOn(recoveryTracker, 'createBranchWorktreeRecoveryTracker')
      .mockImplementation((options) => {
        const tracker = createTracker(options);
        vi.spyOn(tracker, 'schedule');
        vi.spyOn(tracker, 'drainWorkspace');
        vi.spyOn(tracker, 'drainAll');
        return tracker;
      });
    const recoveryEntered = createDeferred<void>();
    const recoveryRelease = createDeferred<void>();
    let recoveryFinished = false;
    let observedAssertGenerationOpen: (() => void) | undefined;

    vi.spyOn(
      branchPreparation,
      'recoverBranchWorktreePreparations',
    ).mockImplementation(async (args) => {
      observedAssertGenerationOpen = args.assertGenerationOpen;
      recoveryEntered.resolve();
      await recoveryRelease.promise;
      args.assertGenerationOpen?.();
      recoveryFinished = true;
    });

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: ws,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        trustedWorkspace: true,
        resolveOnListen: true,
        daemonLogBaseDir: path.join(tmpRoot, 'logs-recovery'),
      },
    );

    try {
      // runtimeReady must resolve even though recoveryRelease has NOT resolved.
      await handle.runtimeReady;
      expect(recoveryFinished).toBe(false);

      // Background recovery starts right after runtimeReady.
      await recoveryEntered.promise;
      expect(recoveryFinished).toBe(false);

      const tracker = factory.mock.results[0]!.value;
      const scheduled = vi.mocked(tracker.schedule).mock.calls[0]![0];
      expect(tracker.drainAll).toHaveBeenCalledOnce();
      const drainAllBeforeClose = tracker.drainAll.mock.calls.length;
      let closeResolved = false;
      const closePromise = handle.close().then(() => {
        closeResolved = true;
      });
      // The final drainAll can otherwise mask a missing per-generation drain.
      await vi.waitFor(() =>
        expect(tracker.drainWorkspace).toHaveBeenCalledWith(
          ws,
          scheduled.generationGuard,
        ),
      );
      expect(vi.mocked(tracker.drainWorkspace).mock.calls[0]![1]).toBe(
        scheduled.generationGuard,
      );
      expect(tracker.drainAll.mock.calls).toHaveLength(drainAllBeforeClose);
      expect(closeResolved).toBe(false);

      const drainAllBeforeRelease = tracker.drainAll.mock.calls.length;
      recoveryRelease.resolve();
      await closePromise;
      expect(closeResolved).toBe(true);
      expect(recoveryFinished).toBe(false);
      expect(() => observedAssertGenerationOpen?.()).toThrow();
      expect(tracker.drainAll.mock.calls.length).toBeGreaterThan(
        drainAllBeforeRelease,
      );
    } catch (err) {
      recoveryRelease.resolve();
      await handle.close().catch(() => {});
      throw err;
    }
  });

  it('wires the recovery barrier into the runtime so a mutating route waits for it', async () => {
    const ws = path.join(tmpRoot, 'ws-recovery-barrier');
    fs.mkdirSync(ws, { recursive: true });
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    vi.spyOn(
      branchPreparation,
      'recoverBranchWorktreePreparations',
    ).mockImplementation(async () => {
      entered.resolve();
      await release.promise;
    });

    // Count barrier entries so the negative assertion below is keyed on the
    // route actually reaching the barrier. A wall-clock window is not a
    // witness here: on a loaded host an unbarriered request can also outlast
    // the window, which makes the assertion pass vacuously.
    const realTrackerFactory =
      recoveryTracker.createBranchWorktreeRecoveryTracker;
    let barrierCalls = 0;
    vi.spyOn(
      recoveryTracker,
      'createBranchWorktreeRecoveryTracker',
    ).mockImplementation(
      (options: Parameters<typeof realTrackerFactory>[0]) => {
        const tracker = realTrackerFactory(options);
        const realSchedule = tracker.schedule;
        tracker.schedule = (args) => {
          const barrier = realSchedule(args);
          return async () => {
            barrierCalls += 1;
            return barrier();
          };
        };
        return tracker;
      },
    );

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: ws,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        trustedWorkspace: true,
        resolveOnListen: true,
        daemonLogBaseDir: path.join(tmpRoot, 'logs-recovery-barrier'),
      },
    );
    try {
      await handle.runtimeReady;
      await entered.promise;

      // The consumer tests fabricate the barrier callback, so only this arm
      // pins that runQwenServe assigns it to the runtime. Dropping the
      // assignment leaves barrierCalls at 0 and the wait below times out.
      let settled = false;
      const pending = fetch(
        `${handle.url}/session/${randomUUID()}/worktree-reset`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        },
      ).then((res) => {
        settled = true;
        return res;
      });
      await vi.waitFor(() => expect(barrierCalls).toBe(1));
      expect(settled).toBe(false);

      release.resolve();
      const res = await pending;
      expect(settled).toBe(true);
      // Past the barrier the route reports its own outcome for an unknown
      // session, not a barrier or generation abort.
      expect(res.status).toBe(404);
    } finally {
      release.resolve();
      await handle.close();
    }
  });

  it('threads DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS into startup retention registration and honors deps override', async () => {
    const ws = path.join(tmpRoot, 'ws-retention-delay');
    fs.mkdirSync(ws, { recursive: true });
    const startRetentionSpy = vi.spyOn(
      worktreeRetention,
      'startWorktreeRetention',
    );

    const hDefault = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: ws,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        trustedWorkspace: true,
        daemonLogBaseDir: path.join(tmpRoot, 'logs-ret-default'),
      },
    );
    // Pin the production default value directly rather than only comparing the
    // constant to itself; otherwise changing the constant to 0 only trips the
    // indirect boot-read budget above.
    try {
      expect(
        worktreeRetention.DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS,
      ).toBe(30_000);
      await hDefault.runtimeReady;
      expect(startRetentionSpy).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceCwd: ws }),
        expect.anything(),
        expect.anything(),
        {
          initialDelayMs: 30_000,
        },
      );
    } finally {
      await hDefault.close();
    }

    startRetentionSpy.mockClear();
    // Boot three workspaces: the startup delay must reach every secondary
    // registration, not just the primary one the single-workspace arm pins.
    const secondaryWorkspaces = [
      'ws-retention-delay-b',
      'ws-retention-delay-c',
    ].map((name) => {
      const dir = path.join(tmpRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    const bootWorkspaces = [ws, ...secondaryWorkspaces];
    const trusted: Record<string, string> = {};
    for (const dir of bootWorkspaces) trusted[dir] = 'TRUST_FOLDER';
    fs.writeFileSync(
      path.join(qwenHome, 'trustedFolders.json'),
      JSON.stringify(trusted),
    );
    const hCustom = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: bootWorkspaces,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        trustedWorkspace: true,
        worktreeRetentionInitialDelayMs: 250,
        daemonLogBaseDir: path.join(tmpRoot, 'logs-ret-custom'),
      },
    );
    try {
      await hCustom.runtimeReady;
      for (const dir of bootWorkspaces) {
        expect(startRetentionSpy).toHaveBeenCalledWith(
          expect.objectContaining({ workspaceCwd: dir }),
          expect.anything(),
          expect.anything(),
          { initialDelayMs: 250 },
        );
      }

      // A workspace added AFTER boot must sweep immediately: the dynamic call
      // site omits the delay argument, so the wrapper's `= 0` default is what
      // delivers that. Boot here uses 250ms, so a dynamic registration that
      // inherited the startup delay would be visibly non-zero.
      const dynamicWs = path.join(tmpRoot, 'ws-retention-dynamic');
      fs.mkdirSync(dynamicWs, { recursive: true });
      startRetentionSpy.mockClear();
      const added = await fetch(`${hCustom.url}/workspaces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: dynamicWs, persist: false }),
      });
      expect(added.status).toBeLessThan(300);
      await vi.waitFor(() =>
        expect(startRetentionSpy).toHaveBeenCalledWith(
          expect.objectContaining({ workspaceCwd: dynamicWs }),
          expect.anything(),
          expect.anything(),
          { initialDelayMs: 0 },
        ),
      );
    } finally {
      await hCustom.close();
    }
  });

  it('keeps global settings reads O(1) with serve.channels configured', async () => {
    const userSettingsPath = path.join(qwenHome, 'settings.json');
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        security: { folderTrust: { enabled: true } },
        serve: { maxSessions: 8, channels: ['telegram'] },
      }),
    );
    // A channel may only be defined in ONE workspace; the grouping loop still
    // walks every registered runtime, which is what the read-count claim covers.
    const mkWs = (name: string, ownsChannel: boolean) => {
      const ws = path.join(tmpRoot, name);
      fs.mkdirSync(path.join(ws, '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, '.qwen', 'settings.json'),
        JSON.stringify({
          [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
          context: { fileName: `${name}.md` },
          ...(ownsChannel
            ? {
                channels: { telegram: { type: 'telegram' } },
                serve: { channels: ['telegram'] },
              }
            : {}),
        }),
      );
      return ws;
    };
    const one = mkWs('chan-ws-0', true);
    const many = [
      one,
      mkWs('chan-ws-1', false),
      mkWs('chan-ws-2', false),
      mkWs('chan-ws-3', false),
      mkWs('chan-ws-4', false),
      mkWs('chan-ws-5', false),
      ...Array.from({ length: 20 }, (_, i) => mkWs(`chan-ws-${i + 6}`, false)),
    ];
    const trusted: Record<string, string> = {};
    for (const ws of many) trusted[ws] = 'TRUST_FOLDER';
    fs.writeFileSync(
      path.join(qwenHome, 'trustedFolders.json'),
      JSON.stringify(trusted),
    );
    // Stub the channel worker supervisor so the channel grouping loops run
    // without spawning a real worker (which would block the test).
    const workerSnapshot = {
      enabled: true,
      state: 'running',
      pid: 4321,
      channels: ['telegram'],
    };
    const worker = {
      start: vi.fn(async () => {}),
      stop: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(workerSnapshot),
      killAllSync: vi.fn(),
      snapshot: vi.fn(() => workerSnapshot),
      enqueueWebhookTask: vi.fn().mockResolvedValue(undefined),
      deliverChannelMessage: vi.fn().mockResolvedValue(undefined),
    };
    const channelDeps = {
      preheatBridge: false,
      channelWorkerSupervisorFactory: vi.fn(
        (opts: { onReady?: (s: unknown) => void }) => {
          worker.start.mockImplementation(async () => {
            opts.onReady?.(worker.snapshot());
          });
          return worker;
        },
      ) as never,
      channelServicePidfile: {
        readServiceInfo: vi.fn(() => null),
        writeServeServiceInfo: vi.fn(),
        reserveServeServiceInfo: vi.fn(),
        removeServiceInfo: vi.fn(),
        removeServeServiceInfo: vi.fn(() => true),
      } as never,
    };

    const countReads = () =>
      readFilePaths.filter((p) => p === userSettingsPath).length;

    const smallGroup = many.slice(0, 6);
    expect(many).toHaveLength(26);
    expect(smallGroup).toHaveLength(6);
    readFilePaths.length = 0;
    const h1 = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: smallGroup,
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['telegram'] },
      },
      {
        ...channelDeps,
        daemonLogBaseDir: path.join(tmpRoot, 'chan-logs-1'),
      },
    );
    let readsOne = 0;
    try {
      await h1.runtimeReady;
      readsOne = countReads();
    } finally {
      await h1.close();
    }

    readFilePaths.length = 0;
    const h4 = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: many,
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['telegram'] },
      },
      {
        ...channelDeps,
        daemonLogBaseDir: path.join(tmpRoot, 'chan-logs-4'),
      },
    );
    let readsMany = 0;
    try {
      await h4.runtimeReady;
      readsMany = countReads();
    } finally {
      await h4.close();
    }

    // Instrument liveness, so a dead counter cannot satisfy the bound below.
    expect(readsOne).toBeGreaterThan(0);
    expect(readsMany).toBeGreaterThan(0);

    // Both arms execute multi-workspace channel validation. Its global
    // snapshot must be shared across workspaces, rather than reread per
    // workspace. A single-workspace baseline would bypass that path and
    // change more than the workspace count under test. Removing the
    // validation snapshot restores N-linear global reads and fails this bound.
    expect(readsMany - readsOne).toBeLessThanOrEqual(3);
  });

  it('hoists global collaboration fingerprint stats on GET /capabilities across trusted workspaces via server.ts', async () => {
    const userSettingsPath = path.join(qwenHome, 'settings.json');
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        security: { folderTrust: { enabled: true } },
      }),
    );
    // Enable agentCollaboration on the LAST workspace so both
    // anyAgentCollaborationEnabled() and GET /capabilities must walk all 4
    // trusted workspaces instead of short-circuiting on index 0.
    const workspaces = ['cap-ws-0', 'cap-ws-1', 'cap-ws-2', 'cap-ws-3'].map(
      (name, idx) => {
        const dir = path.join(tmpRoot, name);
        fs.mkdirSync(path.join(dir, '.qwen'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, '.qwen', 'settings.json'),
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            ...(idx === 3
              ? { experimental: { agentCollaboration: true } }
              : {}),
          }),
        );
        return dir;
      },
    );
    const trusted: Record<string, string> = {};
    for (const dir of workspaces) trusted[dir] = 'TRUST_FOLDER';
    fs.writeFileSync(
      path.join(qwenHome, 'trustedFolders.json'),
      JSON.stringify(trusted),
    );

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: workspaces,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: path.join(tmpRoot, 'logs-cap-forpass'),
      },
    );
    const statSpy = vi.spyOn(statCacheUtils, 'statSig');
    const countUserStats = () =>
      statSpy.mock.calls.filter(([p]) => p === userSettingsPath).length;
    try {
      await handle.runtimeReady;
      // Warm cache once, then measure a steady-state GET /capabilities request.
      const warm = await fetch(`${handle.url}/capabilities`);
      expect(warm.status).toBe(200);

      statSpy.mockClear();
      const res = await fetch(`${handle.url}/capabilities`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        features: string[];
        workspaces: Array<{ agentCollaborationEnabled?: boolean }>;
      };
      expect(body.features).toContain('agent_collaboration_v1');
      expect(body.workspaces.map((w) => w.agentCollaborationEnabled)).toEqual([
        false,
        false,
        false,
        true,
      ]);
      // 1 pass in anyAgentCollaborationEnabled() + 1 pass in GET /capabilities
      // = 2 global stat passes total (dropping forPass in either server.ts
      // wrapper or capabilities.ts jumps this to 5 or 8).
      expect(countUserStats()).toBe(2);
    } finally {
      await handle.close();
    }
  });
});
