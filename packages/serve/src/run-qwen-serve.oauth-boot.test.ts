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
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import './server.js';
import './core-runtime.js';
import './remote-oauth/bootstrap.js';
import '@qwen-code/acp-bridge/bridge';
import '@qwen-code/settings/config/settings.js';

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

function writePureOAuthConfig(dir: string): string {
  const oauthConfigPath = path.join(dir, 'oauth.json');
  fs.writeFileSync(
    oauthConfigPath,
    JSON.stringify({
      enabled: true,
      publicOrigin: 'https://qwen.example.com',
      allowBearer: false,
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

describe('runQwenServe pure OAuth bootstrap', () => {
  let tmpDir: string;
  let workspace: string;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-oauth-boot-')),
    );
    workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    vi.stubEnv('QWEN_HOME', path.join(tmpDir, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(tmpDir, 'runtime'));
    vi.stubEnv('QWEN_SERVER_TOKEN', undefined);
    vi.stubEnv('QWEN_SERVE_OAUTH_CONFIG', undefined);
  });

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('boots a tokenless loopback daemon with allowBearer=false and a non-loopback exact --allow-origin', async () => {
    const oauthConfigPath = writePureOAuthConfig(tmpDir);

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
        requireAuth: true,
        allowOrigins: ['https://qwen.example.com'],
        oauthConfig: oauthConfigPath,
      },
      {
        bridge: makeFakeBridge(),
        preheatBridge: false,
        trustedWorkspace: true,
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
        resolveOnListen: true,
      },
    );
    await handle.runtimeReady.catch(() => undefined);

    expect(handle.resolvedToken).toBeUndefined();
    const configRes = await fetch(`${handle.url}/auth/oauth/config`);
    expect(configRes.status).toBe(200);
    expect(await configRes.json()).toEqual({
      enabled: true,
      allowBearer: false,
      providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
    });
    const protectedRes = await fetch(`${handle.url}/capabilities`);
    expect(protectedRes.status).toBe(401);
  }, 60_000);

  it('still rejects --allow-origin * without a bearer token when OAuth is enabled', async () => {
    const oauthConfigPath = writePureOAuthConfig(tmpDir);

    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          serveWebShell: false,
          requireAuth: true,
          allowOrigins: ['*'],
          oauthConfig: oauthConfigPath,
        },
        {
          bridge: makeFakeBridge(),
          daemonLogBaseDir: path.join(tmpDir, 'debug'),
        },
      ),
    ).rejects.toThrow(/--allow-origin '\*'[\s\S]*QWEN_SERVER_TOKEN/);
  }, 60_000);

  it('still rejects a loopback port wildcard --allow-origin without a bearer token when OAuth is enabled', async () => {
    const oauthConfigPath = writePureOAuthConfig(tmpDir);

    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          serveWebShell: false,
          requireAuth: true,
          allowOrigins: ['http://127.0.0.1:*'],
          oauthConfig: oauthConfigPath,
        },
        {
          bridge: makeFakeBridge(),
          daemonLogBaseDir: path.join(tmpDir, 'debug'),
        },
      ),
    ).rejects.toThrow(/loopback port wildcard[\s\S]*QWEN_SERVER_TOKEN/);
  }, 60_000);

  it('still rejects a non-loopback exact --allow-origin without a token when OAuth is not enabled', async () => {
    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          serveWebShell: false,
          allowOrigins: ['https://app.example.com'],
        },
        {
          bridge: makeFakeBridge(),
          daemonLogBaseDir: path.join(tmpDir, 'debug'),
        },
      ),
    ).rejects.toThrow(
      /--allow-origin "https:\/\/app\.example\.com"[\s\S]*no bearer token[\s\S]*configure remote OAuth/,
    );
  }, 60_000);

  it('boots with a valid dingtalk provider and fails closed on empty dingtalk allowedSubjects', async () => {
    const validPath = path.join(tmpDir, 'oauth-dingtalk-valid.json');
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        enabled: true,
        publicOrigin: 'https://qwen.example.com',
        allowBearer: false,
        persistSessions: false,
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-cid',
            clientSecret: 'ding-secret',
            allowedSubjects: ['union-alice-1'],
          },
        ],
      }),
    );

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
        requireAuth: true,
        allowOrigins: ['https://qwen.example.com'],
        oauthConfig: validPath,
      },
      {
        bridge: makeFakeBridge(),
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
        resolveOnListen: true,
      },
    );
    await handle.runtimeReady.catch(() => undefined);

    const configRes = await fetch(`${handle.url}/auth/oauth/config`);
    expect(configRes.status).toBe(200);
    expect(await configRes.json()).toEqual({
      enabled: true,
      allowBearer: false,
      providers: [{ id: 'dingtalk', type: 'dingtalk', label: 'DingTalk' }],
    });
    await handle.close();
    handle = undefined;

    const invalidPath = path.join(tmpDir, 'oauth-dingtalk-invalid.json');
    fs.writeFileSync(
      invalidPath,
      JSON.stringify({
        enabled: true,
        publicOrigin: 'https://qwen.example.com',
        allowBearer: false,
        persistSessions: false,
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-cid',
            clientSecret: 'ding-secret',
            allowedCorpIds: ['ding-corp-1'],
          },
        ],
      }),
    );

    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          serveWebShell: false,
          requireAuth: true,
          allowOrigins: ['https://qwen.example.com'],
          oauthConfig: invalidPath,
        },
        {
          bridge: makeFakeBridge(),
          daemonLogBaseDir: path.join(tmpDir, 'debug'),
        },
      ),
    ).rejects.toThrow(/allowedSubjects/);
  }, 60_000);

  it('boots with a valid wechat provider and fails closed on empty wechat allowedSubjects', async () => {
    const validPath = path.join(tmpDir, 'oauth-wechat-valid.json');
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        enabled: true,
        publicOrigin: 'https://qwen.example.com',
        allowBearer: false,
        persistSessions: false,
        providers: [
          {
            id: 'wechat',
            type: 'wechat',
            clientId: 'wx-cid',
            clientSecret: 'wx-secret',
            allowedSubjects: ['wx-union-alice-1'],
          },
        ],
      }),
    );

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        serveWebShell: false,
        requireAuth: true,
        allowOrigins: ['https://qwen.example.com'],
        oauthConfig: validPath,
      },
      {
        bridge: makeFakeBridge(),
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
        resolveOnListen: true,
      },
    );
    await handle.runtimeReady.catch(() => undefined);

    const configRes = await fetch(`${handle.url}/auth/oauth/config`);
    expect(configRes.status).toBe(200);
    expect(await configRes.json()).toEqual({
      enabled: true,
      allowBearer: false,
      providers: [{ id: 'wechat', type: 'wechat', label: 'WeChat' }],
    });
    await handle.close();
    handle = undefined;

    const invalidPath = path.join(tmpDir, 'oauth-wechat-invalid.json');
    fs.writeFileSync(
      invalidPath,
      JSON.stringify({
        enabled: true,
        publicOrigin: 'https://qwen.example.com',
        allowBearer: false,
        persistSessions: false,
        providers: [
          {
            id: 'wechat',
            type: 'wechat',
            clientId: 'wx-cid',
            clientSecret: 'wx-secret',
            allowedSubjects: [],
          },
        ],
      }),
    );

    await expect(
      runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          serveWebShell: false,
          requireAuth: true,
          allowOrigins: ['https://qwen.example.com'],
          oauthConfig: invalidPath,
        },
        {
          bridge: makeFakeBridge(),
          daemonLogBaseDir: path.join(tmpDir, 'debug'),
        },
      ),
    ).rejects.toThrow(/allowedSubjects/);
  }, 60_000);
});
