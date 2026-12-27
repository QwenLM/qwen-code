/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { Application } from 'express';

const captured = vi.hoisted(() => ({
  rejectedCalls: [] as Array<Array<Application | undefined>>,
  disposeCalls: [] as Array<Array<Application | undefined>>,
}));

vi.mock('./rate-limit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./rate-limit.js')>();
  return {
    ...actual,
    getRateLimitRejectedTotal: vi.fn((apps: Array<Application | undefined>) => {
      captured.rejectedCalls.push([...apps]);
      return actual.getRateLimitRejectedTotal(apps);
    }),
    disposeRateLimiters: vi.fn(
      (
        apps: Array<Application | undefined>,
        onError?: (err: unknown) => void,
      ) => {
        captured.disposeCalls.push([...apps]);
        actual.disposeRateLimiters(apps, onError);
      },
    ),
  };
});

import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import * as serverModule from './server.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import { getRateLimiter } from './rate-limit.js';
import './core-runtime.js';
import './remote-oauth/bootstrap.js';
import '@qwen-code/settings/config/settings.js';

function writeOAuthConfig(dir: string): string {
  const oauthConfigPath = path.join(dir, 'oauth.json');
  fs.writeFileSync(
    oauthConfigPath,
    JSON.stringify({
      enabled: true,
      publicOrigin: 'http://127.0.0.1:4170',
      persistSessions: false,
      providers: [
        {
          id: 'github',
          type: 'github',
          clientId: 'cid',
          clientSecret: 'secret',
          webBaseUrl: 'http://127.0.0.1:9',
          apiBaseUrl: 'http://127.0.0.1:9',
          allowedSubjects: ['42'],
        },
      ],
    }),
  );
  return oauthConfigPath;
}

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

describe('runQwenServe bootstrap rate limiter wiring', () => {
  let tmpDir: string;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-bootstrap-limiter-')),
    );
    captured.rejectedCalls.length = 0;
    captured.disposeCalls.length = 0;
    vi.stubEnv('QWEN_HOME', path.join(tmpDir, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(tmpDir, 'runtime'));
  });

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('samples and disposes the bootstrap pre-auth limiter alongside the runtime app', async () => {
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const oauthConfigPath = writeOAuthConfig(tmpDir);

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

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
        rateLimit: true,
        oauthConfig: oauthConfigPath,
      },
      {
        bridge: makeFakeBridge(),
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
      },
    );

    expect(samplerCallbacks.length).toBeGreaterThanOrEqual(1);
    for (const tick of samplerCallbacks) {
      tick();
    }

    const sampled = captured.rejectedCalls.at(-1);
    expect(sampled).toBeDefined();
    const sampledApps = sampled!.filter(
      (app): app is Application => app !== undefined,
    );
    expect(sampledApps).toHaveLength(2);
    expect(sampledApps[0]).not.toBe(sampledApps[1]);
    const bootstrapApp = sampledApps[1]!;
    const bootstrapLimiter = getRateLimiter(bootstrapApp);
    expect(bootstrapLimiter).toBeDefined();
    const bootstrapDispose = vi.spyOn(bootstrapLimiter!, 'dispose');

    await handle.close();
    handle = undefined;

    const disposedApps = captured.disposeCalls
      .flat()
      .filter((app): app is Application => app !== undefined);
    expect(new Set(disposedApps).size).toBeGreaterThanOrEqual(2);
    expect(disposedApps).toContain(bootstrapApp);
    expect(bootstrapDispose).toHaveBeenCalledTimes(1);
  }, 45_000);

  it('keeps the bootstrap pre-auth limiter enforcing after a failed runtime startup', async () => {
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const oauthConfigPath = writeOAuthConfig(tmpDir);
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );
    const realCreateServeApp = serverModule.createServeApp;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation((...args) => {
      const app = realCreateServeApp(...args);
      const acpHandle = app.locals['acpHandle'] as {
        attachServer?: (server: unknown) => void;
      };
      Object.defineProperty(acpHandle, 'attachServer', {
        configurable: true,
        value: () => {
          throw new Error('runtime boom');
        },
      });
      return app;
    });

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
        rateLimit: true,
        rateLimitRead: 1,
        rateLimitWindowMs: 60_000,
        oauthConfig: oauthConfigPath,
      },
      {
        preheatBridge: false,
        trustedWorkspace: true,
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
        resolveOnListen: true,
      },
    );
    await handle.runtimeReady.catch(() => undefined);

    const configRes = await fetch(`${handle.url}/auth/oauth/config`);
    expect(configRes.status).toBe(200);
    const first = await fetch(`${handle.url}/auth/oauth/login/github`, {
      redirect: 'manual',
    });
    expect(first.status).toBe(302);
    const second = await fetch(`${handle.url}/auth/oauth/login/github`, {
      redirect: 'manual',
    });
    expect(second.status).toBe(429);

    await handle.close();
    handle = undefined;
  }, 60_000);
});
