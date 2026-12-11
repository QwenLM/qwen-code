/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application } from 'express';
import * as coreTelemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';

const prRefreshMocks = vi.hoisted(() => ({
  startSessionPrRefreshTimer: vi.fn(),
  installSessionPrRefreshLocals: vi.fn(),
  disposeTimer: vi.fn(),
  stopWatch: vi.fn(async () => {}),
}));

vi.mock('./server/session-pr-refresh.js', () => ({
  startSessionPrRefreshTimer: (...args: unknown[]) =>
    prRefreshMocks.startSessionPrRefreshTimer(...args),
  installSessionPrRefreshLocals: (...args: unknown[]) =>
    prRefreshMocks.installSessionPrRefreshLocals(...args),
}));

import * as serverModule from './server.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';

function makeFakeBridge(): HttpAcpBridge {
  return {
    listSessions: vi.fn(() => []),
    isChannelLive: vi.fn(() => false),
    queryWorkspaceStatus: vi.fn(async () => ({})),
    invokeWorkspaceCommand: vi.fn(async () => ({})),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 0,
      failed: 0,
    })),
    publishWorkspaceEvent: vi.fn(),
    shutdown: vi.fn(async () => {}),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe session-pr-refresh appReady gate and generation re-check (R3-3)', () => {
  let rootDir: string;
  let workspaceDir: string;
  let debugDir: string;
  let runtimeDir: string;
  let originalRuntimeDir: string | undefined;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    prRefreshMocks.startSessionPrRefreshTimer.mockReturnValue({
      dispose: prRefreshMocks.disposeTimer,
      stopWatch: prRefreshMocks.stopWatch,
      triggerNow: vi.fn(async () => {}),
    });
    prRefreshMocks.installSessionPrRefreshLocals.mockResolvedValue(undefined);

    rootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-refresh-boot-')),
    );
    workspaceDir = path.join(rootDir, 'workspace');
    debugDir = path.join(rootDir, 'debug');
    runtimeDir = path.join(rootDir, 'runtime');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(debugDir, { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });
    originalRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;

    vi.spyOn(coreTelemetryConfig, 'resolveTelemetrySettings').mockResolvedValue(
      {
        enabled: false,
        sensitiveSpanAttributeMaxLength: 1024 * 1024,
      },
    );
  });

  afterEach(async () => {
    if (handle) {
      await handle.close().catch(() => {});
      handle = undefined;
    }
    vi.restoreAllMocks();
    if (originalRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = originalRuntimeDir;
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('installs PR-refresh locals onto the created app and resolves sessionPrRefreshBoot after createServeApp returns', async () => {
    let createdApp: Application | undefined;
    let sawTimerBeforeAppReturned = false;
    const realCreateServeApp = serverModule.createServeApp;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation((...args) => {
      sawTimerBeforeAppReturned =
        prRefreshMocks.startSessionPrRefreshTimer.mock.calls.length > 0;
      const app = realCreateServeApp(...args);
      createdApp = app;
      return app;
    });

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: workspaceDir,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        preheatBridge: false,
        trustedWorkspace: true,
        daemonLogBaseDir: debugDir,
      },
    );

    expect(createdApp).toBeDefined();
    expect(sawTimerBeforeAppReturned).toBe(false);
    const bootPromise = createdApp!.locals['sessionPrRefreshBoot'] as
      | Promise<void>
      | undefined;
    expect(bootPromise).toBeInstanceOf(Promise);
    await bootPromise;

    expect(prRefreshMocks.startSessionPrRefreshTimer).toHaveBeenCalledTimes(1);
    expect(prRefreshMocks.installSessionPrRefreshLocals).toHaveBeenCalledTimes(
      1,
    );
    const [localsArg, optsArg] = prRefreshMocks.installSessionPrRefreshLocals
      .mock.calls[0] as [
      Record<string, unknown>,
      { isCurrentGeneration: () => boolean },
    ];
    expect(localsArg).toBe(createdApp!.locals);
    expect(optsArg.isCurrentGeneration()).toBe(true);
  });

  it('does not start prRefreshBoot or hit app TDZ when createServeApp throws synchronously', async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.spyOn(serverModule, 'createServeApp').mockImplementation(() => {
      throw new Error('createServeApp failed');
    });

    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: workspaceDir,
          serveWebShell: false,
        },
        {
          bridge: makeFakeBridge(),
          preheatBridge: false,
          trustedWorkspace: true,
          daemonLogBaseDir: debugDir,
        },
      ),
    ).rejects.toThrow('createServeApp failed');

    // Flush microtasks/macrotasks so any un-gated prRefreshBoot continuation
    // would have executed and hit `app` in its temporal dead zone.
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(prRefreshMocks.startSessionPrRefreshTimer).not.toHaveBeenCalled();
    expect(prRefreshMocks.installSessionPrRefreshLocals).not.toHaveBeenCalled();
    const stderrOutput = stderrSpy.mock.calls.map(([c]) => String(c)).join('');
    expect(stderrOutput).not.toContain('before initialization');
  });

  it('skips starting the PR-refresh timer when sessionPrRefreshGeneration advances during a failed post-app boot', async () => {
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );
    let resolvePostAppFail!: () => void;
    const postAppFailed = new Promise<void>((resolve) => {
      resolvePostAppFail = resolve;
    });
    const realCreateServeApp = serverModule.createServeApp;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation((...args) => {
      const app = realCreateServeApp(...args);
      // Fail deferred buildRuntime synchronously right after prRefreshBoot starts
      // so `failRuntimeStartup` runs `disposeRuntimeAppResources()` ->
      // `disposeDaemonEventLoopMonitor()` and increments `sessionPrRefreshGeneration`
      // before `import('./server/session-pr-refresh.js')` resolves.
      Object.defineProperty(app.locals, 'subSessionStoppers', {
        configurable: true,
        set() {
          resolvePostAppFail();
          throw new Error('post-app boot failure');
        },
      });
      return app;
    });

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: workspaceDir,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        trustedWorkspace: true,
        daemonLogBaseDir: debugDir,
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
      },
    );

    // Kick off deferred runtime boot and wait deterministically until
    // buildRuntime reaches the post-app throw and failRuntimeStartup runs.
    await fetch(`${handle.url}/health`);
    await postAppFailed;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(prRefreshMocks.startSessionPrRefreshTimer).not.toHaveBeenCalled();
    expect(prRefreshMocks.installSessionPrRefreshLocals).not.toHaveBeenCalled();
  });

  it('does not read app through the metrics sampler before createServeApp initializes it', async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue({ unref: vi.fn() } as unknown as NodeJS.Timeout);
    vi.spyOn(serverModule, 'createServeApp').mockImplementation(() => {
      throw new Error('createServeApp failed');
    });

    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: workspaceDir,
          serveWebShell: false,
        },
        {
          bridge: makeFakeBridge(),
          preheatBridge: false,
          trustedWorkspace: true,
          daemonLogBaseDir: debugDir,
        },
      ),
    ).rejects.toThrow('createServeApp failed');

    const tick = intervals.mock.calls.find(
      ([, delay]) => delay === 5_000,
    )?.[0] as (() => void) | undefined;
    expect(tick).toBeTypeOf('function');
    tick!();

    const stderrOutput = stderrSpy.mock.calls.map(([c]) => String(c)).join('');
    expect(stderrOutput).not.toContain('before initialization');
  });
});
