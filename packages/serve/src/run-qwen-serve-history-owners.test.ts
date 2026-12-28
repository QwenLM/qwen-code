/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { withHistoryMaintenance } from '@qwen-code/qwen-code-core/services/history-ownership.js';
import * as coreTelemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import {
  getProjectHash,
  sanitizeCwd,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import * as trustPolicy from './support/config/daemon-trust-policy.js';
import { TrustLevel } from '@qwen-code/settings/config/trustedFolders.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import { createRuntimeHistoryOwners } from './runtime-history-owners.js';
import * as serverModule from './server.js';

function makeFakeBridge(overrides: Partial<HttpAcpBridge> = {}): HttpAcpBridge {
  return {
    sessionCount: 0,
    listSessions: vi.fn(() => []),
    listWorkspaceSessions: vi.fn(() => []),
    isChannelLive: vi.fn(() => false),
    isWorkspaceControlLive: vi.fn(() => false),
    preheat: vi.fn(async () => {}),
    queryWorkspaceStatus: vi.fn(async () => ({})),
    invokeWorkspaceCommand: vi.fn(async () => ({})),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 0,
      failed: 0,
    })),
    publishWorkspaceEvent: vi.fn(),
    shutdown: vi.fn(async () => {}),
    killAllSync: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    ...overrides,
  } as unknown as HttpAcpBridge;
}

function ownerMarkersFor(runtimeDir: string, cwd: string): string[] {
  if (!fs.existsSync(runtimeDir)) return [];
  const key =
    '.history-' + getProjectHash(sanitizeCwd(path.resolve(cwd))) + '.';
  return fs
    .readdirSync(runtimeDir)
    .filter((name) => name.startsWith(key + 'owner-'));
}

describe('runQwenServe historyOwners lifecycle', () => {
  let rootDir: string;
  let runtimeDir: string;
  let primaryDir: string;
  let secondaryDir: string;
  let debugDir: string;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    rootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-history-owners-')),
    );
    runtimeDir = path.join(rootDir, 'runtime');
    primaryDir = path.join(rootDir, 'primary');
    secondaryDir = path.join(rootDir, 'secondary');
    debugDir = path.join(rootDir, 'debug');
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.mkdirSync(secondaryDir, { recursive: true });
    fs.mkdirSync(debugDir, { recursive: true });

    vi.stubEnv('HOME', rootDir);
    vi.stubEnv('QWEN_HOME', path.join(rootDir, 'qwen-home'));
    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
    vi.spyOn(coreTelemetryConfig, 'resolveTelemetrySettings').mockResolvedValue(
      {
        enabled: false,
        sensitiveSpanAttributeMaxLength: 1024 * 1024,
      },
    );
  });

  afterEach(async () => {
    await handle?.close().catch(() => {});
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it.each(['worker', 'bridge', 'neither'])(
    'keeps owners through overlapping startup cleanup when %s fails to stop',
    async (failure) => {
      let finish!: () => void;
      const bridge = makeFakeBridge({
        shutdown: vi.fn(async () => {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          if (failure === 'bridge') throw new Error('bridge stuck');
        }),
      });
      let workerStopped = true;
      const owners = createRuntimeHistoryOwners({
        injectedBridge: undefined,
        shutdownBridges: new WeakSet(),
        canRelease: () => workerStopped,
        getRuntimeBridgesForCleanup: () => [bridge],
        clearBridgeRef: vi.fn(),
        daemonLog: { error: vi.fn() },
      });
      const retain = await owners.loadRetainHistory();
      const release = retain(runtimeDir, primaryDir);
      const first = owners.afterFailedStartup();
      workerStopped = failure !== 'worker';
      await owners.afterFailedStartup(bridge);
      release();
      expect(bridge.shutdown).toHaveBeenCalledOnce();
      expect(ownerMarkersFor(runtimeDir, primaryDir)).toHaveLength(1);
      finish();
      await first;
      expect(ownerMarkersFor(runtimeDir, primaryDir)).toHaveLength(
        failure === 'neither' ? 0 : 1,
      );
    },
  );

  it('keeps the claim until a timed-out runtime finishes building and drains', async () => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const telemetry = vi
      .mocked(coreTelemetryConfig.resolveTelemetrySettings)
      .mockImplementationOnce(async () => {
        await gate;
        return { enabled: false, sensitiveSpanAttributeMaxLength: 1024 * 1024 };
      });
    const bridge = makeFakeBridge();
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockReturnValue(
      bridge as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: primaryDir,
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        runtimeStartupTimeoutMs: 1500,
        trustedWorkspace: true,
        daemonLogBaseDir: debugDir,
      },
    );
    try {
      await expect(handle.runtimeReady).rejects.toThrow('startup timed out');
      await new Promise((resolve) => setImmediate(resolve));
      expect(telemetry).toHaveBeenCalled();
      expect(ownerMarkersFor(runtimeDir, primaryDir)).toHaveLength(1);
    } finally {
      resume();
    }
    await vi.waitFor(() => {
      expect(bridge.shutdown).toHaveBeenCalledOnce();
      expect(ownerMarkersFor(runtimeDir, primaryDir)).toEqual([]);
    });
  });

  it('releases historyOwners when startup fails in failRuntimeStartup', async () => {
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() => {
      throw new Error('runtime boom');
    });

    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: primaryDir,
          serveWebShell: false,
        },
        {
          preheatBridge: false,
          trustedWorkspace: true,
          daemonLogBaseDir: debugDir,
        },
      ),
    ).rejects.toThrow('runtime boom');

    expect(ownerMarkersFor(runtimeDir, primaryDir)).toEqual([]);
    await expect(
      withHistoryMaintenance(runtimeDir, primaryDir, async () => 'free'),
    ).resolves.toBe('free');
  });

  it('releases historyOwners when synchronous deps.bridge startup fails or listen fails before bind', async () => {
    vi.spyOn(
      coreTelemetryConfig,
      'resolveTelemetrySettings',
    ).mockRejectedValueOnce(new Error('telemetry boom'));

    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: primaryDir,
          serveWebShell: false,
        },
        {
          bridge: makeFakeBridge(),
          preheatBridge: false,
          trustedWorkspace: true,
          daemonLogBaseDir: debugDir,
        },
      ),
    ).rejects.toThrow('telemetry boom');

    expect(ownerMarkersFor(runtimeDir, primaryDir)).toEqual([]);

    // Pre-listen server error after buildRuntime() succeeded in deps.bridge mode.
    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: primaryDir,
          serveWebShell: false,
        },
        {
          bridge: makeFakeBridge(),
          preheatBridge: false,
          trustedWorkspace: true,
          daemonLogBaseDir: debugDir,
          httpServerFactory: () => {
            const server = http.createServer();
            server.listen = (() => {
              throw new Error('listen boom');
            }) as typeof server.listen;
            return server;
          },
        },
      ),
    ).rejects.toThrow('listen boom');

    expect(ownerMarkersFor(runtimeDir, primaryDir)).toEqual([]);
  });

  it('tracks dynamic secondary owners across trust reconfiguration and releases on removal while Serve stays up', async () => {
    let secondaryTrusted = true;
    vi.spyOn(trustPolicy, 'readDaemonTrustPolicySnapshot').mockImplementation(
      async () => ({
        revision: secondaryTrusted ? 'rev-trusted' : 'rev-untrusted',
        folderTrustEnabled: true,
        ideTrust: undefined,
        trustedFolders: {
          [primaryDir]: TrustLevel.TRUST_FOLDER,
          ...(secondaryTrusted
            ? { [secondaryDir]: TrustLevel.TRUST_FOLDER }
            : {}),
        },
      }),
    );

    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () =>
        makeFakeBridge() as unknown as ReturnType<
          typeof acpBridge.createAcpSessionBridge
        >,
    );

    let serveApp: ReturnType<typeof serverModule.createServeApp> | undefined;
    const originalCreateServeApp = serverModule.createServeApp;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation((...args) => {
      const app = originalCreateServeApp(...args);
      serveApp = app;
      return app;
    });

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: primaryDir,
        serveWebShell: false,
        token: 'test-token',
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: debugDir,
      },
    );

    expect(ownerMarkersFor(runtimeDir, primaryDir)).toHaveLength(1);
    expect(ownerMarkersFor(runtimeDir, secondaryDir)).toEqual([]);

    const authHeaders = {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    };

    const addRes = await fetch(`${handle.url}/workspaces`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ cwd: secondaryDir, persist: false }),
    });
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as { id: string };
    expect(ownerMarkersFor(runtimeDir, secondaryDir)).toHaveLength(1);
    await expect(
      withHistoryMaintenance(runtimeDir, secondaryDir, async () => 'blocked'),
    ).rejects.toThrow('Workspace history is busy');

    // Trigger trust_reconfigured: new generation acquires before old disposes.
    secondaryTrusted = false;
    await (serveApp!.locals['requestTrustReconcile'] as () => Promise<void>)();
    expect(ownerMarkersFor(runtimeDir, secondaryDir)).toHaveLength(1);
    await expect(
      withHistoryMaintenance(runtimeDir, secondaryDir, async () => 'blocked'),
    ).rejects.toThrow('Workspace history is busy');

    // Removing the secondary workspace releases its owner immediately while Serve stays running.
    const removeRes = await fetch(
      `${handle.url}/workspaces/${encodeURIComponent(added.id)}`,
      { method: 'DELETE', headers: authHeaders },
    );
    expect(removeRes.status).toBe(200);
    expect(ownerMarkersFor(runtimeDir, secondaryDir)).toEqual([]);
    await expect(
      withHistoryMaintenance(runtimeDir, secondaryDir, async () => 'free'),
    ).resolves.toBe('free');
    expect(ownerMarkersFor(runtimeDir, primaryDir)).toHaveLength(1);

    await handle.close();
    handle = undefined;
    expect(ownerMarkersFor(runtimeDir, primaryDir)).toEqual([]);
  });

  it('retains historyOwners conservatively when bridge shutdown fails, but releases on non-bridge close errors', async () => {
    const failingBridge = makeFakeBridge({
      shutdown: vi.fn(async () => {
        throw new Error('bridge stuck');
      }),
      killAllSync: vi.fn(() => {
        throw new Error('kill failed');
      }),
    });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockReturnValueOnce(
      failingBridge as unknown as ReturnType<
        typeof acpBridge.createAcpSessionBridge
      >,
    );

    const stuckHandle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: primaryDir,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        trustedWorkspace: true,
        daemonLogBaseDir: debugDir,
      },
    );

    expect(ownerMarkersFor(runtimeDir, primaryDir)).toHaveLength(1);
    await expect(stuckHandle.close()).rejects.toThrow(
      'Workspace bridge shutdown could not be confirmed.',
    );
    // Bridge shutdown was unconfirmed: owner stays held conservatively.
    expect(ownerMarkersFor(runtimeDir, primaryDir)).toHaveLength(1);

    // Clean up the leaked marker from the intentional stuck-bridge test.
    for (const marker of ownerMarkersFor(runtimeDir, primaryDir)) {
      fs.rmdirSync(path.join(runtimeDir, marker));
    }

    // Non-bridge error during server.close must still release once bridges drained.
    const healthyBridge = makeFakeBridge();
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockReturnValueOnce(
      healthyBridge as unknown as ReturnType<
        typeof acpBridge.createAcpSessionBridge
      >,
    );
    const nonBridgeHandle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: primaryDir,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        trustedWorkspace: true,
        daemonLogBaseDir: debugDir,
        httpServerFactory: (app) => {
          const server = http.createServer(app);
          const originalClose = server.close.bind(server);
          server.close = ((cb?: (err?: Error) => void) =>
            originalClose(() =>
              cb?.(new Error('listener close err')),
            )) as typeof server.close;
          return server;
        },
      },
    );

    expect(ownerMarkersFor(runtimeDir, primaryDir)).toHaveLength(1);
    await expect(nonBridgeHandle.close()).rejects.toThrow('listener close err');
    expect(ownerMarkersFor(runtimeDir, primaryDir)).toEqual([]);
  });
});
