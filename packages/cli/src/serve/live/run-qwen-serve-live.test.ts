/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, afterAll, describe, expect, it, vi } from 'vitest';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import { isSlowTestHost } from '@qwen-code/serve/support/test-utils/slow-test-host.js';
import { runQwenServe } from '../run-qwen-serve.js';
import { TEST_TLS_CERT, TEST_TLS_KEY } from '../test-tls-cert.js';
// The daemon loads its runtime modules lazily, so their transform no longer
// happens during collection. Preload them here to keep it out of the per-test
// budget.
import '../server.js';
import '../core-runtime.js';
import {
  assertLiveDiscoveryPublisher,
  getLiveDiscoveryPath,
} from './discovery.js';
import { LIVE_HOST_PROTOCOL_VERSION } from './types.js';

const trackedWriteLiveDiscoveryFile = vi.hoisted(() => vi.fn());

vi.mock('./discovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./discovery.js')>();
  trackedWriteLiveDiscoveryFile.mockImplementation(
    actual.writeLiveDiscoveryFile,
  );
  return {
    ...actual,
    writeLiveDiscoveryFile: trackedWriteLiveDiscoveryFile,
  };
});

const temporaryDirectories: string[] = [];

// Live serve startup exceeds the ordinary budget on saturated shared
// hosts; the gate env -i child does not carry RUNNER_NAME, so key on
// saturation too. Mirrors server-default-bridge-wiring.test.ts.
const liveTimeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: liveTimeoutMs, hookTimeout: liveTimeoutMs });

// The settings/discovery bootstrap also touches the real HOME; some
// runners — including the review-address verification gate's clean child —
// inherit a HOME the test process cannot write to. Ordinary CI already
// overrides HOME, so point it at a scratch directory for this file.
const savedHome = process.env['HOME'];
const liveTestHome = mkdtempSync(
  path.join(os.tmpdir(), 'qwen-serve-live-home-'),
);
process.env['HOME'] = liveTestHome;

afterAll(() => {
  if (savedHome === undefined) {
    delete process.env['HOME'];
  } else {
    process.env['HOME'] = savedHome;
  }
  rmSync(liveTestHome, { recursive: true, force: true });
});

afterEach(async () => {
  trackedWriteLiveDiscoveryFile.mockClear();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe('qwen serve Live Host discovery', () => {
  it('publishes the authenticated listener and removes only its own record', async () => {
    const runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-'),
    );
    temporaryDirectories.push(runtime);
    const workspace = path.join(runtime, 'workspace');
    const qwenHome = path.join(runtime, 'settings-home');
    await fs.mkdir(workspace);
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    const token = 'integration-test-token';
    const discoveryPath = getLiveDiscoveryPath(runtime);
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          maxSessions: 1,
          token,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtime, 'debug'),
          liveDiscoveryStableBaseDir: runtime,
          runtimePlatform: 'darwin',
        },
      );

      const record = JSON.parse(
        await fs.readFile(discoveryPath, 'utf8'),
      ) as Record<string, unknown>;
      expect(record).toMatchObject({
        url: handle.url,
        token,
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        pid: process.pid,
      });
      expect(record['instanceNonce']).toMatch(/^[A-Za-z0-9_-]{16,256}$/);
      // Windows has no POSIX permission bits; the discovery read side
      // already skips the mode check there.
      if (process.platform !== 'win32') {
        expect((await fs.stat(discoveryPath)).mode & 0o777).toBe(0o600);
      }

      const statusResponse = await fetch(`${handle.url}/live/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(statusResponse.status).toBe(200);
      expect(await statusResponse.json()).toMatchObject({
        v: 1,
        available: false,
        state: 'unavailable',
      });
      expect(
        trackedWriteLiveDiscoveryFile.mock.calls.map(([baseDir]) =>
          path.resolve(String(baseDir)),
        ),
      ).toEqual([path.resolve(runtime)]);

      const disabled = await fetch(`${handle.url}/live/setup`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toMatchObject({ enabled: false });
      await expect(fs.stat(discoveryPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const capabilities = await fetch(`${handle.url}/capabilities`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(
        ((await capabilities.json()) as { features: string[] }).features,
      ).not.toContain('realtime_voice');
    } finally {
      await handle?.close();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      resetHomeEnvBootstrapForTesting();
    }

    await expect(fs.stat(discoveryPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('publishes a stable Host locator alongside a custom runtime record', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-stable-'),
    );
    temporaryDirectories.push(root);
    const runtime = path.join(root, 'custom-runtime');
    const stable = path.join(root, 'stable-qwen-home');
    const qwenHome = path.join(root, 'settings-home');
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    const previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_RUNTIME_DIR'] = runtime;
    resetHomeEnvBootstrapForTesting();
    const runtimeDiscoveryPath = getLiveDiscoveryPath(runtime);
    await fs.mkdir(path.dirname(runtimeDiscoveryPath), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(
      runtimeDiscoveryPath,
      `${JSON.stringify({
        url: 'http://127.0.0.1:1',
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        pid: 999_999,
        instanceNonce: 'stale_runtime_owner_nonce_0001',
      })}\n`,
      { mode: 0o600 },
    );
    const stableDiscoveryPath = getLiveDiscoveryPath(stable);
    await fs.mkdir(path.dirname(stableDiscoveryPath), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(
      stableDiscoveryPath,
      await fs.readFile(runtimeDiscoveryPath),
      { mode: 0o600 },
    );

    const kill = process.kill.bind(process);
    const killSpy = vi
      .spyOn(process, 'kill')
      .mockImplementation((pid, signal) => {
        if (pid === 999_999 && signal === 0) {
          throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
        }
        return kill(pid, signal);
      });
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;
    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          liveDiscoveryStableBaseDir: stable,
          runtimePlatform: 'darwin',
        },
      );

      const runtimeRecord = JSON.parse(
        await fs.readFile(getLiveDiscoveryPath(runtime), 'utf8'),
      ) as Record<string, unknown>;
      const stableRecord = JSON.parse(
        await fs.readFile(getLiveDiscoveryPath(stable), 'utf8'),
      ) as Record<string, unknown>;
      expect(runtimeRecord).toMatchObject({
        url: handle.url,
        pid: process.pid,
      });
      expect(stableRecord).toEqual(runtimeRecord);
      const writtenBaseDirs = trackedWriteLiveDiscoveryFile.mock.calls.map(
        ([baseDir]) => path.resolve(String(baseDir)),
      );
      expect(writtenBaseDirs).toEqual([
        path.resolve(runtime),
        path.resolve(stable),
      ]);
      expect(
        writtenBaseDirs.every(
          (baseDir) =>
            baseDir === path.resolve(root) ||
            baseDir.startsWith(`${path.resolve(root)}${path.sep}`),
        ),
      ).toBe(true);
    } finally {
      await handle?.close();
      killSpy.mockRestore();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      if (previousRuntimeDir === undefined)
        delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
      resetHomeEnvBootstrapForTesting();
    }

    await expect(fs.stat(getLiveDiscoveryPath(runtime))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(getLiveDiscoveryPath(stable))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('hands stable discovery ownership to a waiting enabled daemon', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-handoff-'),
    );
    temporaryDirectories.push(root);
    const stable = path.join(root, 'stable-qwen-home');
    const qwenHome = path.join(root, 'settings-home');
    const workspaceOne = path.join(root, 'workspace-one');
    const workspaceTwo = path.join(root, 'workspace-two');
    const runtimeOne = path.join(root, 'runtime-one');
    const runtimeTwo = path.join(root, 'runtime-two');
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.mkdir(workspaceOne, { recursive: true });
    await fs.mkdir(workspaceTwo, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    let first: Awaited<ReturnType<typeof runQwenServe>> | undefined;
    let second: Awaited<ReturnType<typeof runQwenServe>> | undefined;
    try {
      first = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: workspaceOne,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtimeOne, 'debug'),
          liveDiscoveryStableBaseDir: stable,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
        },
      );
      second = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: workspaceTwo,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtimeTwo, 'debug'),
          liveDiscoveryStableBaseDir: stable,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
        },
      );
      const stablePath = getLiveDiscoveryPath(stable);
      expect(JSON.parse(await fs.readFile(stablePath, 'utf8'))).toMatchObject({
        url: first.url,
      });

      await first.close();
      first = undefined;

      await vi.waitFor(
        async () => {
          expect(
            JSON.parse(await fs.readFile(stablePath, 'utf8')),
          ).toMatchObject({ url: second!.url });
        },
        { timeout: 5_000, interval: 20 },
      );
      expect(
        trackedWriteLiveDiscoveryFile.mock.calls.every(([baseDir]) => {
          const resolved = path.resolve(String(baseDir));
          return (
            resolved === path.resolve(root) ||
            resolved.startsWith(`${path.resolve(root)}${path.sep}`)
          );
        }),
      ).toBe(true);
    } finally {
      await second?.close();
      await first?.close();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      resetHomeEnvBootstrapForTesting();
    }

    await expect(fs.stat(getLiveDiscoveryPath(stable))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('logs a permanent discovery error once and stops scheduling retries', async () => {
    const runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-permanent-'),
    );
    temporaryDirectories.push(runtime);
    const workspace = path.join(runtime, 'workspace');
    const qwenHome = path.join(runtime, 'settings-home');
    await fs.mkdir(workspace);
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    const discoveryPath = getLiveDiscoveryPath(runtime);
    const actualDiscovery =
      await vi.importActual<typeof import('./discovery.js')>('./discovery.js');
    trackedWriteLiveDiscoveryFile.mockRejectedValue(
      new actualDiscovery.LiveDiscoveryPermanentError(
        'Live discovery URL must be a loopback HTTP URL.',
      ),
    );
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;
    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtime, 'debug'),
          liveDiscoveryStableBaseDir: runtime,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
        },
      );
      await vi.waitFor(
        () => {
          expect(trackedWriteLiveDiscoveryFile).toHaveBeenCalledTimes(1);
        },
        { timeout: 5_000, interval: 10 },
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(trackedWriteLiveDiscoveryFile).toHaveBeenCalledTimes(1);
      await expect(fs.stat(discoveryPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      trackedWriteLiveDiscoveryFile.mockImplementation(
        actualDiscovery.writeLiveDiscoveryFile,
      );
      await handle?.close();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      resetHomeEnvBootstrapForTesting();
    }
  });

  it('publishes a loopback Live discovery URL for a 0.0.0.0 wildcard bind', async () => {
    const runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-wildcard-'),
    );
    temporaryDirectories.push(runtime);
    const workspace = path.join(runtime, 'workspace');
    const qwenHome = path.join(runtime, 'settings-home');
    await fs.mkdir(workspace);
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    const token = 'wildcard-live-token';
    const discoveryPath = getLiveDiscoveryPath(runtime);
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '0.0.0.0',
          mode: 'http-bridge',
          workspace,
          maxSessions: 1,
          token,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtime, 'debug'),
          liveDiscoveryStableBaseDir: runtime,
          runtimePlatform: 'darwin',
        },
      );

      const expectedLoopbackUrl = handle.url.replace('0.0.0.0', '127.0.0.1');
      const record = JSON.parse(
        await fs.readFile(discoveryPath, 'utf8'),
      ) as Record<string, unknown>;
      expect(record).toMatchObject({
        url: expectedLoopbackUrl,
        token,
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        pid: process.pid,
      });
      await expect(
        assertLiveDiscoveryPublisher(runtime, {
          pid: process.pid,
          instanceNonce: String(record['instanceNonce']),
        }),
      ).resolves.toBeUndefined();

      const statusResponse = await fetch(`${expectedLoopbackUrl}/live/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(statusResponse.status).toBe(200);
    } finally {
      await handle?.close();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      resetHomeEnvBootstrapForTesting();
    }

    await expect(fs.stat(discoveryPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('keeps the https scheme in the discovery URL for a TLS wildcard bind', async () => {
    const runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-tls-wildcard-'),
    );
    temporaryDirectories.push(runtime);
    const workspace = path.join(runtime, 'workspace');
    const qwenHome = path.join(runtime, 'settings-home');
    await fs.mkdir(workspace);
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const certPath = path.join(runtime, 'cert.pem');
    const keyPath = path.join(runtime, 'key.pem');
    await fs.writeFile(certPath, TEST_TLS_CERT);
    await fs.writeFile(keyPath, TEST_TLS_KEY);
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    const token = 'tls-wildcard-live-token';
    const discoveryPath = getLiveDiscoveryPath(runtime);
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '0.0.0.0',
          mode: 'http-bridge',
          workspace,
          maxSessions: 1,
          token,
          tlsCert: certPath,
          tlsKey: keyPath,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtime, 'debug'),
          liveDiscoveryStableBaseDir: runtime,
          runtimePlatform: 'darwin',
        },
      );

      const port = new URL(handle.url).port;
      expect(handle.url).toBe(`https://0.0.0.0:${port}`);
      const record = JSON.parse(
        await fs.readFile(discoveryPath, 'utf8'),
      ) as Record<string, unknown>;
      expect(record).toMatchObject({
        url: `https://127.0.0.1:${port}`,
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        pid: process.pid,
      });
      await expect(
        assertLiveDiscoveryPublisher(runtime, {
          pid: process.pid,
          instanceNonce: String(record['instanceNonce']),
        }),
      ).resolves.toBeUndefined();
    } finally {
      await handle?.close();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      resetHomeEnvBootstrapForTesting();
    }

    await expect(fs.stat(discoveryPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
