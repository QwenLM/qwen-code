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
  createPrimaryOriginBootState,
  MAX_REJECTED_ORIGINS,
  parsePersistedAllowedOrigins,
  persistUserAllowedOrigins,
  PrimaryOriginApprovalManager,
  REJECTED_ORIGIN_TTL_MS,
  RejectedOriginTracker,
  RemoteAccessError,
  resolvePersistedAllowedOriginsForBoot,
} from './primary-origin-approval.js';
import { RemoteAccessService } from './remote-access.js';
import { registerRemoteAccessRoutes } from './routes/remote-access.js';
import { createServeApp } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import { fakeBridge } from './__tests__/server-test-fixture.js';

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
    ).toEqual({ userOrigins: [], policyOrigins: [] });
    expect(messages).toEqual([]);

    // Unauthenticated external bind: ignored with explicit warning.
    expect(
      resolvePersistedAllowedOriginsForBoot({
        rawValue: ['https://215.192.77.27:4170'],
        externallyConfigured: true,
        authConfigured: false,
        onMessage: (m) => messages.push(m),
      }),
    ).toEqual({ userOrigins: [], policyOrigins: [] });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('no bearer token or remote OAuth');

    // Authenticated external bind: loaded and logged, keeping user vs policy scopes separated.
    messages.length = 0;
    expect(
      resolvePersistedAllowedOriginsForBoot({
        scopes: {
          systemDefaults: ['https://default-policy.example'],
          user: ['https://215.192.77.27:4170'],
          system: ['https://admin-policy.example'],
        },
        externallyConfigured: true,
        authConfigured: true,
        onMessage: (m) => messages.push(m),
      }),
    ).toEqual({
      userOrigins: ['https://215.192.77.27:4170'],
      policyOrigins: [
        'https://default-policy.example',
        'https://admin-policy.example',
      ],
    });
    expect(messages[0]).toContain('loaded 3 persisted serve.allowedOrigins');
  });
});

describe('RejectedOriginTracker', () => {
  it('enforces LRU cap, count bump recency survival, 30-minute TTL, and invalid origin filtering', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-20T00:00:00Z'));
      const tracker = new RejectedOriginTracker();

      // Invalid/untrusted Origin values must never enter the tracker.
      for (const invalid of [
        '',
        'null',
        'ftp://bad.example',
        'https://bad.example/path',
        'https://UPPER.example',
        `https://${'a'.repeat(510)}.example`,
      ]) {
        tracker.record(invalid);
      }
      expect(tracker.snapshot()).toEqual([]);

      // Recording 9 distinct origins evicts the oldest (origin-0).
      for (let i = 0; i < MAX_REJECTED_ORIGINS + 1; i += 1) {
        vi.advanceTimersByTime(1000);
        tracker.record(`https://origin-${i}.example`);
      }
      let snap = tracker.snapshot();
      expect(snap).toHaveLength(MAX_REJECTED_ORIGINS);
      expect(snap.map((e) => e.origin)).not.toContain(
        'https://origin-0.example',
      );
      expect(snap[0]!.origin).toBe('https://origin-8.example');

      // Re-recording the oldest surviving origin (origin-1) bumps count and moves it to newest,
      // so adding a new origin evicts origin-2 instead of origin-1.
      vi.advanceTimersByTime(1000);
      tracker.record('https://origin-1.example');
      vi.advanceTimersByTime(1000);
      tracker.record('https://origin-9.example');
      snap = tracker.snapshot();
      expect(snap).toHaveLength(MAX_REJECTED_ORIGINS);
      expect(snap.map((e) => e.origin)).toContain('https://origin-1.example');
      expect(snap.map((e) => e.origin)).not.toContain(
        'https://origin-2.example',
      );
      expect(
        snap.find((e) => e.origin === 'https://origin-1.example')?.count,
      ).toBe(2);

      // Advancing past 30-minute TTL expires all entries.
      vi.advanceTimersByTime(REJECTED_ORIGIN_TTL_MS);
      expect(tracker.snapshot()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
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

  it('keeps system and systemDefaults policy origins read-only without copying them into user settings', async () => {
    const fakeHome = makeTempDir('qwen-origin-policy-home-');
    const qwenDir = join(fakeHome, '.qwen');
    mkdirSync(qwenDir, { recursive: true });
    const userSettingsPath = join(qwenDir, 'settings.json');
    writeFileSync(
      userSettingsPath,
      JSON.stringify({ serve: { maxSessions: 64 } }, null, 2),
    );
    const policyDir = makeTempDir('qwen-origin-policy-sys-');
    const systemSettingsPath = join(policyDir, 'system-settings.json');
    const systemDefaultsPath = join(policyDir, 'system-defaults.json');
    writeFileSync(
      systemSettingsPath,
      JSON.stringify({
        serve: { allowedOrigins: ['https://admin-policy.example'] },
      }),
    );
    writeFileSync(
      systemDefaultsPath,
      JSON.stringify({
        serve: { allowedOrigins: ['https://default-policy.example'] },
      }),
    );
    const workspaceDir = makeTempDir('qwen-origin-policy-ws-');

    const prevHome = process.env['HOME'];
    const prevQwenHome = process.env['QWEN_HOME'];
    const prevSys = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
    const prevDef = process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
    process.env['HOME'] = fakeHome;
    delete process.env['QWEN_HOME'];
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = systemSettingsPath;
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = systemDefaultsPath;
    try {
      const env = {
        HOME: fakeHome,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: systemSettingsPath,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: systemDefaultsPath,
      };
      const fastPath = loadServeFastPathSettings(workspaceDir);
      const bootState = createPrimaryOriginBootState({
        rawValue: fastPath.serve?.allowedOrigins,
        scopes: fastPath.serveAllowedOriginScopes,
        externallyConfigured: true,
        authConfigured: true,
        environment: env,
      })!;
      expect(bootState.bootstrapOrigins).toEqual([
        'https://default-policy.example',
        'https://admin-policy.example',
      ]);

      // Invalid origins during boot cannot crowd out real browser origins.
      for (let i = 0; i < MAX_REJECTED_ORIGINS + 2; i += 1) {
        bootState.onBootstrapRejected?.(`ftp://spam-${i}.example`);
      }
      // Boot-window rejected origins are handed off into the runtime manager.
      bootState.onBootstrapRejected?.('https://boot-blocked.example');
      bootState.onBootstrapRejected?.('https://boot-blocked.example');

      const allowlist = new MutableOriginAllowlist(
        parseAllowOriginPatterns([]),
      );
      const deps = bootState.serveAppDeps();
      const manager = new PrimaryOriginApprovalManager({
        originAllowlist: allowlist,
        policyOrigins: deps.policyAllowedOrigins,
        initialOrigins: deps.persistedAllowedOrigins,
        rejectedTracker: deps.rejectedTracker,
        persist: deps.persistAllowedOrigins,
      });

      // Policy origins are read-only in staticOrigins, active in REST + WS, and NOT in editable origins.
      expect(manager.status().origins).toEqual([]);
      expect(manager.status().staticOrigins).toEqual([
        'https://default-policy.example',
        'https://admin-policy.example',
      ]);
      expect(manager.status().rejectedOrigins).toHaveLength(1);
      expect(manager.status().rejectedOrigins[0]).toMatchObject({
        origin: 'https://boot-blocked.example',
        count: 2,
      });
      expect(
        allowlist.allowsExplicit('https://admin-policy.example', {
          webSocket: true,
        }),
      ).toBe(true);

      // Clearing editable origins leaves policy origins active and user file clean.
      await manager.updateOrigins([]);
      expect(
        allowlist.allowsExplicit('https://admin-policy.example', {
          webSocket: true,
        }),
      ).toBe(true);
      expect(readFileSync(userSettingsPath, 'utf-8')).not.toContain(
        'admin-policy.example',
      );

      // Adding an operator origin writes ONLY that origin to user settings — never copies policy entries.
      await manager.updateOrigins(['https://operator-added.example']);
      const userDisk = JSON.parse(readFileSync(userSettingsPath, 'utf-8'));
      expect(userDisk.serve.allowedOrigins).toEqual([
        'https://operator-added.example',
      ]);

      // Removing the system policy file causes the next boot to drop admin-policy cleanly.
      rmSync(systemSettingsPath);
      const afterAdminRemoval = loadServeFastPathSettings(workspaceDir);
      const nextBoot = createPrimaryOriginBootState({
        rawValue: afterAdminRemoval.serve?.allowedOrigins,
        scopes: afterAdminRemoval.serveAllowedOriginScopes,
        externallyConfigured: true,
        authConfigured: true,
        environment: env,
      })!;
      expect(nextBoot.serveAppDeps().persistedAllowedOrigins).toEqual([
        'https://operator-added.example',
      ]);
      expect(nextBoot.serveAppDeps().policyAllowedOrigins).toEqual([
        'https://default-policy.example',
      ]);
    } finally {
      if (prevHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = prevHome;
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      if (prevSys === undefined)
        delete process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
      else process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = prevSys;
      if (prevDef === undefined)
        delete process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
      else process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = prevDef;
    }
  });

  it('pins createServeApp call-site gating for loopback/no-auth vs authenticated external binds', async () => {
    const cases = [
      {
        name: 'loopback without auth',
        hostname: '127.0.0.1',
        token: undefined,
        expectAllowed: false,
        expectCanManageOrigins: undefined,
      },
      {
        name: 'external without auth',
        hostname: '0.0.0.0',
        token: undefined,
        expectAllowed: false,
        expectCanManageOrigins: undefined,
      },
      {
        name: 'external with auth',
        hostname: '0.0.0.0',
        token: 'serve-app-gate-token',
        expectAllowed: true,
        expectCanManageOrigins: true,
      },
    ] as const;

    for (const c of cases) {
      let srvPort = 0;
      const app = createServeApp(
        {
          mode: 'http-bridge',
          port: 0,
          hostname: c.hostname,
          workspace: process.cwd(),
          token: c.token,
          requireAuth: Boolean(c.token),
        },
        () => srvPort,
        {
          bridge: fakeBridge(),
          persistedAllowedOrigins: ['https://215.192.77.27:4170'],
        },
      );
      const srv = createServer(app);
      tagListener(srv, { kind: 'primary' });
      await new Promise<void>((resolve) =>
        srv.listen(0, '127.0.0.1', () => {
          srvPort = (srv.address() as AddressInfo).port;
          resolve();
        }),
      );
      try {
        const baseUrl = `http://127.0.0.1:${srvPort}`;
        const authHeader: Record<string, string> = c.token
          ? { Authorization: `Bearer ${c.token}` }
          : {};
        const capRes = await fetch(`${baseUrl}/capabilities`, {
          headers: {
            Origin: 'https://215.192.77.27:4170',
            ...authHeader,
          },
        });
        expect(capRes.status).toBe(c.expectAllowed ? 200 : 403);

        const raRes = await fetch(`${baseUrl}/remote-access`, {
          headers: authHeader,
        });
        const raBody = await raRes.json();
        expect(raBody.canManageOrigins).toBe(c.expectCanManageOrigins);
        if (!c.token && c.hostname === '0.0.0.0') {
          expect(raBody).toEqual({
            active: false,
            canManage: false,
            externallyConfigured: true,
          });
          const postRes = await fetch(`${baseUrl}/remote-access/origins`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ origins: ['https://215.192.77.27:4170'] }),
          });
          expect(postRes.status).toBe(401);
        }
      } finally {
        await getServeAppLifecycle(app)?.close();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });
});
