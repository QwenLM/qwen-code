/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import { isSlowTestHost } from '@qwen-code/serve/support/test-utils/slow-test-host.js';
import { runQwenServe } from './run-qwen-serve.js';
import './server.js';
import './core-runtime.js';
import {
  getLiveDiscoveryPath,
  LiveDiscoveryOwnerActiveError,
} from './live/discovery.js';

const trackedWriteLiveDiscoveryFile = vi.hoisted(() => vi.fn());

vi.mock('./live/discovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./live/discovery.js')>();
  trackedWriteLiveDiscoveryFile.mockImplementation(
    actual.writeLiveDiscoveryFile,
  );
  return {
    ...actual,
    writeLiveDiscoveryFile: trackedWriteLiveDiscoveryFile,
  };
});

const temporaryDirectories: string[] = [];
const envRestorers: Array<() => void> = [];

const serveTimeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: serveTimeoutMs, hookTimeout: serveTimeoutMs });

const savedHome = process.env['HOME'];
const testHome = mkdtempSync(path.join(os.tmpdir(), 'qwen-live-retry-home-'));
process.env['HOME'] = testHome;

function captureStderr(): string[] {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  return chunks;
}

function publicationWarnings(chunks: string[]): string[] {
  return chunks
    .join('')
    .split('\n')
    .filter((line) => line.includes('failed to publish Live Host discovery'));
}

function useQwenHome(qwenHome: string): void {
  const previous = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = qwenHome;
  resetHomeEnvBootstrapForTesting();
  envRestorers.push(() => {
    if (previous === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previous;
    resetHomeEnvBootstrapForTesting();
  });
}

async function createServeFixture(): Promise<{
  root: string;
  qwenHome: string;
  workspace: string;
  runtime: string;
}> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-serve-live-retry-'),
  );
  temporaryDirectories.push(root);
  const qwenHome = path.join(root, 'settings-home');
  const workspace = path.join(root, 'workspace');
  const runtime = path.join(root, 'runtime');
  await fs.mkdir(qwenHome, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(runtime, { recursive: true });
  await fs.writeFile(
    path.join(qwenHome, 'settings.json'),
    JSON.stringify({
      experimental: {
        liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
      },
    }),
  );
  return { root, qwenHome, workspace, runtime };
}

async function waitForPublishedRecord(
  runtime: string,
  expectedUrl: string,
): Promise<void> {
  await vi.waitFor(
    async () => {
      const record = JSON.parse(
        await fs.readFile(getLiveDiscoveryPath(runtime), 'utf8'),
      ) as { url?: string };
      expect(record.url).toBe(expectedUrl);
    },
    { timeout: 5_000, interval: 20 },
  );
}

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('./live/discovery.js')>(
    './live/discovery.js',
  );
  trackedWriteLiveDiscoveryFile.mockReset();
  trackedWriteLiveDiscoveryFile.mockImplementation(
    actual.writeLiveDiscoveryFile,
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const restore of envRestorers.splice(0)) restore();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

afterAll(() => {
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe('qwen serve Live Host discovery retry boundaries', () => {
  it('warns once and stops retrying when a non-loopback listener URL is not publishable', async () => {
    const fixture = await createServeFixture();
    useQwenHome(fixture.qwenHome);
    const stderr = captureStderr();
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '198.51.100.10',
          mode: 'http-bridge',
          workspace: fixture.workspace,
          maxSessions: 1,
          token: 'integration-test-token',
          requireAuth: true,
          allowOrigins: ['https://app.example'],
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(fixture.runtime, 'debug'),
          liveDiscoveryStableBaseDir: fixture.runtime,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
          installSignalHandlers: false,
          // Bind the test socket on loopback while keeping the advertised
          // listener hostname non-loopback and non-wildcard so publication
          // hits the real non-loopback permanent validation path on any host.
          httpServerFactory: (app) => {
            const server = createServer(app);
            const originalListen = server.listen.bind(server);
            server.listen = ((port?: number) =>
              originalListen(port ?? 0, '127.0.0.1')) as typeof server.listen;
            return server;
          },
        },
      );

      expect(handle.url).toMatch(/^http:\/\/198\.51\.100\.10:/);
      await vi.waitFor(() => {
        expect(publicationWarnings(stderr)).toHaveLength(1);
      });
      expect(publicationWarnings(stderr)[0]).toContain(
        'Live discovery URL must be a loopback HTTP URL.',
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(trackedWriteLiveDiscoveryFile).toHaveBeenCalledOnce();
      expect(publicationWarnings(stderr)).toHaveLength(1);
      await expect(
        fs.stat(getLiveDiscoveryPath(fixture.runtime)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await handle?.close();
    }

    expect(publicationWarnings(stderr)).toHaveLength(1);
  });

  it('keeps retrying transient filesystem errors until publication converges', async () => {
    const fixture = await createServeFixture();
    useQwenHome(fixture.qwenHome);
    for (const code of ['EACCES', 'EBUSY', 'ENOENT']) {
      const error = Object.assign(new Error(`transient ${code}`), { code });
      trackedWriteLiveDiscoveryFile.mockImplementationOnce(async () => {
        throw error;
      });
    }
    const stderr = captureStderr();
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: fixture.workspace,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(fixture.runtime, 'debug'),
          liveDiscoveryStableBaseDir: fixture.runtime,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
          installSignalHandlers: false,
        },
      );

      await waitForPublishedRecord(fixture.runtime, handle.url);
      expect(trackedWriteLiveDiscoveryFile).toHaveBeenCalledTimes(4);
      expect(publicationWarnings(stderr)).toHaveLength(3);
    } finally {
      await handle?.close();
    }
  });

  it('retries an active owner without repeating its warning and converges on a later attempt', async () => {
    const fixture = await createServeFixture();
    useQwenHome(fixture.qwenHome);
    trackedWriteLiveDiscoveryFile.mockImplementationOnce(async () => {
      throw new LiveDiscoveryOwnerActiveError(424242);
    });
    const stderr = captureStderr();
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: fixture.workspace,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(fixture.runtime, 'debug'),
          liveDiscoveryStableBaseDir: fixture.runtime,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
          installSignalHandlers: false,
        },
      );

      await waitForPublishedRecord(fixture.runtime, handle.url);
      expect(trackedWriteLiveDiscoveryFile).toHaveBeenCalledTimes(2);
      expect(publicationWarnings(stderr)).toHaveLength(1);
      expect(publicationWarnings(stderr)[0]).toContain(
        'owned by active daemon pid 424242',
      );
    } finally {
      await handle?.close();
    }
  });

  it('publishes and unpublishes a normal loopback HTTP record without warnings', async () => {
    const fixture = await createServeFixture();
    useQwenHome(fixture.qwenHome);
    const stderr = captureStderr();
    const token = 'integration-test-token';
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: fixture.workspace,
          maxSessions: 1,
          token,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(fixture.runtime, 'debug'),
          liveDiscoveryStableBaseDir: fixture.runtime,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
          installSignalHandlers: false,
        },
      );

      expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
      await waitForPublishedRecord(fixture.runtime, handle.url);
      expect(trackedWriteLiveDiscoveryFile).toHaveBeenCalledOnce();
      expect(publicationWarnings(stderr)).toHaveLength(0);

      const disabled = await fetch(`${handle.url}/live/setup`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disabled.status).toBe(200);
      await expect(
        fs.stat(getLiveDiscoveryPath(fixture.runtime)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await handle?.close();
    }
  });
});
