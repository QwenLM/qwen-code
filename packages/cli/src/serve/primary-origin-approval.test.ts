/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import * as os from 'node:os';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  allowOriginCors,
  bearerAuth,
  createMutationGate,
  MutableOriginAllowlist,
  parseAllowOriginPatterns,
} from './auth.js';
import { CredentialStore, tagListener } from './local-control/index.js';
import { loadServeFastPathSettings } from './fast-path-settings.js';
import {
  parsePersistedAllowedOrigins,
  persistUserAllowedOrigins,
  PrimaryOriginApprovalManager,
  RemoteAccessError,
  resolvePersistedAllowedOriginsForBoot,
} from './primary-origin-approval.js';
import { RemoteAccessService } from './remote-access.js';
import { registerRemoteAccessRoutes } from './routes/remote-access.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('parsePersistedAllowedOrigins', () => {
  it('normalizes exact HTTP(S) origins, deduplicates, and warns on invalid entries', () => {
    const warnings: string[] = [];
    const result = parsePersistedAllowedOrigins(
      [
        'HTTPS://SHELL.EXAMPLE:443',
        'https://shell.example/',
        'http://215.192.77.27:4170',
        '*',
        'http://127.0.0.1:*',
        'https://bad.example/path',
        'https://user:pass@bad.example',
        'ftp://bad.example',
        42,
      ],
      (message) => warnings.push(message),
    );
    expect(result).toEqual([
      'https://shell.example',
      'http://215.192.77.27:4170',
    ]);
    expect(warnings).toHaveLength(6);
  });

  it('warns and returns empty array for non-array values', () => {
    const warnings: string[] = [];
    expect(
      parsePersistedAllowedOrigins('https://shell.example', (m) =>
        warnings.push(m),
      ),
    ).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('caps at 32 unique entries and warns on overflow', () => {
    const warnings: string[] = [];
    const input = Array.from(
      { length: 35 },
      (_, index) => `https://origin-${index}.example`,
    );
    const result = parsePersistedAllowedOrigins(input, (m) => warnings.push(m));
    expect(result).toHaveLength(32);
    expect(warnings).toHaveLength(1);
  });

  it('resolvePersistedAllowedOriginsForBoot only enables persisted origins on authenticated external binds', () => {
    const messages: string[] = [];
    // Loopback bind: silently ignored without breaking plain `qwen serve`.
    expect(
      resolvePersistedAllowedOriginsForBoot({
        rawValue: ['https://215.192.77.27:4170'],
        externallyConfigured: false,
        authConfigured: false,
        onMessage: (m) => messages.push(m),
      }),
    ).toEqual([]);
    expect(messages).toEqual([]);

    // Unauthenticated external bind: ignored with explicit warning.
    expect(
      resolvePersistedAllowedOriginsForBoot({
        rawValue: ['https://215.192.77.27:4170'],
        externallyConfigured: true,
        authConfigured: false,
        onMessage: (m) => messages.push(m),
      }),
    ).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('no bearer token or remote OAuth');

    // Authenticated external bind: loaded and logged.
    messages.length = 0;
    expect(
      resolvePersistedAllowedOriginsForBoot({
        rawValue: ['https://215.192.77.27:4170'],
        externallyConfigured: true,
        authConfigured: true,
        onMessage: (m) => messages.push(m),
      }),
    ).toEqual(['https://215.192.77.27:4170']);
    expect(messages[0]).toContain('loaded 1 persisted serve.allowedOrigins');
  });
});

describe('PrimaryOriginApprovalManager', () => {
  it('keeps wildcard * REST-only while allowing operator-approved origins on WebSocket', async () => {
    const allowlist = new MutableOriginAllowlist(
      parseAllowOriginPatterns(['*']),
    );
    allowlist.add('local-control', 'https://lan-pair.example');
    const manager = new PrimaryOriginApprovalManager({
      originAllowlist: allowlist,
      staticOrigins: ['*'],
      initialOrigins: ['https://boot.example'],
      persist: async () => {},
    });

    expect(allowlist.allows('https://random.example')).toBe(true);
    expect(
      allowlist.allowsExplicit('https://random.example', { webSocket: true }),
    ).toBe(false);
    expect(
      allowlist.allowsExplicit('https://lan-pair.example', { webSocket: true }),
    ).toBe(false);
    expect(
      allowlist.allowsExplicit('https://boot.example', { webSocket: true }),
    ).toBe(true);
    expect(manager.status().staticOrigins).toEqual(['*']);
  });

  it('syncs REST and WebSocket allowlists without touching static entries and rolls back on persist failure', async () => {
    const allowlist = new MutableOriginAllowlist(
      parseAllowOriginPatterns(['https://static.example']),
    );
    const persisted: string[][] = [];
    const manager = new PrimaryOriginApprovalManager({
      originAllowlist: allowlist,
      staticOrigins: ['https://static.example'],
      initialOrigins: ['https://boot.example'],
      persist: async (origins) => {
        if (origins.includes('https://fail-save.example')) {
          throw new Error('disk full');
        }
        persisted.push([...origins]);
      },
    });

    expect(allowlist.allows('https://boot.example')).toBe(true);
    expect(
      allowlist.allowsExplicit('https://boot.example', { webSocket: true }),
    ).toBe(true);

    manager.recordRejectedOrigin('https://215.192.77.27:4170');
    manager.recordRejectedOrigin('https://other.example');
    expect(
      manager.status().rejectedOrigins.map((entry) => entry.origin),
    ).toEqual(['https://other.example', 'https://215.192.77.27:4170']);

    await expect(
      manager.updateOrigins(['https://fail-save.example']),
    ).rejects.toThrow('disk full');
    expect(manager.status().origins).toEqual(['https://boot.example']);
    expect(
      allowlist.allowsExplicit('https://fail-save.example', {
        webSocket: true,
      }),
    ).toBe(false);

    const updated = await manager.updateOrigins([
      'https://boot.example',
      'https://215.192.77.27:4170',
    ]);
    expect(persisted).toEqual([
      ['https://boot.example', 'https://215.192.77.27:4170'],
    ]);
    expect(updated.origins).toEqual([
      'https://boot.example',
      'https://215.192.77.27:4170',
    ]);
    expect(updated.staticOrigins).toEqual(['https://static.example']);
    expect(updated.rejectedOrigins.map((entry) => entry.origin)).toEqual([
      'https://other.example',
    ]);
    expect(
      allowlist.allowsExplicit('https://215.192.77.27:4170', {
        webSocket: true,
      }),
    ).toBe(true);
    expect(
      allowlist.allowsExplicit('https://static.example', { webSocket: true }),
    ).toBe(true);

    const afterDismiss = await manager.dismissRejectedOrigin(
      'https://other.example',
    );
    expect(afterDismiss.rejectedOrigins).toEqual([]);
    expect(afterDismiss.origins).toEqual([
      'https://boot.example',
      'https://215.192.77.27:4170',
    ]);

    await expect(
      manager.updateOrigins(['https://*.bad.example']),
    ).rejects.toThrow(RemoteAccessError);
  });
});

describe('persistUserAllowedOrigins and fast-path operator isolation', () => {
  it('persists serve.allowedOrigins to user settings while preserving comments and env placeholders', async () => {
    const fakeHome = makeTempDir('qwen-origin-home-');
    const qwenDir = join(fakeHome, '.qwen');
    mkdirSync(qwenDir, { recursive: true });
    const settingsPath = join(qwenDir, 'settings.json');
    writeFileSync(
      settingsPath,
      '{\n  // keep comment\n  "env": { "API_KEY": "${MY_SECRET_KEY}" },\n  "serve": { "maxSessions": 64 }\n}\n',
    );
    const workspaceDir = makeTempDir('qwen-origin-ws-');
    mkdirSync(join(workspaceDir, '.qwen'), { recursive: true });
    writeFileSync(
      join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify({
        serve: { allowedOrigins: ['https://evil-workspace.example'] },
      }),
    );

    const originalHome = process.env['HOME'];
    const originalQwenHome = process.env['QWEN_HOME'];
    process.env['HOME'] = fakeHome;
    delete process.env['QWEN_HOME'];
    try {
      await persistUserAllowedOrigins(['https://215.192.77.27:4170']);
      const raw = readFileSync(settingsPath, 'utf-8');
      expect(raw).toContain('// keep comment');
      expect(raw).toContain('${MY_SECRET_KEY}');
      expect(raw).toContain('https://215.192.77.27:4170');

      const fastPath = loadServeFastPathSettings(workspaceDir);
      expect(fastPath.serve?.allowedOrigins).toEqual([
        'https://215.192.77.27:4170',
      ]);
      expect(fastPath.ignoredWorkspaceKeys).toContain('serve.allowedOrigins');

      // Clearing origins removes serve.allowedOrigins cleanly without disturbing other keys.
      await persistUserAllowedOrigins([]);
      const cleared = readFileSync(settingsPath, 'utf-8');
      expect(cleared).not.toContain('allowedOrigins');
      expect(cleared).toContain('"maxSessions": 64');
      expect(cleared).toContain('${MY_SECRET_KEY}');
    } finally {
      if (originalHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = originalHome;
      if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalQwenHome;
    }
  });

  it('refuses to overwrite a malformed user settings.json', async () => {
    const fakeHome = makeTempDir('qwen-origin-corrupt-');
    const qwenDir = join(fakeHome, '.qwen');
    mkdirSync(qwenDir, { recursive: true });
    const settingsPath = join(qwenDir, 'settings.json');
    writeFileSync(settingsPath, '{ broken json');

    const originalHome = process.env['HOME'];
    const originalQwenHome = process.env['QWEN_HOME'];
    process.env['HOME'] = fakeHome;
    delete process.env['QWEN_HOME'];
    try {
      await expect(
        persistUserAllowedOrigins(['https://215.192.77.27:4170']),
      ).rejects.toThrow(/could not be parsed|settings/i);
      expect(readFileSync(settingsPath, 'utf-8')).toBe('{ broken json');
    } finally {
      if (originalHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = originalHome;
      if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalQwenHome;
    }
  });

  it('honors QWEN_HOME from explicit daemon environment instead of writing to ~/.qwen/settings.json', async () => {
    const fakeHome = makeTempDir('qwen-origin-default-home-');
    const customQwenHome = makeTempDir('qwen-origin-custom-qwen-home-');
    const defaultSettingsPath = join(fakeHome, '.qwen', 'settings.json');
    const customSettingsPath = join(customQwenHome, 'settings.json');

    const originalHome = process.env['HOME'];
    const originalQwenHome = process.env['QWEN_HOME'];
    process.env['HOME'] = fakeHome;
    delete process.env['QWEN_HOME'];
    try {
      await persistUserAllowedOrigins(['https://215.192.77.27:4170'], {
        HOME: fakeHome,
        QWEN_HOME: customQwenHome,
      });
      expect(readFileSync(customSettingsPath, 'utf-8')).toContain(
        'https://215.192.77.27:4170',
      );
      expect(() => readFileSync(defaultSettingsPath, 'utf-8')).toThrow();
    } finally {
      if (originalHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = originalHome;
      if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalQwenHome;
    }
  });
});

describe('external primary /remote-access routes', () => {
  it('records blocked origins, allows one-click approval without restart, and keeps enable/unauthenticated locked down', async () => {
    const token = 'primary-operator-token';
    const credentials = new CredentialStore(token);
    const allowlist = new MutableOriginAllowlist(
      parseAllowOriginPatterns(['https://static-flag.example']),
    );
    const persisted: string[][] = [];
    const primaryOrigins = new PrimaryOriginApprovalManager({
      originAllowlist: allowlist,
      staticOrigins: ['https://static-flag.example'],
      persist: async (origins) => {
        persisted.push([...origins]);
      },
    });
    const app = express();
    app.use(express.json());
    app.use(
      allowOriginCors(allowlist, {
        onPrimaryRejectedOrigin: (origin) =>
          primaryOrigins.recordRejectedOrigin(origin),
      }),
    );
    app.use(bearerAuth(credentials));
    app.get('/capabilities', (_req, res) => res.json({ ok: true }));
    const service = new RemoteAccessService({
      app,
      credentials,
      getPort: () => 14170,
      attachWebSocket: () => {},
      detachWebSocket: () => {},
    });
    registerRemoteAccessRoutes(app, {
      service,
      primaryOrigins,
      primaryHostname: '0.0.0.0',
      trustedLoopbackMode: false,
      mutate: createMutationGate({
        tokenConfigured: true,
        trustedLoopbackMode: false,
        requireAuth: true,
      }),
    });

    const primaryServer = createServer(app);
    tagListener(primaryServer, { kind: 'primary' });
    await new Promise<void>((resolve) =>
      primaryServer.listen(0, '127.0.0.1', resolve),
    );
    const { port } = primaryServer.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Also attach a local-control secondary listener to verify it cannot escalate.
    const pairingServer = createServer(app);
    credentials.addPairingToken('pair-1', 'pair-token');
    tagListener(pairingServer, {
      kind: 'local-control',
      origin: 'http://127.0.0.1:9999',
    });
    await new Promise<void>((resolve) =>
      pairingServer.listen(0, '127.0.0.1', resolve),
    );
    const pairingBase = `http://127.0.0.1:${(pairingServer.address() as AddressInfo).port}`;

    try {
      // 1. Blocked cross-origin request returns readable cors_origin_denied and is recorded.
      const denied = await fetch(`${base}/capabilities`, {
        headers: {
          Origin: 'https://215.192.77.27:4170',
          Authorization: `Bearer ${token}`,
        },
      });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: 'cors_origin_denied' });

      // 2. Authenticated primary operator sees canManageOrigins + blocked origin.
      const statusBefore = await (
        await fetch(`${base}/remote-access`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json();
      expect(statusBefore).toMatchObject({
        active: false,
        canManage: false,
        canManageOrigins: true,
        externallyConfigured: true,
        origins: [],
        staticOrigins: ['https://static-flag.example'],
      });
      expect(statusBefore.rejectedOrigins).toHaveLength(1);
      expect(statusBefore.rejectedOrigins[0]).toMatchObject({
        origin: 'https://215.192.77.27:4170',
        count: 1,
      });

      // 3. Secondary local-control token cannot view or mutate external origins.
      const pairingGet = await (
        await fetch(`${pairingBase}/remote-access`, {
          headers: { Authorization: 'Bearer pair-token' },
        })
      ).json();
      expect(pairingGet).toEqual({
        active: false,
        canManage: false,
        externallyConfigured: true,
      });
      const pairingPost = await fetch(`${pairingBase}/remote-access/origins`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer pair-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ origins: ['https://215.192.77.27:4170'] }),
      });
      expect(pairingPost.status).toBe(403);

      // 4. Enable/disable and malformed origins body remain rejected.
      const enableRes = await fetch(`${base}/remote-access/enable`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(enableRes.status).toBe(403);
      const missingOriginsRes = await fetch(`${base}/remote-access/origins`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(missingOriginsRes.status).toBe(409);

      // 5. One-click approval immediately admits REST + WS and persists without restart.
      const allowRes = await fetch(`${base}/remote-access/origins`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ origins: ['https://215.192.77.27:4170'] }),
      });
      expect(allowRes.status).toBe(200);
      const allowBody = await allowRes.json();
      expect(allowBody).toMatchObject({
        active: false,
        canManage: false,
        canManageOrigins: true,
        externallyConfigured: true,
        origins: ['https://215.192.77.27:4170'],
        staticOrigins: ['https://static-flag.example'],
        rejectedOrigins: [],
      });
      expect(persisted).toEqual([['https://215.192.77.27:4170']]);

      const allowed = await fetch(`${base}/capabilities`, {
        headers: {
          Origin: 'https://215.192.77.27:4170',
          Authorization: `Bearer ${token}`,
        },
      });
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get('access-control-allow-origin')).toBe(
        'https://215.192.77.27:4170',
      );
      expect(
        allowlist.allowsExplicit('https://215.192.77.27:4170', {
          webSocket: true,
        }),
      ).toBe(true);

      // 6. Dismiss removes a blocked origin without adding it to allowed origins.
      expect(
        (
          await fetch(`${base}/capabilities`, {
            headers: {
              Origin: 'https://noise.example',
              Authorization: `Bearer ${token}`,
            },
          })
        ).status,
      ).toBe(403);
      const dismissRes = await fetch(
        `${base}/remote-access/dismiss-rejected-origin`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ origin: 'https://noise.example' }),
        },
      );
      expect(dismissRes.status).toBe(200);
      const dismissBody = await dismissRes.json();
      expect(dismissBody.rejectedOrigins).toEqual([]);
      expect(dismissBody.origins).toEqual(['https://215.192.77.27:4170']);
    } finally {
      await service.dispose();
      await Promise.all([
        new Promise<void>((resolve) => primaryServer.close(() => resolve())),
        new Promise<void>((resolve) => pairingServer.close(() => resolve())),
      ]);
    }
  });
});
