/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import {
  daemonDiscoveryFilePath,
  readDaemonDiscoveries,
} from './daemon-discovery.js';
// Pre-load server.ts during collection so lazy import inside runQwenServe does
// not spend the test body timeout on first-time Vitest module transformation.
import './server.js';
import { runQwenServe } from './run-qwen-serve.js';

function makeFakeBridge(): AcpSessionBridge {
  return {
    getStats: () => ({
      activeSessions: 0,
      liveChildren: 0,
      activePrompts: 0,
      queuedPrompts: 0,
      pendingPermissions: 0,
      sessions: [],
    }),
    getLoadMetrics: () => ({
      activePrompts: 0,
      queuedPrompts: 0,
      activeSessions: 0,
    }),
    closeAll: vi.fn(async () => {}),
    killAllSync: vi.fn(),
  } as unknown as AcpSessionBridge;
}

describe('managed local front-door discovery lifecycle', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    while (dirs.length > 0) {
      const target = dirs.pop()!;
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it('publishes managedLocal discovery metadata without secrets and removes it on close', async () => {
    const tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-discovery-')),
    );
    dirs.push(tmpRoot);
    const runtimeDir = path.join(tmpRoot, 'runtime');
    const workspaceDir = path.join(tmpRoot, 'workspace');
    const dataDir = path.join(tmpRoot, 'managed-local-data');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);

    const publicToken = 'pub_secret_1234567890abcdef';
    const signingKey = 'sig_secret_fedcba0987654321';
    const harnessToken = 'hrn_secret_1111222233334444';
    const brokerToken = 'brk_secret_5555666677778888';
    const runtimeCredentialKey = 'rtc_secret_9999aaaabbbbcccc';

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: workspaceDir,
        token: publicToken,
        mode: 'http-bridge',
        requireAuth: true,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        installSignalHandlers: false,
        preheatBridge: false,
        managedLocalWeb: {
          javaUrl: 'http://127.0.0.1:5011',
          signingKey,
          tenantId: 'local',
          actorId: 'owner',
          agentId: 'qwen-code',
          productScope: 'local:installation',
          dataDirectory: dataDir,
          localOps: {
            startedAt: new Date().toISOString(),
            redactedSecrets: [
              publicToken,
              signingKey,
              harnessToken,
              brokerToken,
              runtimeCredentialKey,
            ],
          },
        },
      },
    );

    const actualPort = Number(new URL(handle.url).port);
    const discoveryDir = path.join(runtimeDir, 'daemon');
    const discoveryPath = daemonDiscoveryFilePath(actualPort, discoveryDir);

    try {
      expect(fs.existsSync(discoveryPath)).toBe(true);
      const rawJson = fs.readFileSync(discoveryPath, 'utf8');
      for (const secret of [
        publicToken,
        signingKey,
        harnessToken,
        brokerToken,
        runtimeCredentialKey,
      ]) {
        expect(rawJson).not.toContain(secret);
      }

      const { entries, invalid } = readDaemonDiscoveries(discoveryDir);
      expect(invalid).toEqual([]);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.record.managedLocal).toEqual({
        enabled: true,
        dataDirectory: dataDir,
      });
      expect(entries[0]!.record.auth).toBe('bearer');
      expect(entries[0]!.record.requireAuth).toBe(true);
    } finally {
      await handle.close();
    }

    expect(fs.existsSync(discoveryPath)).toBe(false);
    expect(readDaemonDiscoveries(discoveryDir).entries).toEqual([]);

    const plainHandle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: workspaceDir,
        token: publicToken,
        mode: 'http-bridge',
        requireAuth: true,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        installSignalHandlers: false,
        preheatBridge: false,
      },
    );
    try {
      const plainPort = Number(new URL(plainHandle.url).port);
      const plainEntries = readDaemonDiscoveries(discoveryDir).entries;
      const plainRecord = plainEntries.find(
        (item) => item.record.port === plainPort,
      )?.record;
      expect(plainRecord).toBeDefined();
      expect('managedLocal' in plainRecord!).toBe(false);
      expect(plainRecord!.managedLocal).toBeUndefined();
    } finally {
      await plainHandle.close();
    }
  });

  it('publishes managedLocal approvalMode and managedOnly into discovery records without secrets', async () => {
    const tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-managed-discovery-ext-')),
    );
    dirs.push(tmpRoot);
    const runtimeDir = path.join(tmpRoot, 'runtime');
    const workspaceDir = path.join(tmpRoot, 'workspace');
    const dataDir = path.join(tmpRoot, 'managed-local-data');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: workspaceDir,
        token: 'ext_secret_token_9876543210',
        mode: 'http-bridge',
        requireAuth: true,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        installSignalHandlers: false,
        preheatBridge: false,
        managedLocalWeb: {
          javaUrl: 'http://127.0.0.1:5011',
          signingKey: 'ext_signing_key_1234567890',
          tenantId: 'local',
          actorId: 'owner',
          agentId: 'qwen-code',
          productScope: 'local:installation',
          dataDirectory: dataDir,
          approvalMode: 'auto-edit',
          managedOnly: true,
          localOps: {
            startedAt: new Date().toISOString(),
            databaseEngine: 'mysql',
            databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
            databasePasswordProtected: true,
            redactedSecrets: ['mysql_secret_pw_5544'],
          },
        },
      },
    );

    const actualPort = Number(new URL(handle.url).port);
    const discoveryDir = path.join(runtimeDir, 'daemon');
    const discoveryPath = daemonDiscoveryFilePath(actualPort, discoveryDir);
    try {
      const rawJson = fs.readFileSync(discoveryPath, 'utf8');
      expect(rawJson).not.toContain('ext_secret_token_9876543210');
      expect(rawJson).not.toContain('ext_signing_key_1234567890');
      expect(rawJson).not.toContain('mysql_secret_pw_5544');
      const { entries, invalid } = readDaemonDiscoveries(discoveryDir);
      expect(invalid).toEqual([]);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.record.managedLocal).toEqual({
        enabled: true,
        dataDirectory: dataDir,
        approvalMode: 'auto-edit',
        managedOnly: true,
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
        databasePasswordProtected: true,
      });
    } finally {
      await handle.close();
    }
    expect(fs.existsSync(discoveryPath)).toBe(false);
  });
});
