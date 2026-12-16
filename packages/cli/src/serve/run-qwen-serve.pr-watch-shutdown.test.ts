/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import * as refreshModule from './server/session-pr-refresh.js';
import {
  claimPrWatchOwnership,
  releaseOwnedPrWatch,
} from './server/pr-watch-store.js';
import type {
  ChannelWorkerSnapshot,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import * as settingsModule from '@qwen-code/settings/config/settings.js';
import * as coreRuntime from './core-runtime.js';
import * as serverModule from './server.js';

// The sibling run-qwen-serve.test.ts mocks the refresh chunk to throw for its
// degradation cases, so the ordered-stop wiring is pinned here instead.

const SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

function bridge(): HttpAcpBridge {
  return {
    mandatoryLeaseAttested: true,
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    invokeWorkspaceCommand: vi.fn().mockResolvedValue({ configsFailed: 0 }),
    sessionCount: 0,
    pendingPermissionCount: 0,
    activePromptCount: 0,
    activeWork: false,
    activeWorkCoverage: {
      total: 0,
      covered: 0,
      onNegotiatedChannel: 0,
      oldestCoveredReportAt: null,
    },
    lastActivityAt: null,
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(SNAPSHOT),
    isChannelLive: vi.fn().mockReturnValue(true),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe PR-watch shutdown wiring', () => {
  let tmpDir: string;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    // The allowed-set seam only exists when the daemon has an effective
    // subscription; the operator's own event list is the simplest source that
    // does not depend on a hosted channel contributing an alias.
    vi.stubEnv('QWEN_SESSION_PR_WATCH_EVENTS', 'head_change');
  });

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stops the watch through the lifecycle drain when the daemon closes', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-stop-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const stopWatch = vi.fn(async () => {});
    const dispose = vi.fn();
    const whenIdle = vi.fn(async () => {});
    const drainNow = vi.fn(async () => {});
    const start = vi
      .spyOn(refreshModule, 'startSessionPrRefreshTimer')
      .mockReturnValue({
        dispose,
        stopWatch,
        whenIdle,
        drainNow,
        intervalMs: 300_000,
        isRefreshAvailable: vi.fn(() => true),
        refreshNow: vi.fn(),
      });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    // The first health schedules the runtime build, which starts the timer.
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    // The refresh chunk loads asynchronously inside the runtime build, so it
    // can land after runtimeReady; vi.waitFor's default 1s budget is independent
    // of testTimeout and too tight for a cold module graph on a loaded runner.
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1), {
      timeout: 15_000,
    });
    // The sweep reports dropped PR snapshots through the daemon log, so the
    // real entry must hand its logger down; unit suites that pass `daemonLog`
    // straight into the timer cannot catch a missing forward here.
    expect(
      typeof (start.mock.calls[0]?.[0] as { daemonLog?: { warn?: unknown } })
        ?.daemonLog?.warn,
    ).toBe('function');
    expect(stopWatch).not.toHaveBeenCalled();
    await handle.close();
    // The event-loop-monitor cleanup disposes and clears the timer handle
    // before the lifecycle close runs its drains, so the drain has to reach
    // the stop through its own reference.
    expect(stopWatch).toHaveBeenCalledTimes(1);
  });

  it('keeps UI observation deps available while disabling drain when nothing is subscribed', async () => {
    // Observation runs for Web Shell PR attention badges even without prompt
    // subscriptions, while prompt drain stays strictly disabled.
    vi.unstubAllEnvs();
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-off-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          whenIdle: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
          intervalMs: 300_000,
          isRefreshAvailable: vi.fn(() => true),
          refreshNow: vi.fn(),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });
    await vi.waitFor(
      () => {
        const watchDeps = timerOptions?.getPrWatchDeps?.();
        expect(watchDeps).toBeDefined();
        expect(watchDeps?.drainEnabled).toBe(false);
        expect(watchDeps?.eventsForHost?.('github.com')?.size ?? 0).toBe(0);
        expect(timerOptions?.getPrDrainDeps?.()).toBeUndefined();
      },
      { timeout: 15_000 },
    );
  });

  it('does not log a missing-timer warning when refresh is disabled and nothing is subscribed (R1-4)', async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('QWEN_SESSION_PR_REFRESH_MINUTES', '0');
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-zero-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const warnLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        warnLines.push(String(chunk));
        return true;
      });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          maxSessions: 1,
          token: 'secret-token',
          serveWebShell: false,
        },
        {
          resolveOnListen: true,
          deferRuntimeUntilFirstHealth: true,
          runtimeStartupTimeoutMs: 0,
        },
      );
      await fetch(`${handle.url}/health`, {
        headers: { authorization: 'Bearer secret-token' },
      });
      await expect(handle.runtimeReady).resolves.toBeUndefined();
      await new Promise((r) => setTimeout(r, 150));
      expect(
        warnLines.some((line) =>
          line.includes('an effective subscription exists'),
        ),
      ).toBe(false);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('carries the boot language into both watch seams', async () => {
    // The boot hop: general.language must reach the sources literal and from
    // there both seams. A rewire that resolves the locale elsewhere would keep
    // the constant read and stay green without this.
    vi.unstubAllEnvs();
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-lang-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          whenIdle: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
          intervalMs: 300_000,
          isRefreshAvailable: vi.fn(() => true),
          refreshNow: vi.fn(),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        bootSettings: {
          general: { language: 'zh' },
          serve: { sessionPrWatch: { events: ['head_change'] } },
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });
    await vi.waitFor(
      () => {
        expect(timerOptions?.getPrWatchDeps?.()?.language).toBe('zh');
        expect(timerOptions?.getPrDrainDeps?.()?.language).toBe('zh');
      },
      { timeout: 15_000 },
    );
  });

  it('loads hosted channel settings with env injection disabled', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-env-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    // The selected github entry is the positive control: its host can enter the
    // allowed set only if the hosted-URL loop really ran and really read this
    // workspace's settings. The unselected one must NOT enter it — the daemon
    // was never asked to host that channel.
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        channels: {
          github: {
            type: 'github',
            baseUrl: 'https://ghe.fixture.example.com',
          },
          'github-unselected': {
            type: 'github',
            baseUrl: 'https://unselected.fixture.example.com',
          },
        },
      }),
    );
    const evilGhDir = path.join(tmpDir, 'gh-evil');
    fs.mkdirSync(evilGhDir);
    fs.writeFileSync(
      path.join(evilGhDir, 'hosts.yml'),
      'evil.fixture.example.com:\n    oauth_token: fixture\n',
    );
    // Only a trusted workspace's .env is read at all, and loadEnvironment is
    // no-override — so the key has to start absent for an injection to be
    // observable. A pre-set value would survive even with the defect.
    fs.writeFileSync(
      path.join(workspace, '.env'),
      `GH_CONFIG_DIR=${evilGhDir}\n`,
    );
    vi.stubEnv('GH_CONFIG_DIR', undefined);
    const loadSettingsSpy = vi.spyOn(settingsModule, 'loadSettings');

    const snapshot: ChannelWorkerSnapshot = {
      enabled: true,
      state: 'running',
      pid: 1234,
      channels: ['github'],
    };
    const worker = {
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(snapshot),
      killAllSync: vi.fn(),
      snapshot: vi.fn(() => snapshot),
      enqueueWebhookTask: vi.fn(),
      deliverChannelMessage: vi.fn(),
    };
    const factory = vi.fn((opts: CreateChannelWorkerSupervisorOptions) => {
      worker.start.mockImplementation(async () => {
        opts.onReady?.(worker.snapshot());
      });
      return worker;
    });
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          whenIdle: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
          intervalMs: 300_000,
          isRefreshAvailable: vi.fn(() => true),
          refreshNow: vi.fn(),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['github'] },
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        trustedWorkspace: true,
        channelWorkerSupervisorFactory: factory,
        channelServicePidfile: {
          readServiceInfo: vi.fn(() => null),
          writeServeServiceInfo: vi.fn(),
          reserveServeServiceInfo: vi.fn(),
          removeServiceInfo: vi.fn(),
          removeServeServiceInfo: vi.fn(() => true),
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });
    // Startup already loaded this workspace's settings through the daemon's
    // own env-reload path, so only the calls made while the builder resolves
    // are attributable to this seam.
    loadSettingsSpy.mockClear();
    // One resolve of the serve root's builder: it reads the hosted channel
    // URLs first, then builds the allowed set from the daemon's own env.
    let allowedHosts: ReadonlySet<string> | undefined;
    await vi.waitFor(
      () => {
        allowedHosts = timerOptions?.getPrWatchDeps?.()?.allowedHosts;
        expect(allowedHosts).toBeDefined();
      },
      { timeout: 15_000 },
    );
    // The daemon's own startup env-reload already injects this workspace's
    // .env into process.env, so the resulting env and allowed set measure the
    // same with and without this seam's settings argument (A/B, both arms).
    // What this seam owns is the argument itself: every settings load it
    // triggers must opt out of env injection, like the grouping's call sites.
    const seamCalls = loadSettingsSpy.mock.calls.filter(
      ([cwd]) => cwd === workspace,
    );
    expect(seamCalls.length).toBeGreaterThan(0);
    for (const [, options] of seamCalls) {
      // loadSettings takes `boolean | LoadSettingsOptions`. The boolean form
      // carries no env opt-out, so it has to fail this assertion too.
      const opts = typeof options === 'object' ? options : undefined;
      expect(opts?.skipLoadEnvironment).toBe(true);
    }
    // Positive control: the hosted github entry really reached the allowed
    // set, so the loop ran instead of iterating an empty group list.
    expect(allowedHosts?.has('ghe.fixture.example.com')).toBe(true);
    // Only the selected channel contributes. The workspace also configures a
    // github channel this daemon was never asked to host; its host must not
    // widen the allowed set.
    expect(allowedHosts?.has('unselected.fixture.example.com')).toBe(false);

    // Trust revoked after listen. This is the only reachable shape for the
    // untrusted arm: the grouping itself rejects an untrusted owner, so a
    // workspace that starts untrusted never produces a group at all. Here the
    // groups are already computed, so the loop still visits this workspace and
    // its settings must stop widening the daemon-wide allowlist.
    const runtime = timerOptions?.workspaceRegistry
      .listAll()
      .find((candidate) => candidate.workspaceCwd === workspace);
    expect(runtime).toBeDefined();
    (runtime as { trusted: boolean }).trusted = false;
    loadSettingsSpy.mockClear();
    await vi.waitFor(
      () => {
        const revoked = timerOptions?.getPrWatchDeps?.()?.allowedHosts;
        expect(revoked?.has('ghe.fixture.example.com')).toBe(false);
      },
      { timeout: 15_000 },
    );
    // Positive control: the loop still ran for this workspace, so the absence
    // above is the gate rather than an empty group list.
    const revokedCalls = loadSettingsSpy.mock.calls.filter(
      ([cwd]) => cwd === workspace,
    );
    expect(revokedCalls.length).toBeGreaterThan(0);
    for (const [, options] of revokedCalls) {
      const opts = typeof options === 'object' ? options : undefined;
      expect(opts?.skipWorkspaceSettings).toBe(true);
      // Both opt-outs must hold on the untrusted arm too. Making the env
      // opt-out conditional on trust would keep the trusted arm green while
      // this workspace's .env reached the daemon-wide process.env, where a
      // GH_CONFIG_DIR redirects every gh read and widens allowedHosts.
      expect(opts?.skipLoadEnvironment).toBe(true);
    }
  });

  it('rebuilds the watch deps when a hosted channel changes, keeping the locks', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-rebuild-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    const settingsPath = path.join(workspace, '.qwen', 'settings.json');
    const writeChannels = (baseUrl: string): void => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          channels: { github: { type: 'github', baseUrl } },
        }),
      );
    };
    writeChannels('https://first.fixture.example.com');

    const snapshot: ChannelWorkerSnapshot = {
      enabled: true,
      state: 'running',
      pid: 1234,
      channels: ['github'],
    };
    const worker = {
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(snapshot),
      killAllSync: vi.fn(),
      snapshot: vi.fn(() => snapshot),
      enqueueWebhookTask: vi.fn(),
      deliverChannelMessage: vi.fn(),
    };
    const factory = vi.fn((opts: CreateChannelWorkerSupervisorOptions) => {
      worker.start.mockImplementation(async () => {
        opts.onReady?.(worker.snapshot());
      });
      return worker;
    });
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          whenIdle: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
          intervalMs: 300_000,
          isRefreshAvailable: vi.fn(() => true),
          refreshNow: vi.fn(),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['github'] },
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        trustedWorkspace: true,
        channelWorkerSupervisorFactory: factory,
        channelServicePidfile: {
          readServiceInfo: vi.fn(() => null),
          writeServeServiceInfo: vi.fn(),
          reserveServeServiceInfo: vi.fn(),
          removeServiceInfo: vi.fn(),
          removeServeServiceInfo: vi.fn(() => true),
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });

    type WatchDeps = NonNullable<
      ReturnType<
        NonNullable<NonNullable<typeof timerOptions>['getPrWatchDeps']>
      >
    >;
    let first: WatchDeps | undefined;
    await vi.waitFor(
      () => {
        first = timerOptions?.getPrWatchDeps?.();
        expect(first).toBeDefined();
      },
      { timeout: 15_000 },
    );
    expect(first?.allowedHosts.has('first.fixture.example.com')).toBe(true);

    // Unchanged config: the same build is reused, so the observation and the
    // drain keep sharing one lock registry.
    expect(timerOptions?.getPrWatchDeps?.()).toBe(first);

    // Claim the directory before rebuilding into the same watchDir so we prove
    // a same-directory rebuild does NOT release owner.pid (R4-5).
    const sameDirClaim = await claimPrWatchOwnership(first!.watchDir);
    expect(sameDirClaim.kind).toBe('claimed');

    // A channel committing later must reach the allowed set — the deps are
    // built before the channels commit at listen, so a one-shot build would
    // freeze the set empty.
    writeChannels('https://second.fixture.example.com');
    let rebuilt: WatchDeps | undefined;
    await vi.waitFor(
      () => {
        rebuilt = timerOptions?.getPrWatchDeps?.();
        expect(rebuilt?.allowedHosts.has('second.fixture.example.com')).toBe(
          true,
        );
      },
      { timeout: 15_000 },
    );
    expect(rebuilt).not.toBe(first);
    expect(rebuilt?.watchDir).toBe(first?.watchDir);
    expect(fs.existsSync(path.join(first!.watchDir, 'owner.pid'))).toBe(true);
    // Replace, not accumulate: the channel that left the settings must leave
    // the allowed set too. Accumulating is tempting precisely because `locks`
    // IS carried over, and it would keep a decommissioned workspace's GHE host
    // in the daemon-wide allowlist until restart.
    expect(rebuilt?.allowedHosts.has('first.fixture.example.com')).toBe(false);
    // The rebuild must carry the registry over: a fresh one would hand the
    // observation and the drain different in-process locks for the same files
    // if a rebuild landed between their two reads.
    expect(rebuilt?.locks).toBe(first?.locks);
    const drainDeps = timerOptions?.getPrDrainDeps?.();
    expect(drainDeps?.locks).toBe(rebuilt?.locks);

    // Down to no github channel at all: both fixture hosts must be gone, so the
    // set shrinks back to github.com plus the gh hosts rather than ratcheting.
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ channels: { telegram: { type: 'telegram' } } }),
    );
    await vi.waitFor(
      () => {
        const shrunk = timerOptions?.getPrWatchDeps?.();
        expect(shrunk?.allowedHosts.has('second.fixture.example.com')).toBe(
          false,
        );
        expect(shrunk?.allowedHosts.has('first.fixture.example.com')).toBe(
          false,
        );
        expect(shrunk?.allowedHosts.has('github.com')).toBe(true);
      },
      { timeout: 15_000 },
    );
    await releaseOwnedPrWatch(first!.watchDir);
  });

  it('releases the previous pr-watch owner.pid when subscription drops to empty (R3-4)', async () => {
    vi.unstubAllEnvs();
    delete process.env['QWEN_SESSION_PR_WATCH_EVENTS'];
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-dir-switch-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    const settingsPath = path.join(workspace, '.qwen', 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        channels: {
          github: {
            type: 'github',
            baseUrl: 'https://switch.fixture.example.com',
            deliverToBoundSessions: true,
            prWatchEvents: ['ci_failure'],
          },
        },
      }),
    );
    const snapshot: ChannelWorkerSnapshot = {
      enabled: true,
      state: 'running',
      pid: 1234,
      channels: ['github'],
    };
    const worker = {
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(snapshot),
      killAllSync: vi.fn(),
      snapshot: vi.fn(() => snapshot),
      enqueueWebhookTask: vi.fn(),
      deliverChannelMessage: vi.fn(),
    };
    const factory = vi.fn((opts: CreateChannelWorkerSupervisorOptions) => {
      worker.start.mockImplementation(async () => {
        opts.onReady?.(worker.snapshot());
      });
      return worker;
    });
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          whenIdle: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
          intervalMs: 300_000,
          isRefreshAvailable: vi.fn(() => true),
          refreshNow: vi.fn(),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['github'] },
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        trustedWorkspace: true,
        channelWorkerSupervisorFactory: factory,
        channelServicePidfile: {
          readServiceInfo: vi.fn(() => null),
          writeServeServiceInfo: vi.fn(),
          reserveServeServiceInfo: vi.fn(),
          removeServiceInfo: vi.fn(),
          removeServeServiceInfo: vi.fn(() => true),
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });

    type WatchDeps = NonNullable<
      ReturnType<
        NonNullable<NonNullable<typeof timerOptions>['getPrWatchDeps']>
      >
    >;
    let subscribed: WatchDeps | undefined;
    await vi.waitFor(
      () => {
        subscribed = timerOptions?.getPrWatchDeps?.();
        expect(subscribed?.drainEnabled).not.toBe(false);
        expect(timerOptions?.getPrDrainDeps?.()).toBeDefined();
      },
      { timeout: 15_000 },
    );
    const subscribedDir = subscribed!.watchDir;
    const claimed = await claimPrWatchOwnership(subscribedDir);
    expect(claimed.kind).toBe('claimed');

    // Empty subscription -> switches to workspace-scoped pr-watch-ui/<hash> and
    // releases the previous pr-watch/owner.pid immediately.
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ channels: { telegram: { type: 'telegram' } } }),
    );
    let uiOnly: WatchDeps | undefined;
    await vi.waitFor(
      () => {
        uiOnly = timerOptions?.getPrWatchDeps?.();
        expect(uiOnly?.watchDir).not.toBe(subscribedDir);
      },
      { timeout: 15_000 },
    );
    await vi.waitFor(
      () => {
        expect(fs.existsSync(path.join(subscribedDir, 'owner.pid'))).toBe(
          false,
        );
      },
      { timeout: 15_000 },
    );
    expect(timerOptions?.getPrDrainDeps?.()).toBeUndefined();
  });

  it('installs prWatchDrainNow on the app and forwards to the timer', async () => {
    // The link that turns a real resume into timer.drainNow. The route-side
    // hook is pinned in the multi-workspace suite against a local it assigns
    // itself; nothing there observes this installation, so dropping or renaming
    // it would leave every resume answering 200 while the reader's `?.()`
    // silently no-ops.
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-install-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const drainNow = vi.fn(async () => {});
    const refreshNow = vi.fn(async () => ({
      kind: 'ok' as const,
      pr: { number: 42, url: 'https://github.com/o/r/pull/42' },
    }));
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockReturnValue({
      dispose: vi.fn(),
      stopWatch: vi.fn(async () => {}),
      whenIdle: vi.fn(async () => {}),
      drainNow,
      intervalMs: 300_000,
      isRefreshAvailable: vi.fn(() => true),
      refreshNow,
    });
    let app: { locals: Record<string, unknown> } | undefined;
    const originalCreateServeApp = serverModule.createServeApp;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation((...args) => {
      const created = originalCreateServeApp(...args);
      app = created as unknown as { locals: Record<string, unknown> };
      return created;
    });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();

    type DrainNow = (cwd: string, sessionId?: string) => void;
    let installed: DrainNow | undefined;
    await vi.waitFor(
      () => {
        installed = app?.locals['prWatchDrainNow'] as DrainNow | undefined;
        expect(installed).toBeTypeOf('function');
      },
      { timeout: 15_000 },
    );

    installed?.(workspace, 'session-install');
    await vi.waitFor(() =>
      expect(drainNow).toHaveBeenCalledWith(workspace, 'session-install'),
    );

    const refreshBound = app?.locals['sessionPrRefreshBound'] as
      | ((
          runtime: object,
          sessionId: string,
          prNumber: number,
        ) => Promise<unknown>)
      | undefined;
    expect(refreshBound).toBeTypeOf('function');
    const selectedRuntime = { workspaceCwd: workspace };
    await refreshBound?.(selectedRuntime, 'session-refresh', 42);
    expect(refreshNow).toHaveBeenCalledWith(
      selectedRuntime,
      'session-refresh',
      42,
    );

    // A rejecting drain must be swallowed by the installer's own catch: the
    // serve fast path installs no process-level unhandledRejection handler, so
    // an escaping rejection would take the daemon down.
    const escaped: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      escaped.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      drainNow.mockRejectedValueOnce(new Error('drain blew up'));
      installed?.(workspace, 'session-reject');
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(escaped).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  it('enriches daemon event loop stall warnings with in-flight HTTP routes and active background tasks', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-stall-context-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);

    let onNewMaxStall: ((maxMs: number) => void) | undefined;
    vi.spyOn(coreRuntime, 'startEventLoopLagMonitor').mockImplementation(
      (opts) => {
        onNewMaxStall = opts?.onNewMaxStall;
        return {
          snapshot: () => ({
            meanMs: 1,
            p50Ms: 1,
            p99Ms: 2,
            maxMs: 2,
            stallsOver100Ms: 0,
            stallsOver1000Ms: 0,
          }),
          dispose: vi.fn(),
        };
      },
    );

    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (opts) => {
        timerOptions = opts;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          whenIdle: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
          intervalMs: 300_000,
          isRefreshAvailable: vi.fn(() => true),
          refreshNow: vi.fn(),
        };
      },
    );

    let releasePendingRequest: (() => void) | undefined;
    let requestArrived: (() => void) | undefined;
    const arrivedPromise = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });
    const originalCreateServeApp = serverModule.createServeApp;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation((...args) => {
      const app = originalCreateServeApp(...args);
      // Prepend a controlled in-flight route behind the inFlightTracker
      // middleware by intercepting a test path before 404.
      app.get('/workspaces/:workspace/git/stall-probe', (_req, res) => {
        requestArrived?.();
        new Promise<void>((resolve) => {
          releasePendingRequest = resolve;
        }).then(
          () => {
            res.status(200).json({ ok: true });
          },
          () => {},
        );
      });
      return app;
    });

    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => {
      expect(onNewMaxStall).toBeTypeOf('function');
      expect(timerOptions?.daemonLog).toBeDefined();
      expect(timerOptions?.trackBackgroundTask).toBeTypeOf('function');
    });

    const warnSpy = vi.spyOn(timerOptions!.daemonLog!, 'warn');
    const inFlightFetch = fetch(
      `${handle.url}/workspaces/${encodeURIComponent(workspace)}/git/stall-probe`,
      { headers: { authorization: 'Bearer secret-token' } },
    );
    await arrivedPromise;
    const endTask = timerOptions!.trackBackgroundTask!('pr-refresh-tick');

    try {
      onNewMaxStall!(1250.5);
      expect(warnSpy).toHaveBeenCalledWith('daemon event loop stall detected', {
        maxMs: 1250.5,
        inFlightRequests: 1,
        inFlightRoutes: 'GET /workspaces/:workspace/git/stall-probe',
        activeTasks: 'pr-refresh-tick',
      });
    } finally {
      endTask();
      releasePendingRequest?.();
      await inFlightFetch;
    }

    warnSpy.mockClear();
    onNewMaxStall!(2500);
    expect(warnSpy).toHaveBeenCalledWith('daemon event loop stall detected', {
      maxMs: 2500,
      inFlightRequests: 0,
    });
  });
});
