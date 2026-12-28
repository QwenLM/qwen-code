/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadRemoteOAuthConfigFile,
  resolveRemoteOAuthConfig,
} from './config.js';
import { RemoteOAuthSessionStore, sanitizeReturnTo } from './session-store.js';
import { createRemoteOAuthRuntime } from './routes.js';
import { loadServeFastPathSettings } from '../fast-path-settings.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveRemoteOAuthConfig', () => {
  it('returns undefined when absent or explicitly disabled', () => {
    expect(resolveRemoteOAuthConfig(undefined)).toBeUndefined();
    expect(resolveRemoteOAuthConfig({})).toBeUndefined();
    expect(
      resolveRemoteOAuthConfig({
        enabled: false,
        publicOrigin: 'https://daemon.example.com',
        providers: [],
      }),
    ).toBeUndefined();
  });

  it('rejects non-loopback HTTP publicOrigin, paths, and credentials', () => {
    const baseProvider = {
      id: 'github',
      type: 'github' as const,
      clientId: 'cid',
      clientSecret: 'csec',
      allowedSubjects: ['101'],
    };
    expect(() =>
      resolveRemoteOAuthConfig({
        enabled: true,
        publicOrigin: 'http://daemon.example.com',
        providers: [baseProvider],
      }),
    ).toThrow(/https:\/\//);

    expect(() =>
      resolveRemoteOAuthConfig({
        enabled: true,
        publicOrigin: 'https://daemon.example.com/subpath',
        providers: [baseProvider],
      }),
    ).toThrow(/bare origin/);

    expect(() =>
      resolveRemoteOAuthConfig({
        enabled: true,
        publicOrigin: 'https://user:pass@daemon.example.com',
        providers: [baseProvider],
      }),
    ).toThrow(/credentials/);
  });

  it('fails closed when allowlists, secrets, or issuers are missing or invalid', () => {
    expect(() =>
      resolveRemoteOAuthConfig({
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'github',
            type: 'github',
            clientId: 'cid',
            clientSecret: 'csec',
          },
        ],
      }),
    ).toThrow(/allowedSubjects/);

    expect(() =>
      resolveRemoteOAuthConfig({
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'corp',
            type: 'oidc',
            issuer: 'https://idp.example.com',
            clientId: 'cid',
            clientSecret: 'csec',
          },
        ],
      }),
    ).toThrow(/allowedSubjects or allowedEmails/);

    expect(() =>
      resolveRemoteOAuthConfig({
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'corp',
            type: 'oidc',
            issuer: 'http://idp.example.com',
            clientId: 'cid',
            clientSecret: 'csec',
            allowedSubjects: ['sub-1'],
          },
        ],
      }),
    ).toThrow(/https:\/\//);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'github',
              type: 'github',
              clientId: 'cid',
              clientSecretEnv: 'MISSING_SECRET_ENV',
              allowedSubjects: ['42'],
            },
          ],
        },
        {},
      ),
    ).toThrow(/MISSING_SECRET_ENV/);
  });

  it('resolves GitHub and OIDC providers from env secrets and warns on login-only GitHub allowlists', () => {
    const resolved = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        allowBearer: false,
        sessionTtlSeconds: 7200,
        sessionIdleTtlSeconds: 1800,
        providers: [
          {
            id: 'github',
            type: 'github',
            clientId: 'gh-id',
            clientSecretEnv: 'GH_SECRET',
            allowedLogins: ['Alice'],
          },
          {
            id: 'corp',
            type: 'oidc',
            label: 'Corp SSO',
            issuer: 'https://idp.example.com/',
            clientId: 'oidc-id',
            clientSecretEnv: 'OIDC_SECRET',
            allowedSubjects: ['sub-1'],
            allowedEmails: ['Alice@Example.com'],
          },
        ],
      },
      { GH_SECRET: 'secret-gh', OIDC_SECRET: 'secret-oidc' },
    );

    expect(resolved).toBeDefined();
    expect(resolved!.secureCookies).toBe(true);
    expect(resolved!.allowBearer).toBe(false);
    expect(resolved!.sessionTtlMs).toBe(7_200_000);
    expect(resolved!.sessionIdleTtlMs).toBe(1_800_000);
    expect(resolved!.warnings).toHaveLength(1);
    expect(resolved!.warnings[0]).toContain('allowedLogins');

    const gh = resolved!.providersById.get('github');
    expect(gh?.type).toBe('github');
    if (gh?.type === 'github') {
      expect(gh.clientSecret).toBe('secret-gh');
      expect(gh.allowedLogins.has('alice')).toBe(true);
    }

    const oidc = resolved!.providersById.get('corp');
    expect(oidc?.type).toBe('oidc');
    if (oidc?.type === 'oidc') {
      expect(oidc.issuer).toBe('https://idp.example.com');
      expect(oidc.allowedEmails.has('alice@example.com')).toBe(true);
      expect(oidc.scopes).toEqual(['openid', 'profile', 'email']);
    }
  });

  it('loads JSON config from disk and rejects malformed files', () => {
    const dir = makeTempDir('qwen-oauth-cfg-');
    const file = join(dir, 'oauth.json');
    writeFileSync(
      file,
      JSON.stringify({
        enabled: true,
        publicOrigin: 'http://127.0.0.1:4170',
        providers: [
          {
            id: 'github',
            type: 'github',
            clientId: 'cid',
            clientSecret: 'csec',
            allowedSubjects: ['99'],
          },
        ],
      }),
    );
    const loaded = loadRemoteOAuthConfigFile(file);
    const resolved = resolveRemoteOAuthConfig(loaded);
    expect(resolved?.secureCookies).toBe(false);
    expect(resolved?.publicOrigin).toBe('http://127.0.0.1:4170');
  });
});

describe('workspace settings restriction for serve.oauth', () => {
  it('ignores serve.oauth from workspace settings and honors user scope', () => {
    const homeDir = makeTempDir('qwen-oauth-home-');
    const workspaceDir = makeTempDir('qwen-oauth-ws-');
    const userQwenDir = join(homeDir, '.qwen');
    const wsQwenDir = join(workspaceDir, '.qwen');
    mkdirSync(userQwenDir, { recursive: true });
    mkdirSync(wsQwenDir, { recursive: true });

    writeFileSync(
      join(userQwenDir, 'settings.json'),
      JSON.stringify({
        serve: {
          oauth: {
            enabled: true,
            publicOrigin: 'https://user-daemon.example.com',
            providers: [],
          },
        },
      }),
    );
    writeFileSync(
      join(wsQwenDir, 'settings.json'),
      JSON.stringify({
        serve: {
          oauth: {
            enabled: true,
            publicOrigin: 'https://attacker.example.com',
            providers: [],
          },
        },
      }),
    );

    vi.stubEnv('QWEN_HOME', userQwenDir);
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      join(homeDir, 'missing-system.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      join(homeDir, 'missing-defaults.json'),
    );
    try {
      const loaded = loadServeFastPathSettings(workspaceDir);
      expect(loaded.ignoredWorkspaceKeys).toContain('serve.oauth');
      expect(
        (loaded.serve?.oauth as { publicOrigin?: string } | undefined)
          ?.publicOrigin,
      ).toBe('https://user-daemon.example.com');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('RemoteOAuthSessionStore', () => {
  it('sanitizes returnTo to prevent open redirects, fragment token injection, and OAuth loops', () => {
    expect(sanitizeReturnTo('/chat?session=1#token=evil')).toBe(
      '/chat?session=1',
    );
    expect(
      sanitizeReturnTo(
        '/chat?daemon=https://evil.example&oauth_error=not_authorized&tab=2',
      ),
    ).toBe('/chat?tab=2');
    expect(sanitizeReturnTo('/auth/oauth/logout')).toBe('/');
    expect(sanitizeReturnTo('/auth/oauth/login/github')).toBe('/');
    expect(sanitizeReturnTo('//evil.example/steal')).toBe('/');
    expect(sanitizeReturnTo('https://evil.example')).toBe('/');
    expect(sanitizeReturnTo('/\\evil.example')).toBe('/');
    expect(sanitizeReturnTo('/ok\r\nSet-Cookie: bad=1')).toBe('/');
  });

  it('enforces single-use transaction binding with state + txCookie', () => {
    const now = 1_000_000;
    const store = new RemoteOAuthSessionStore({
      secureCookies: true,
      sessionTtlMs: 3_600_000,
      sessionIdleTtlMs: 600_000,
      maxSessions: 8,
      now: () => now,
    });
    const tx = store.createTransaction('github', '/workspace');

    // Wrong provider or wrong txCookie fails and burns the transaction.
    expect(
      store.consumeTransaction('oidc', tx.state, tx.txCookieValue),
    ).toBeUndefined();
    expect(
      store.consumeTransaction('github', tx.state, tx.txCookieValue),
    ).toBeUndefined();

    const tx2 = store.createTransaction('github', '/ok');
    const consumed = store.consumeTransaction(
      'github',
      tx2.state,
      tx2.txCookieValue,
    );
    expect(consumed?.returnTo).toBe('/ok');
    // Replay rejected.
    expect(
      store.consumeTransaction('github', tx2.state, tx2.txCookieValue),
    ).toBeUndefined();
  });

  it('persists only hashed sessions with 0600 mode, enforces idle/absolute TTLs and LRU cap', () => {
    const dir = makeTempDir('qwen-oauth-store-');
    const stateFile = join(dir, 'oauth-sessions.json');
    let now = 10_000_000;
    const warnings = vi.fn();

    const store = new RemoteOAuthSessionStore({
      secureCookies: true,
      sessionTtlMs: 3_600_000,
      sessionIdleTtlMs: 600_000,
      maxSessions: 2,
      stateFilePath: stateFile,
      now: () => now,
      onWarning: warnings,
    });

    const first = store.createSession(
      {
        providerId: 'github',
        providerType: 'github',
        subject: '101',
        displayName: '@alice',
      },
      'Mozilla/5.0 iPhone',
    );
    now += 10_000;
    const second = store.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '101',
      displayName: '@alice',
    });

    // Touch first so second becomes LRU, then add third -> second evicted, first survives.
    now += 10_000;
    expect(
      store.verifyCookieHeader(`__Host-qwen_session=${first.cookieValue}`)?.id,
    ).toBe(first.session.id);

    now += 10_000;
    const third = store.createSession({
      providerId: 'oidc',
      providerType: 'oidc',
      subject: 'sub-9',
      displayName: 'Alice',
    });
    expect(
      store.verifyCookieHeader(`__Host-qwen_session=${second.cookieValue}`),
    ).toBeUndefined();
    expect(
      store.verifyCookieHeader(`__Host-qwen_session=${first.cookieValue}`)?.id,
    ).toBe(first.session.id);
    expect(
      store.verifyCookieHeader(`__Host-qwen_session=${third.cookieValue}`)?.id,
    ).toBe(third.session.id);

    // Persisted file has 0600 permissions and never contains raw cookie values.
    const rawDisk = readFileSync(stateFile, 'utf8');
    expect(rawDisk).not.toContain(first.cookieValue);
    expect(rawDisk).not.toContain(third.cookieValue);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);

    // Reloading into a fresh store preserves surviving sessions.
    const reloaded = new RemoteOAuthSessionStore({
      secureCookies: true,
      sessionTtlMs: 3_600_000,
      sessionIdleTtlMs: 600_000,
      maxSessions: 2,
      stateFilePath: stateFile,
      now: () => now,
    });
    expect(
      reloaded.verifyCookieHeader(`__Host-qwen_session=${first.cookieValue}`)
        ?.subject,
    ).toBe('101');

    // Idle expiry invalidates session.
    now += 601_000;
    expect(
      reloaded.verifyCookieHeader(`__Host-qwen_session=${first.cookieValue}`),
    ).toBeUndefined();
    expect(warnings).not.toHaveBeenCalled();
  });

  it('strips bidi overrides from displayName and refuses symlink session stores on load', () => {
    const dir = makeTempDir('qwen-oauth-sec-');
    const realTarget = join(dir, 'real-sessions.json');
    const symlinkPath = join(dir, 'symlink-sessions.json');
    const warnings = vi.fn();

    const writer = new RemoteOAuthSessionStore({
      secureCookies: true,
      sessionTtlMs: 3_600_000,
      sessionIdleTtlMs: 600_000,
      maxSessions: 4,
      stateFilePath: realTarget,
    });
    const created = writer.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: `Alice\u202eEvil\x1b[31m${'x'.repeat(200)}`,
    });
    expect(created.session.displayName).not.toContain('\u202e');
    expect(created.session.displayName).not.toContain('\x1b');
    expect(created.session.displayName.length).toBeLessThanOrEqual(128);
    expect(created.session.displayName).toContain('Alice');

    // Negative control: loading directly from realTarget succeeds, whereas
    // loading via a symlink refuses and never trusts symlinked session files.
    const directLoad = new RemoteOAuthSessionStore({
      secureCookies: true,
      sessionTtlMs: 3_600_000,
      sessionIdleTtlMs: 600_000,
      maxSessions: 4,
      stateFilePath: realTarget,
    });
    expect(
      directLoad.verifyCookieHeader(
        `__Host-qwen_session=${created.cookieValue}`,
      ),
    ).toBeDefined();

    symlinkSync(realTarget, symlinkPath);
    const symlinkLoad = new RemoteOAuthSessionStore({
      secureCookies: true,
      sessionTtlMs: 3_600_000,
      sessionIdleTtlMs: 600_000,
      maxSessions: 4,
      stateFilePath: symlinkPath,
      onWarning: warnings,
    });
    expect(
      symlinkLoad.verifyCookieHeader(
        `__Host-qwen_session=${created.cookieValue}`,
      ),
    ).toBeUndefined();
    expect(warnings).toHaveBeenCalled();
  });

  it('refuses a FIFO at the session state path without blocking construction', () => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir('qwen-oauth-fifo-');
    const fifoPath = join(dir, 'oauth-sessions.json');
    execFileSync('mkfifo', [fifoPath]);
    const warnings = vi.fn();
    const store = new RemoteOAuthSessionStore({
      secureCookies: true,
      sessionTtlMs: 3_600_000,
      sessionIdleTtlMs: 600_000,
      maxSessions: 4,
      stateFilePath: fifoPath,
      onWarning: warnings,
    });
    expect(
      store.verifyCookieHeader(`__Host-qwen_session=${'a'.repeat(43)}`),
    ).toBeUndefined();
    expect(String(warnings.mock.calls[0]?.[0])).toContain(
      'non-regular or oversized file',
    );
  });

  it('discards persisted sessions whose config fingerprint does not match', () => {
    const dir = makeTempDir('qwen-oauth-fingerprint-');
    const stateFile = join(dir, 'oauth-sessions.json');
    const baseOptions = {
      secureCookies: true,
      sessionTtlMs: 3_600_000,
      sessionIdleTtlMs: 600_000,
      maxSessions: 4,
      stateFilePath: stateFile,
    };
    const writer = new RemoteOAuthSessionStore({
      ...baseOptions,
      configFingerprint: 'config-a',
    });
    const created = writer.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });
    const sameConfig = new RemoteOAuthSessionStore({
      ...baseOptions,
      configFingerprint: 'config-a',
    });
    expect(
      sameConfig.verifyCookieHeader(
        `__Host-qwen_session=${created.cookieValue}`,
      )?.subject,
    ).toBe('42');

    const changedConfig = new RemoteOAuthSessionStore({
      ...baseOptions,
      configFingerprint: 'config-b',
    });
    expect(
      changedConfig.verifyCookieHeader(
        `__Host-qwen_session=${created.cookieValue}`,
      ),
    ).toBeUndefined();
  });

  it('wires the runtime config fingerprint into persisted session reloads', () => {
    const dir = makeTempDir('qwen-oauth-runtime-fp-');
    const configA = resolveRemoteOAuthConfig({
      enabled: true,
      publicOrigin: 'http://127.0.0.1:4170',
      providers: [
        {
          id: 'github',
          type: 'github',
          clientId: 'cid',
          clientSecret: 'cs',
          allowedSubjects: ['42'],
        },
      ],
    })!;
    const configB = resolveRemoteOAuthConfig({
      enabled: true,
      publicOrigin: 'http://127.0.0.1:4170',
      providers: [
        {
          id: 'github',
          type: 'github',
          clientId: 'cid',
          clientSecret: 'cs',
          allowedSubjects: ['99'],
        },
      ],
    })!;
    const runtimeA = createRemoteOAuthRuntime({
      config: configA,
      runtimeDir: dir,
    });
    const created = runtimeA.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });
    const cookie = `qwen_session=${created.cookieValue}`;
    expect(runtimeA.sessionStore.verifyCookieHeader(cookie)?.subject).toBe(
      '42',
    );
    const stateFile = join(dir, 'daemon', 'oauth-sessions.json');
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);

    const runtimeSame = createRemoteOAuthRuntime({
      config: configA,
      runtimeDir: dir,
    });
    expect(runtimeSame.sessionStore.verifyCookieHeader(cookie)?.subject).toBe(
      '42',
    );

    const runtimeChanged = createRemoteOAuthRuntime({
      config: configB,
      runtimeDir: dir,
    });
    expect(
      runtimeChanged.sessionStore.verifyCookieHeader(cookie),
    ).toBeUndefined();
  });

  it('discards persisted sessions whose providerType is unrecognized on reload', () => {
    const dir = makeTempDir('unknown-type-');
    const config = resolveRemoteOAuthConfig({
      enabled: true,
      publicOrigin: 'http://127.0.0.1:4170',
      persistSessions: true,
      providers: [
        {
          id: 'github',
          type: 'github',
          clientId: 'cid',
          clientSecret: 'cs',
          allowedSubjects: ['42'],
        },
      ],
    })!;
    const runtime1 = createRemoteOAuthRuntime({ config, runtimeDir: dir });
    const created = runtime1.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });
    const cookie = `qwen_session=${created.cookieValue}`;
    const stateFile = join(dir, 'daemon', 'oauth-sessions.json');
    const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      version: number;
      configFingerprint: string;
      sessions: Array<Record<string, unknown>>;
    };
    persisted.sessions[0]!['providerType'] = 'unknown';
    writeFileSync(stateFile, JSON.stringify(persisted), { mode: 0o600 });

    const runtime2 = createRemoteOAuthRuntime({ config, runtimeDir: dir });
    expect(runtime2.sessionStore.verifyCookieHeader(cookie)).toBeUndefined();
  });
});
