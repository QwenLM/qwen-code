/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readPidfileProcessToken } from '@qwen-code/serve/support/commands/channel/pidfile.js';
import type {
  ChannelWorkerSnapshot,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import { resolveManagedLocalPrWatchUiDirOptions } from './server/pr-watch-deps.js';
import * as refreshModule from './server/session-pr-refresh.js';
import {
  buildPrWatchOwnerRecord,
  claimPrWatchOwnership,
  defaultPrWatchDir,
  defaultPrWatchUiDir,
  prWatchOwnerPath,
  releaseOwnedPrWatch,
  writePrWatchState,
} from './server/pr-watch-store.js';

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

function makeFakeBridge(): HttpAcpBridge {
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

describe('runQwenServe Managed Local PR-watch UI directory isolation', () => {
  let tmpDir: string | undefined;
  let handle: RunHandle | undefined;
  const claimedDirs: string[] = [];

  afterEach(async () => {
    for (const dir of claimedDirs.splice(0)) {
      await releaseOwnedPrWatch(dir).catch(() => {});
    }
    await handle?.close();
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  async function bootManagedServe(options: {
    workspace: string;
    dataDirectory?: string;
    productScope: string;
    watchEventsEnv?: string;
    withGithubChannel?: boolean;
  }) {
    vi.stubEnv('QWEN_SESSION_PR_WATCH_EVENTS', options.watchEventsEnv ?? '');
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
          isRefreshAvailable: vi.fn(() => true),
          refreshNow: vi.fn(),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () =>
        makeFakeBridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );

    const channelDeps = options.withGithubChannel
      ? (() => {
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
          const factory = vi.fn(
            (opts: CreateChannelWorkerSupervisorOptions) => {
              worker.start.mockImplementation(async () => {
                opts.onReady?.(worker.snapshot());
              });
              return worker;
            },
          );
          return {
            trustedWorkspace: true,
            channelWorkerSupervisorFactory: factory,
            channelServicePidfile: {
              readServiceInfo: vi.fn(() => null),
              writeServeServiceInfo: vi.fn(),
              reserveServeServiceInfo: vi.fn(),
              removeServiceInfo: vi.fn(),
              removeServeServiceInfo: vi.fn(() => true),
            },
          };
        })()
      : {};

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: options.workspace,
        maxSessions: 1,
        token: 'secret-token',
        requireAuth: true,
        serveWebShell: false,
        ...(options.withGithubChannel
          ? { channelSelection: { mode: 'names' as const, names: ['github'] } }
          : {}),
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        installSignalHandlers: false,
        ...channelDeps,
        managedLocalWeb: {
          javaUrl: 'http://127.0.0.1:5011',
          signingKey: 'private-signing-key',
          tenantId: 'local',
          actorId: 'owner',
          agentId: 'qwen-code',
          productScope: options.productScope,
          ...(options.dataDirectory !== undefined
            ? { dataDirectory: options.dataDirectory }
            : {}),
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(
      () => expect(timerOptions?.getPrWatchDeps?.()).toBeDefined(),
      {
        timeout: 15_000,
      },
    );
    return {
      deps: timerOptions!.getPrWatchDeps!()!,
      getPrWatchDeps: () => timerOptions?.getPrWatchDeps?.(),
    };
  }

  it('isolates observation-only pr-watch-ui under managed dataDirectory so a standalone owner on the same workspace does not block it', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-pr-watch-')),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    const managedDataDir = path.join(tmpDir, 'managed-local');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(managedDataDir, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const standaloneDir = defaultPrWatchUiDir(workspace);
    fs.mkdirSync(standaloneDir, { recursive: true, mode: 0o700 });
    const sleeper = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    try {
      const childPid = sleeper.pid!;
      fs.writeFileSync(
        prWatchOwnerPath(standaloneDir),
        JSON.stringify({
          ...buildPrWatchOwnerRecord(),
          pid: childPid,
          procStart: readPidfileProcessToken(childPid),
        }),
      );

      const { deps } = await bootManagedServe({
        workspace,
        dataDirectory: managedDataDir,
        productScope: 'local:install-1',
      });

      expect(deps.drainEnabled).toBe(false);
      expect(deps.watchDir).not.toBe(standaloneDir);
      expect(path.dirname(deps.watchDir)).toBe(
        path.join(managedDataDir, 'pr-watch-ui'),
      );

      const claim = await claimPrWatchOwnership(deps.watchDir, () => {});
      expect(claim.kind).toBe('claimed');
      claimedDirs.push(deps.watchDir);
    } finally {
      sleeper.kill('SIGTERM');
    }
  });

  it('still isolates observation-only pr-watch-ui via productScope when managedLocalWeb omits dataDirectory', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-pr-watch-scope-')),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const { deps } = await bootManagedServe({
      workspace,
      productScope: 'local:embedder-only',
    });

    expect(deps.drainEnabled).toBe(false);
    expect(deps.watchDir).not.toBe(defaultPrWatchUiDir(workspace));
    expect(path.dirname(deps.watchDir)).toBe(
      path.join(fakeHome, 'serve', 'pr-watch-ui'),
    );
  });

  it('keeps the shared global pr-watch directory when prompt drain is enabled on Managed Local', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-pr-watch-drain-')),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    const managedDataDir = path.join(tmpDir, 'managed-local');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(managedDataDir, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const { deps } = await bootManagedServe({
      workspace,
      dataDirectory: managedDataDir,
      productScope: 'local:install-drain',
      watchEventsEnv: 'head_change',
    });

    expect(deps.drainEnabled).not.toBe(false);
    expect(deps.watchDir).toBe(defaultPrWatchDir());
  });

  it('preserves managed dataDirectory isolation across hosted-channel signature rebuilds and drain round-trips', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-pr-watch-rebuild-')),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    const managedDataDir = path.join(tmpDir, 'managed-local');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.mkdirSync(managedDataDir, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const settingsPath = path.join(workspace, '.qwen', 'settings.json');
    const writeChannels = (channels: Record<string, unknown>): void => {
      fs.writeFileSync(settingsPath, JSON.stringify({ channels }));
    };
    writeChannels({
      github: { type: 'github', baseUrl: 'https://first.fixture.example.com' },
    });

    const expectedManagedDir = defaultPrWatchUiDir(
      workspace,
      resolveManagedLocalPrWatchUiDirOptions({
        dataDirectory: managedDataDir,
        productScope: 'local:install-rebuild',
      }),
    );
    const standaloneDir = defaultPrWatchUiDir(workspace);
    expect(expectedManagedDir).not.toBe(standaloneDir);

    const { getPrWatchDeps } = await bootManagedServe({
      workspace,
      dataDirectory: managedDataDir,
      productScope: 'local:install-rebuild',
      withGithubChannel: true,
    });

    let first: ReturnType<typeof getPrWatchDeps>;
    await vi.waitFor(
      () => {
        first = getPrWatchDeps();
        expect(first?.allowedHosts.has('first.fixture.example.com')).toBe(true);
      },
      { timeout: 15_000 },
    );
    expect(first?.drainEnabled).toBe(false);
    expect(first?.watchDir).toBe(expectedManagedDir);

    const claim = await claimPrWatchOwnership(first!.watchDir, () => {});
    expect(claim.kind).toBe('claimed');
    claimedDirs.push(first!.watchDir);

    // Changing the hosted channel list changes the channel signature and forces
    // resolvePrWatchDeps to rebuild; uiWatchDirOptions must survive the rebuild
    // and keep the same managed watchDir and lock registry.
    writeChannels({
      github: { type: 'github', baseUrl: 'https://second.fixture.example.com' },
    });
    let rebuilt: ReturnType<typeof getPrWatchDeps>;
    await vi.waitFor(
      () => {
        rebuilt = getPrWatchDeps();
        expect(rebuilt?.allowedHosts.has('second.fixture.example.com')).toBe(
          true,
        );
      },
      { timeout: 15_000 },
    );
    expect(rebuilt).not.toBe(first);
    expect(rebuilt?.drainEnabled).toBe(false);
    expect(rebuilt?.watchDir).toBe(expectedManagedDir);
    expect(rebuilt?.watchDir).not.toBe(standaloneDir);
    expect(rebuilt?.locks).toBe(first?.locks);
    expect(fs.existsSync(prWatchOwnerPath(expectedManagedDir))).toBe(true);

    // Enabling a prompt-transition subscription switches to the shared global
    // pr-watch dir (releasing the managed UI owner.pid), and dropping the
    // subscription returns to the exact same isolated managed UI dir.
    writeChannels({
      github: {
        type: 'github',
        baseUrl: 'https://second.fixture.example.com',
        deliverToBoundSessions: true,
        prWatchEvents: ['ci_failure'],
      },
    });
    await vi.waitFor(
      () => {
        const subscribed = getPrWatchDeps();
        expect(subscribed?.drainEnabled).not.toBe(false);
        expect(subscribed?.watchDir).toBe(defaultPrWatchDir());
      },
      { timeout: 15_000 },
    );
    await vi.waitFor(
      () => {
        expect(fs.existsSync(prWatchOwnerPath(expectedManagedDir))).toBe(false);
      },
      { timeout: 15_000 },
    );

    const globalClaim = await claimPrWatchOwnership(
      defaultPrWatchDir(),
      () => {},
    );
    expect(globalClaim.kind).toBe('claimed');
    claimedDirs.push(defaultPrWatchDir());

    writeChannels({ telegram: { type: 'telegram' } });
    await vi.waitFor(
      () => {
        const returned = getPrWatchDeps();
        expect(returned?.drainEnabled).toBe(false);
        expect(returned?.watchDir).toBe(expectedManagedDir);
      },
      { timeout: 15_000 },
    );
    await vi.waitFor(
      () => {
        expect(fs.existsSync(prWatchOwnerPath(defaultPrWatchDir()))).toBe(
          false,
        );
      },
      { timeout: 15_000 },
    );
  });

  it('preserves productScope isolation across hosted-channel rebuilds when dataDirectory is omitted', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(
        path.join(os.tmpdir(), 'qws-managed-pr-watch-scope-rebuild-'),
      ),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const settingsPath = path.join(workspace, '.qwen', 'settings.json');
    const writeChannels = (baseUrl: string): void => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ channels: { github: { type: 'github', baseUrl } } }),
      );
    };
    writeChannels('https://first.scope.example.com');

    const expectedScopedDir = defaultPrWatchUiDir(
      workspace,
      resolveManagedLocalPrWatchUiDirOptions({
        productScope: 'local:scope-rebuild',
      }),
    );
    const standaloneDir = defaultPrWatchUiDir(workspace);
    expect(expectedScopedDir).not.toBe(standaloneDir);

    const { getPrWatchDeps } = await bootManagedServe({
      workspace,
      productScope: 'local:scope-rebuild',
      withGithubChannel: true,
    });

    let first: ReturnType<typeof getPrWatchDeps>;
    await vi.waitFor(
      () => {
        first = getPrWatchDeps();
        expect(first?.allowedHosts.has('first.scope.example.com')).toBe(true);
      },
      { timeout: 15_000 },
    );
    expect(first?.drainEnabled).toBe(false);
    expect(first?.watchDir).toBe(expectedScopedDir);

    writeChannels('https://second.scope.example.com');
    let rebuilt: ReturnType<typeof getPrWatchDeps>;
    await vi.waitFor(
      () => {
        rebuilt = getPrWatchDeps();
        expect(rebuilt?.allowedHosts.has('second.scope.example.com')).toBe(
          true,
        );
      },
      { timeout: 15_000 },
    );
    expect(rebuilt).not.toBe(first);
    expect(rebuilt?.drainEnabled).toBe(false);
    expect(rebuilt?.watchDir).toBe(expectedScopedDir);
    expect(rebuilt?.watchDir).not.toBe(standaloneDir);
    expect(rebuilt?.locks).toBe(first?.locks);
  });

  async function seedDiagnosticWatchStore(watchDir: string): Promise<void> {
    fs.mkdirSync(watchDir, { recursive: true, mode: 0o700 });
    const identity = {
      host: 'github.com',
      repo: 'owner/repo',
      number: 42,
    };
    await writePrWatchState(watchDir, identity, {
      pr: identity,
      observedAt: '2026-12-19T00:00:00.000Z',
    });
    fs.writeFileSync(path.join(watchDir, `${'b'.repeat(40)}.json`), '{broken');
  }

  async function fetchWatchDiagnostics(): Promise<{
    watches: Array<{ key: string }>;
    invalidCount: number;
    unreadableCount: number;
    unavailable?: true;
  }> {
    const response = await fetch(
      `${handle!.url}/autofix-pr/watch-diagnostics`,
      { headers: { authorization: 'Bearer secret-token' } },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      watches: Array<{ key: string }>;
      invalidCount: number;
      unreadableCount: number;
      unavailable?: true;
    };
  }

  it('serves real PR-watch diagnostics through the booted runQwenServe route', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-pr-watch-diag-')),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    const managedDataDir = path.join(tmpDir, 'managed-local');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(managedDataDir, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const { deps } = await bootManagedServe({
      workspace,
      dataDirectory: managedDataDir,
      productScope: 'local:diagnostics',
    });
    await seedDiagnosticWatchStore(deps.watchDir);

    const body = await fetchWatchDiagnostics();
    expect(body.watches).toHaveLength(1);
    expect(body.watches[0]?.key).toBe('github.com/owner/repo#42');
    expect(body.invalidCount).toBe(1);
    expect(body.unreadableCount).toBe(0);
    expect(body.unavailable).toBeUndefined();
  });

  it('serves diagnostics from the shared drain directory after boot', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(
        path.join(os.tmpdir(), 'qws-managed-pr-watch-diag-drain-'),
      ),
    );
    const fakeHome = path.join(tmpDir, 'home-qwen');
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeHome);

    const { deps } = await bootManagedServe({
      workspace,
      productScope: 'local:diagnostics-drain',
      watchEventsEnv: 'head_change',
    });
    expect(deps.drainEnabled).not.toBe(false);
    expect(deps.watchDir).toBe(defaultPrWatchDir());
    await seedDiagnosticWatchStore(deps.watchDir);

    const body = await fetchWatchDiagnostics();
    expect(body.watches).toHaveLength(1);
    expect(body.watches[0]?.key).toBe('github.com/owner/repo#42');
    expect(body.invalidCount).toBe(1);
    expect(body.unreadableCount).toBe(0);
  });
});
