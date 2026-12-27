/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { runQwenServe } from './run-qwen-serve.js';
import * as serverModule from './server.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import type {
  ChannelWorkerSnapshot,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import type { ServiceInfo } from './support/commands/channel/pidfile.js';

// Topic sibling of run-qwen-serve.test.ts for the deferred `serve.channels`
// restore: readiness decoupling, control-lane ordering and shutdown while a
// configured channel is still connecting.

const mockManagerConstruction = vi.hoisted(() => ({ calls: 0 }));

vi.mock('./channel-worker-manager.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./channel-worker-manager.js')>();
  return {
    ...actual,
    createChannelWorkerManager: (
      ...args: Parameters<typeof actual.createChannelWorkerManager>
    ) => {
      mockManagerConstruction.calls += 1;
      return actual.createChannelWorkerManager(...args);
    },
  };
});

const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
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

describe('runQwenServe deferred serve.channels restore', () => {
  let tmpDir: string | undefined;
  let qwenHome: string | undefined;
  let previousQwenHome: string | undefined;

  beforeEach(() => {
    mockManagerConstruction.calls = 0;
    previousQwenHome = process.env['QWEN_HOME'];
    qwenHome = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-decouple-home-')),
    );
    process.env['QWEN_HOME'] = qwenHome;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
    if (qwenHome) {
      fs.rmSync(qwenHome, { recursive: true, force: true });
      qwenHome = undefined;
    }
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    previousQwenHome = undefined;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  function makeFakeBridge(): HttpAcpBridge {
    return {
      spawnOrAttach: vi.fn(),
      shutdown: vi.fn().mockResolvedValue(undefined),
      killAllSync: vi.fn(),
      getSession: vi.fn(),
      getAllSessions: vi.fn().mockReturnValue([]),
      publishWorkspaceEvent: vi.fn(),
      getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
      resume: vi.fn(),
      preheat: vi.fn().mockResolvedValue(undefined),
      getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
      isChannelLive: vi.fn().mockReturnValue(true),
    } as unknown as HttpAcpBridge;
  }

  function makeWorker(snapshot: ChannelWorkerSnapshot) {
    return {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(snapshot),
      killAllSync: vi.fn(),
      snapshot: vi.fn(() => snapshot),
      enqueueWebhookTask: vi
        .fn()
        .mockRejectedValue(new Error('Channel worker is not running.')),
      deliverChannelMessage: vi
        .fn()
        .mockRejectedValue(new Error('Channel worker is not running.')),
    };
  }

  function makePidfileDeps() {
    return {
      readServiceInfo: vi.fn<() => ServiceInfo | null>(() => null),
      writeServeServiceInfo: vi.fn(),
      reserveServeServiceInfo: vi.fn(),
      removeServiceInfo: vi.fn(),
      removeServeServiceInfo: vi.fn(() => true),
    };
  }

  function writeSettings(settings: Record<string, unknown>) {
    fs.mkdirSync(path.join(tmpDir!, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir!, '.qwen', 'settings.json'),
      JSON.stringify(settings),
    );
  }

  function newTmpDir(prefix: string) {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    return tmpDir;
  }

  function captureRouteDeps() {
    const captured: {
      deps: Parameters<typeof serverModule.createServeApp>[2] | undefined;
    } = { deps: undefined };
    const original = serverModule.createServeApp;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation((...args) => {
      captured.deps = args[2];
      return original(...args);
    });
    return captured;
  }

  it('refuses configured serve.channels when Channels are disabled', async () => {
    newTmpDir('qws-channels-disabled-');
    writeSettings({
      channels: { telegram: { type: 'telegram' } },
      serve: { channels: ['telegram'] },
    });
    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: tmpDir,
          token: 'secret',
          serveWebShell: false,
        },
        {
          bridge: makeFakeBridge(),
          channelServicePidfile: makePidfileDeps(),
          disableChannels: true,
        },
      ),
    ).rejects.toThrow('trusted-local does not support Channels.');
    expect(mockManagerConstruction.calls).toBe(0);
  });

  it('refuses enabling Channels after startup when Channels are disabled', async () => {
    newTmpDir('qws-channels-runtime-disabled-');
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        token: 'secret',
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        channelServicePidfile: makePidfileDeps(),
        disableChannels: true,
      },
    );
    try {
      const response = await fetch(`${handle.url}/workspace/channel`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          selection: { mode: 'names', names: ['telegram'] },
        }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'channel_worker_not_enabled',
      });
      expect(mockManagerConstruction.calls).toBe(0);
    } finally {
      await handle.close();
    }
  });

  it('decouples configured serve.channels connect from runtimeReady and exposes starting -> running', async () => {
    newTmpDir('qws-channel-decouple-ready-');
    writeSettings({
      channels: { telegram: { type: 'telegram' } },
      serve: { channels: ['telegram'] },
    });
    let releaseStart!: () => void;
    let currentState: ChannelWorkerSnapshot['state'] = 'starting';
    const worker = makeWorker({
      enabled: true,
      state: 'starting',
      pid: 4321,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    worker.snapshot.mockImplementation(() => ({
      enabled: true,
      state: currentState,
      pid: 4321,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
      ...(currentState === 'running'
        ? { adapters: [{ name: 'telegram', state: 'connected' as const }] }
        : {}),
    }));
    const pidfile = makePidfileDeps();
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        token: 'secret',
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        channelWorkerSupervisorFactory: vi.fn((opts) => {
          worker.start.mockImplementation(
            () =>
              new Promise<void>((resolve) => {
                releaseStart = () => {
                  currentState = 'running';
                  opts.onReady?.(worker.snapshot());
                  resolve();
                };
              }),
          );
          return worker;
        }),
        channelServicePidfile: pidfile,
        resolveOnListen: true,
        runtimeStartupTimeoutMs: 50,
      },
    );
    const headers = { Authorization: 'Bearer secret' };

    try {
      // runtimeReady settles immediately without waiting for channel connect,
      // and stays healthy past runtimeStartupTimeoutMs.
      await handle.runtimeReady;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(handle.server.listening).toBe(true);

      const startingStatus = (await (
        await fetch(`${handle.url}/daemon/status`, { headers })
      ).json()) as {
        status: string;
        issues: Array<{ code: string }>;
        runtime: { channelWorker: ChannelWorkerSnapshot };
      };
      expect(
        startingStatus.issues.some((i) => i.code === 'daemon_runtime_starting'),
      ).toBe(false);
      // `rollupStatus` folds any warning-level issue into `warning`, so the
      // daemon-level rollup is what an operator sees: pin it, not just the
      // absence of one issue code.
      expect(startingStatus.status).toBe('ok');
      expect(startingStatus.runtime.channelWorker).toMatchObject({
        enabled: true,
        state: 'starting',
        channels: ['telegram'],
      });
      // The same pending projection has to reach the channel control route,
      // which reads the control state rather than the status snapshot.
      const startingControl = (await (
        await fetch(`${handle.url}/workspace/channel`, { headers })
      ).json()) as {
        enabled: boolean;
        transition: string;
        pendingSelection: { mode: string; names?: string[] } | null;
        workers: Array<{ state: string; channels: string[] }>;
      };
      expect(startingControl).toMatchObject({
        enabled: true,
        transition: 'starting',
        pendingSelection: { mode: 'names', names: ['telegram'] },
      });
      expect(startingControl.workers).toHaveLength(1);
      expect(startingControl.workers[0]).toMatchObject({
        state: 'starting',
        channels: ['telegram'],
      });

      await vi.waitFor(() => expect(worker.start).toHaveBeenCalledOnce());
      releaseStart();

      await vi.waitFor(async () => {
        const readyStatus = (await (
          await fetch(`${handle.url}/daemon/status`, { headers })
        ).json()) as {
          status: string;
          runtime: { channelWorker: ChannelWorkerSnapshot };
        };
        expect(readyStatus.status).toBe('ok');
        expect(readyStatus.runtime.channelWorker).toMatchObject({
          enabled: true,
          state: 'running',
          pid: 4321,
          channels: ['telegram'],
        });
      });
      expect(pidfile.writeServeServiceInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          channels: ['telegram'],
          servePid: process.pid,
          workerPid: 4321,
        }),
      );
    } finally {
      releaseStart?.();
      await handle.close();
    }
  });

  it('cleans up explicit channels after the runtime startup deadline', async () => {
    newTmpDir('qws-channel-worker-timeout-');
    let releaseStart!: () => void;
    const worker = makeWorker({
      enabled: true,
      state: 'running',
      pid: 1234,
      channels: ['telegram'],
    });
    const pidfile = makePidfileDeps();
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        serveWebShell: false,
        channelSelection: {
          mode: 'names' as const,
          names: ['telegram'],
        },
      },
      {
        bridge: makeFakeBridge(),
        bootSettings: { serve: { channels: ['telegram'] } },
        channelWorkerSupervisorFactory: vi.fn((opts) => {
          worker.start.mockImplementation(
            () =>
              new Promise<void>((resolve) => {
                releaseStart = () => {
                  opts.onReady?.(worker.snapshot());
                  resolve();
                };
              }),
          );
          return worker;
        }),
        channelServicePidfile: pidfile,
        resolveOnListen: true,
        runtimeStartupTimeoutMs: 1,
      },
    );

    try {
      await expect(
        Promise.race([
          handle.runtimeReady,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('runtimeReady did not settle')),
              1000,
            ),
          ),
        ]),
      ).rejects.toThrow('Daemon runtime startup timed out after 1ms.');
      await vi.waitFor(() => {
        expect(handle.server.listening).toBe(false);
      });
      releaseStart();
      await new Promise((resolve) => setImmediate(resolve));
      await vi.waitFor(() => {
        expect(worker.stop).toHaveBeenCalled();
        expect(pidfile.removeServeServiceInfo).toHaveBeenCalledWith(
          process.pid,
        );
      });
      expect(pidfile.writeServeServiceInfo).not.toHaveBeenCalled();
    } finally {
      releaseStart?.();
      await handle.close();
    }
  });

  it('keeps a configured restore that never connects from tripping the runtime startup deadline', async () => {
    newTmpDir('qws-channel-decouple-deadline-');
    writeSettings({
      channels: { telegram: { type: 'telegram' } },
      serve: { channels: ['telegram'] },
    });
    let rejectStart!: (err: Error) => void;
    const worker = makeWorker({
      enabled: true,
      state: 'starting',
      channels: ['telegram'],
    });
    worker.start.mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectStart = reject;
        }),
    );
    worker.stop.mockImplementation(async () => {
      rejectStart?.(new Error('Channel worker stopped during startup.'));
    });
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        token: 'secret',
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        channelWorkerSupervisorFactory: vi.fn(() => worker),
        channelServicePidfile: makePidfileDeps(),
        resolveOnListen: true,
        // The deadline is far shorter than the pending connect: only the
        // explicit `--channel` path may still be killed by it.
        runtimeStartupTimeoutMs: 20,
      },
    );
    const headers = { Authorization: 'Bearer secret' };

    try {
      await expect(handle.runtimeReady).resolves.toBeUndefined();
      await vi.waitFor(() => expect(worker.start).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(handle.server.listening).toBe(true);
      const status = (await (
        await fetch(`${handle.url}/daemon/status`, { headers })
      ).json()) as {
        status: string;
        issues: Array<{ code: string }>;
        runtime: { channelWorker: ChannelWorkerSnapshot };
      };
      expect(status.status).toBe('ok');
      expect(status.issues.map((issue) => issue.code)).not.toContain(
        'daemon_runtime_starting',
      );
      expect(status.runtime.channelWorker.state).toBe('starting');
    } finally {
      await handle.close();
    }
  });

  it('closes promptly without leaking lease or recording restore failure while configured channels are connecting', async () => {
    newTmpDir('qws-channel-decouple-close-');
    writeSettings({
      channels: { telegram: { type: 'telegram' } },
      serve: { channels: ['telegram'] },
    });
    let rejectStart!: (err: Error) => void;
    const worker = makeWorker({
      enabled: true,
      state: 'starting',
      pid: 5678,
      channels: ['telegram'],
    });
    worker.start.mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectStart = reject;
        }),
    );
    worker.stop.mockImplementation(async () => {
      rejectStart?.(new Error('Channel worker stopped during startup.'));
    });
    const pidfile = makePidfileDeps();
    const captured = captureRouteDeps();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        channelWorkerSupervisorFactory: vi.fn(() => worker),
        channelServicePidfile: pidfile,
        resolveOnListen: true,
      },
    );

    try {
      await handle.runtimeReady;
      await vi.waitFor(() => expect(worker.start).toHaveBeenCalledOnce());

      const closeStart = performance.now();
      await handle.close();
      expect(performance.now() - closeStart).toBeLessThan(2000);
      expect(worker.stop).toHaveBeenCalled();
      expect(pidfile.removeServeServiceInfo).toHaveBeenCalledWith(process.pid);
      const written = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .join('');
      expect(written).not.toContain('was not restored');
      // Recording and reporting are separate callbacks: a restore the operator
      // stopped must leave no persistent restore-failure record either.
      expect(captured.deps!.getChannelRestoreFailures!()).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it('terminates a real spawned channel worker child process without orphans on immediate close', async () => {
    newTmpDir('qws-channel-decouple-realproc-');
    writeSettings({
      channels: { telegram: { type: 'telegram' } },
      serve: { channels: ['telegram'] },
    });
    const fakeEntry = path.join(tmpDir!, 'slow-worker.mjs');
    // Stays alive without sending IPC `ready` until SIGTERM arrives.
    fs.writeFileSync(
      fakeEntry,
      [
        "process.on('SIGTERM', () => process.exit(0));",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const pidfile = makePidfileDeps();
    let spawnedPid: number | undefined;
    const { createChannelWorkerSupervisor } = await import(
      './channel-worker-supervisor.js'
    );
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        channelWorkerSupervisorFactory: (workerOpts) => {
          const supervisor = createChannelWorkerSupervisor({
            ...workerOpts,
            cliEntryPath: fakeEntry,
            startupTimeoutMs: 30_000,
          });
          const origStart = supervisor.start.bind(supervisor);
          return {
            ...supervisor,
            start: async () => {
              const p = origStart();
              spawnedPid = supervisor.snapshot().pid;
              return p;
            },
          };
        },
        channelServicePidfile: pidfile,
        resolveOnListen: true,
      },
    );

    try {
      await handle.runtimeReady;
      await vi.waitFor(() => {
        expect(spawnedPid).toBeTypeOf('number');
      });
      // Confirm the child process is actually alive before closing.
      expect(() => process.kill(spawnedPid!, 0)).not.toThrow();

      await handle.close();

      expect(pidfile.removeServeServiceInfo).toHaveBeenCalledWith(process.pid);
      // Confirm the real child process exited (no orphan process).
      let alive = true;
      try {
        process.kill(spawnedPid!, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      await handle.close();
      if (spawnedPid) {
        try {
          process.kill(spawnedPid, 'SIGKILL');
        } catch {
          // already dead
        }
      }
    }
  });

  it('serializes a concurrent selection replace behind failing background serve.channels without clobbering it', async () => {
    newTmpDir('qws-channel-decouple-race-');
    writeSettings({
      channels: {
        telegram: { type: 'telegram' },
        feishu: { type: 'feishu' },
      },
      serve: { channels: ['telegram'] },
    });
    let failInitial!: (err: Error) => void;
    const initialWorker = makeWorker({
      enabled: true,
      state: 'starting',
      channels: ['telegram'],
    });
    initialWorker.start.mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          failInitial = reject;
        }),
    );
    const replacementWorker = makeWorker({
      enabled: true,
      state: 'running',
      pid: 9876,
      channels: ['feishu'],
      requestedChannels: ['feishu'],
      adapters: [{ name: 'feishu', state: 'connected' }],
    });
    const factory = vi.fn((opts: CreateChannelWorkerSupervisorOptions) => {
      if (
        opts.selection.mode === 'names' &&
        opts.selection.names.includes('telegram')
      ) {
        return initialWorker;
      }
      replacementWorker.start.mockImplementation(async () => {
        opts.onReady?.(replacementWorker.snapshot());
      });
      return replacementWorker;
    });
    const pidfile = makePidfileDeps();
    const captured = captureRouteDeps();
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        token: 'secret',
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        channelWorkerSupervisorFactory: factory,
        channelServicePidfile: pidfile,
        resolveOnListen: true,
      },
    );
    const headers = { Authorization: 'Bearer secret' };

    try {
      await handle.runtimeReady;
      await vi.waitFor(() =>
        expect(initialWorker.start).toHaveBeenCalledOnce(),
      );

      // Queue the replacement on the control lane while the boot restore is
      // provably still in flight, then fail the boot restore. No timed sleep
      // decides the interleaving.
      const replacing = captured.deps!.setChannelWorkerSelection!({
        mode: 'names',
        names: ['feishu'],
      });
      expect(replacementWorker.start).not.toHaveBeenCalled();
      failInitial(new Error('telegram connect failed'));

      await expect(replacing).resolves.toMatchObject({ changed: true });
      expect(replacementWorker.start).toHaveBeenCalledOnce();
      expect(replacementWorker.stop).not.toHaveBeenCalled();

      const status = (await (
        await fetch(`${handle.url}/daemon/status`, { headers })
      ).json()) as {
        issues: Array<{ code: string }>;
        runtime: { channelWorker: ChannelWorkerSnapshot };
      };
      expect(status.runtime.channelWorker).toMatchObject({
        enabled: true,
        state: 'running',
        channels: ['feishu'],
      });
      expect(
        status.issues.filter((i) => i.code === 'channel_restore_failed'),
      ).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it('serializes DELETE and reload behind in-flight background serve.channels startup', async () => {
    newTmpDir('qws-channel-decouple-ctrl-');
    writeSettings({
      channels: { telegram: { type: 'telegram' } },
      serve: { channels: ['telegram'] },
    });
    let releaseStart!: () => void;
    const worker = makeWorker({
      enabled: true,
      state: 'running',
      pid: 7777,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    const events: string[] = [];
    worker.stop.mockImplementation(async () => {
      events.push('stop');
    });
    const pidfile = makePidfileDeps();
    const captured = captureRouteDeps();
    let launchCount = 0;
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        token: 'secret',
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        channelWorkerSupervisorFactory: vi.fn((opts) => {
          launchCount += 1;
          if (launchCount === 1) {
            worker.start.mockImplementationOnce(
              () =>
                new Promise<void>((resolve) => {
                  events.push('start-begin');
                  releaseStart = () => {
                    events.push('start-end');
                    opts.onReady?.(worker.snapshot());
                    resolve();
                  };
                }),
            );
          } else {
            worker.start.mockImplementationOnce(async () => {
              events.push('reload-start');
              opts.onReady?.(worker.snapshot());
            });
          }
          return worker;
        }),
        channelServicePidfile: pidfile,
        resolveOnListen: true,
      },
    );

    try {
      await handle.runtimeReady;
      await vi.waitFor(() => expect(worker.start).toHaveBeenCalledOnce());
      pidfile.writeServeServiceInfo.mockClear();

      // Dispatch through the captured route deps, not timed HTTP calls: both
      // reach `manager.reload()` / `manager.stopSelection()` synchronously once
      // the manager exists, so the lane order is deterministic and the boot
      // restore is provably still in flight (`releaseStart` is not called yet).
      const reloading = captured.deps!.reloadChannelWorker!();
      const stopping = captured.deps!.stopChannelWorker!();
      expect(events).toEqual(['start-begin']);

      releaseStart();

      await expect(reloading).resolves.toMatchObject({ state: 'running' });
      // The reload rewrites the service lease for the relaunched worker before
      // the queued stop removes it again.
      expect(pidfile.writeServeServiceInfo).toHaveBeenCalledWith(
        expect.objectContaining({ servePid: process.pid, workerPid: 7777 }),
      );
      await expect(stopping).resolves.toMatchObject({ changed: true });
      expect(events).toEqual([
        'start-begin',
        'start-end',
        'stop',
        'reload-start',
        'stop',
      ]);
      expect(pidfile.removeServeServiceInfo).toHaveBeenCalledWith(process.pid);
    } finally {
      releaseStart?.();
      await handle.close();
    }
  });

  it('answers 503 daemon_draining without building a manager when shutdown latches mid-construction', async () => {
    newTmpDir('qws-channel-mid-construction-drain-');
    writeSettings({ channels: { telegram: { type: 'telegram' } } });
    // The certifier runs after `await ensureChannelRuntime()`, i.e. once the
    // request is already past the route's and the constructor's draining
    // pre-checks. Latching shutdown here is the window the abort guards cover.
    let certifierCalls = 0;
    let closing: Promise<void> | undefined;
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        token: 'secret',
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        resolveOnListen: true,
        channelWorkerSupervisorFactory: vi.fn(() =>
          makeWorker({
            enabled: true,
            state: 'running',
            channels: ['telegram'],
          }),
        ),
        channelServicePidfile: makePidfileDeps(),
        channelWorkerUrlCertifier: () => {
          certifierCalls += 1;
          closing = handle.close();
          closing.catch(() => undefined);
        },
      },
    );

    try {
      await handle.runtimeReady;
      const res = await fetch(`${handle.url}/workspace/channel`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          selection: { mode: 'names', names: ['telegram'] },
        }),
      });
      expect(certifierCalls).toBe(1);
      // A codeless Error here would fall through to sendBridgeError (500) and
      // tell a retrying client that a correct shutdown was an internal error.
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'daemon_draining' });
      // The caller-level re-check produces the same 503, so pin the guard's own
      // contribution: no manager may be constructed inside the shutdown window.
      expect(mockManagerConstruction.calls).toBe(0);
      await closing;
    } finally {
      await handle.close();
    }
  });

  it('projects queued secondary workspaces as starting while an earlier workspace connects', async () => {
    const root = newTmpDir('qws-channel-decouple-multi-');
    const primary = path.join(root, 'primary');
    const secondary = path.join(root, 'secondary');
    fs.mkdirSync(path.join(primary, '.qwen'), { recursive: true });
    fs.mkdirSync(path.join(secondary, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(qwenHome!, 'trustedFolders.json'),
      JSON.stringify({
        [primary]: 'TRUST_FOLDER',
        [secondary]: 'TRUST_FOLDER',
      }),
    );
    fs.writeFileSync(
      path.join(primary, '.qwen', 'settings.json'),
      JSON.stringify({
        channels: { telegram: { type: 'telegram' } },
        serve: { channels: ['telegram'] },
      }),
    );
    fs.writeFileSync(
      path.join(secondary, '.qwen', 'settings.json'),
      JSON.stringify({
        channels: { feishu: { type: 'feishu' } },
        serve: { channels: ['feishu'] },
      }),
    );
    let releasePrimary!: () => void;
    let primaryState: ChannelWorkerSnapshot['state'] = 'starting';
    let secondaryState: ChannelWorkerSnapshot['state'] = 'disabled';
    const primaryWorker = makeWorker({
      enabled: true,
      state: 'starting',
      pid: 2001,
      channels: ['telegram'],
    });
    primaryWorker.snapshot.mockImplementation(() => ({
      enabled: true,
      state: primaryState,
      pid: 2001,
      channels: ['telegram'],
    }));
    const secondaryWorker = makeWorker({
      enabled: true,
      state: 'disabled',
      channels: ['feishu'],
    });
    secondaryWorker.snapshot.mockImplementation(() => ({
      enabled: true,
      state: secondaryState,
      ...(secondaryState === 'running' ? { pid: 2002 } : {}),
      channels: ['feishu'],
    }));
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: [primary, secondary],
        token: 'secret',
        serveWebShell: false,
      },
      {
        daemonLogBaseDir: path.join(root, 'debug'),
        channelWorkerSupervisorFactory: vi.fn((opts) => {
          if (opts.workspace === primary) {
            primaryWorker.start.mockImplementation(
              () =>
                new Promise<void>((resolve) => {
                  releasePrimary = () => {
                    primaryState = 'running';
                    opts.onReady?.(primaryWorker.snapshot());
                    resolve();
                  };
                }),
            );
            return primaryWorker;
          }
          secondaryWorker.start.mockImplementation(async () => {
            secondaryState = 'running';
            opts.onReady?.(secondaryWorker.snapshot());
          });
          return secondaryWorker;
        }),
        channelServicePidfile: makePidfileDeps(),
        resolveOnListen: true,
      },
    );
    const headers = { Authorization: 'Bearer secret' };

    try {
      await handle.runtimeReady;
      await vi.waitFor(() =>
        expect(primaryWorker.start).toHaveBeenCalledOnce(),
      );
      expect(secondaryWorker.start).not.toHaveBeenCalled();

      // Secondary is queued behind primary in ChannelWorkerGroup.start(); its
      // raw supervisor snapshot is still `disabled`, so both status and control
      // must project it as `starting` rather than flickering disabled.
      const statusRes = (await (
        await fetch(`${handle.url}/daemon/status`, { headers })
      ).json()) as {
        runtime: { channelWorkers: Array<{ state: string; primary: boolean }> };
      };
      expect(statusRes.runtime.channelWorkers.map((w) => w.state)).toEqual([
        'starting',
        'starting',
      ]);
      const controlRes = (await (
        await fetch(`${handle.url}/workspace/channel`, { headers })
      ).json()) as { workers: Array<{ state: string }> };
      expect(controlRes.workers.map((w) => w.state)).toEqual([
        'starting',
        'starting',
      ]);

      releasePrimary();
      await vi.waitFor(async () => {
        const done = (await (
          await fetch(`${handle.url}/daemon/status`, { headers })
        ).json()) as {
          runtime: { channelWorkers: Array<{ state: string }> };
        };
        expect(done.runtime.channelWorkers.map((w) => w.state)).toEqual([
          'running',
          'running',
        ]);
      });
    } finally {
      releasePrimary?.();
      await handle.close();
    }
  });
});
