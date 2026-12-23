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
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { buildDaemonStatusResponse } from './daemon-status.js';
import { makeOptions } from './daemon-status.test-helpers.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import { runQwenServe } from './run-qwen-serve.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';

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
  channelLive: false,
  permissionPolicy: 'first-responder',
  sessions: [],
};

function makeFakeBridge(opts: {
  live: boolean;
  rssBytes?: number;
  cpuPercent?: number;
  liveChannelCount?: number;
}): HttpAcpBridge & { refreshChildResource: ReturnType<typeof vi.fn> } {
  const refreshChildResource = vi.fn().mockResolvedValue(undefined);
  return {
    sessionCount: opts.live ? 1 : 0,
    activePromptCount: 0,
    pendingPromptTotal: 0,
    lastActivityAt: null,
    ...(opts.liveChannelCount !== undefined
      ? { liveChannelCount: opts.liveChannelCount }
      : {}),
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    getDaemonStatusSnapshot: vi.fn().mockReturnValue({
      ...BASE_BRIDGE_SNAPSHOT,
      channelLive: opts.live,
      sessionCount: opts.live ? 1 : 0,
    }),
    isChannelLive: vi.fn().mockReturnValue(opts.live),
    getChildResourceSnapshot: vi.fn().mockReturnValue(
      opts.rssBytes !== undefined && opts.cpuPercent !== undefined
        ? {
            rssBytes: opts.rssBytes,
            cpuPercent: opts.cpuPercent,
            ageMs: 250,
            children: opts.liveChannelCount ?? (opts.live ? 1 : 0),
          }
        : undefined,
    ),
    refreshChildResource,
  } as unknown as HttpAcpBridge & {
    refreshChildResource: ReturnType<typeof vi.fn>;
  };
}

describe('runQwenServe multi-workspace child metrics aggregation', () => {
  let tmpRoot: string | undefined;
  let previousQwenHome: string | undefined;
  let previousRuntimeBaseDir: string | undefined;

  beforeEach(() => {
    previousQwenHome = process.env['QWEN_HOME'];
    previousRuntimeBaseDir = process.env['QWEN_RUNTIME_BASE_DIR'];
    tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-metrics-all-children-')),
    );
    process.env['QWEN_HOME'] = path.join(tmpRoot, 'home');
    delete process.env['QWEN_RUNTIME_BASE_DIR'];
    fs.mkdirSync(process.env['QWEN_HOME'], { recursive: true });
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      tmpRoot = undefined;
    }
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    if (previousRuntimeBaseDir === undefined) {
      delete process.env['QWEN_RUNTIME_BASE_DIR'];
    } else {
      process.env['QWEN_RUNTIME_BASE_DIR'] = previousRuntimeBaseDir;
    }
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  it('reports non-primary workspace child RSS and CPU in runtime.metrics.series matching runtime.memory.children', async () => {
    const primaryWs = path.join(tmpRoot!, 'work-primary');
    const secondaryWs = path.join(tmpRoot!, 'qwen-code-secondary');
    fs.mkdirSync(primaryWs, { recursive: true });
    fs.mkdirSync(secondaryWs, { recursive: true });

    const primaryBridge = makeFakeBridge({ live: false });
    const secondaryRss = 3_264_175_144;
    const secondaryCpu = 35;
    const secondaryBridge = makeFakeBridge({
      live: true,
      rssBytes: secondaryRss,
      cpuPercent: secondaryCpu,
    });

    vi.spyOn(acpBridge, 'createAcpSessionBridge')
      .mockReturnValueOnce(
        primaryBridge as unknown as ReturnType<
          typeof acpBridge.createAcpSessionBridge
        >,
      )
      .mockReturnValueOnce(
        secondaryBridge as unknown as ReturnType<
          typeof acpBridge.createAcpSessionBridge
        >,
      );

    // Capture the 5s metrics sampler callback so we can trigger a real tick
    // deterministically without sleeping 5 seconds.
    const samplerCallbacks: Array<() => void> = [];
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === 5_000 && typeof fn === 'function') {
        samplerCallbacks.push(() => fn(...args));
      }
      return realSetInterval(fn, ms, ...args);
    }) as typeof globalThis.setInterval);

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: [primaryWs, secondaryWs],
        token: 'metrics-token',
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: path.join(tmpRoot!, 'debug'),
      },
    );

    try {
      expect(samplerCallbacks.length).toBeGreaterThanOrEqual(1);
      for (const tick of samplerCallbacks) {
        tick();
      }

      const res = await fetch(`${handle.url}/daemon/status`, {
        headers: { Authorization: 'Bearer metrics-token' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        runtime: {
          memory?: {
            activeAcpChildren: number;
            children: { rssBytes: number; sampled: number };
          };
          metrics?: {
            series: Array<{ childCpuPercent: number; childRssBytes: number }>;
          };
        };
      };

      const series = body.runtime.metrics?.series ?? [];
      expect(series.length).toBeGreaterThanOrEqual(1);
      const latest = series[series.length - 1];
      expect(latest?.childRssBytes).toBe(secondaryRss);
      expect(latest?.childCpuPercent).toBe(secondaryCpu);
      expect(body.runtime.memory?.children.rssBytes).toBe(secondaryRss);
      expect(body.runtime.memory?.activeAcpChildren).toBe(1);
    } finally {
      await handle.close();
    }
  }, 45_000);

  it('sums both primary and secondary live children in runtime.metrics.series', async () => {
    const primaryWs = path.join(tmpRoot!, 'ws-primary');
    const secondaryWs = path.join(tmpRoot!, 'ws-secondary');
    fs.mkdirSync(primaryWs, { recursive: true });
    fs.mkdirSync(secondaryWs, { recursive: true });

    const primaryBridge = makeFakeBridge({
      live: true,
      rssBytes: 400_000_000,
      cpuPercent: 12,
    });
    const secondaryBridge = makeFakeBridge({
      live: true,
      rssBytes: 900_000_000,
      cpuPercent: 28,
    });

    vi.spyOn(acpBridge, 'createAcpSessionBridge')
      .mockReturnValueOnce(
        primaryBridge as unknown as ReturnType<
          typeof acpBridge.createAcpSessionBridge
        >,
      )
      .mockReturnValueOnce(
        secondaryBridge as unknown as ReturnType<
          typeof acpBridge.createAcpSessionBridge
        >,
      );

    const samplerCallbacks: Array<() => void> = [];
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === 5_000 && typeof fn === 'function') {
        samplerCallbacks.push(() => fn(...args));
      }
      return realSetInterval(fn, ms, ...args);
    }) as typeof globalThis.setInterval);

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: [primaryWs, secondaryWs],
        token: 'metrics-token-2',
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: path.join(tmpRoot!, 'debug'),
      },
    );

    try {
      for (const tick of samplerCallbacks) {
        tick();
      }
      const res = await fetch(`${handle.url}/daemon/status`, {
        headers: { Authorization: 'Bearer metrics-token-2' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        runtime: {
          memory?: { children: { rssBytes: number; sampled: number } };
          metrics?: {
            series: Array<{ childCpuPercent: number; childRssBytes: number }>;
          };
        };
      };

      const series = body.runtime.metrics?.series ?? [];
      const latest = series[series.length - 1];
      expect(latest?.childRssBytes).toBe(1_300_000_000);
      expect(latest?.childCpuPercent).toBe(40);
      expect(body.runtime.memory?.children.rssBytes).toBe(1_300_000_000);
      expect(body.runtime.memory?.children.sampled).toBe(2);
    } finally {
      await handle.close();
    }
  }, 45_000);

  it('deduplicates shared bridges in runtime.memory.children so a shared child is never double-counted', async () => {
    const sharedBridge = makeFakeBridge({
      live: true,
      rssBytes: 512_000_000,
      cpuPercent: 15,
    }) as unknown as AcpSessionBridge;
    const distinctBridge = makeFakeBridge({
      live: true,
      rssBytes: 256_000_000,
      cpuPercent: 5,
    }) as unknown as AcpSessionBridge;

    const runtimes = [
      { workspaceId: 'w1', workspaceCwd: '/work/a', bridge: sharedBridge },
      { workspaceId: 'w2', workspaceCwd: '/work/b', bridge: sharedBridge },
      { workspaceId: 'w3', workspaceCwd: '/work/c', bridge: distinctBridge },
    ];
    const base = makeOptions();
    const response = await buildDaemonStatusResponse('summary', {
      ...base,
      bridge: sharedBridge,
      opts: {
        ...base.opts,
        daemonMemoryBudget: resolveDaemonMemoryBudget({
          availableMemoryMb: 32_768,
        }),
      },
      workspaceRegistry: {
        primary: runtimes[0],
        list: () => runtimes,
        listManaged: () => runtimes,
        listEntries: () => runtimes.map(() => ({})),
      } as unknown as WorkspaceRegistry,
    });
    expect(response.runtime.memory?.activeAcpChildren).toBe(2);
    expect(response.runtime.memory?.children.sampled).toBe(2);
    expect(response.runtime.memory?.children.rssBytes).toBe(768_000_000);
  });
});
