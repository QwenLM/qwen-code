/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, getTranslator, WEB_SHELL_LANGUAGES } from '../i18n';
import { OAuthSessionCard, type OAuthSessionItem } from './OAuthSessionCard';
import {
  OAUTH_SESSION_MESSAGES_AR,
  OAUTH_SESSION_MESSAGES_EN,
  OAUTH_SESSION_MESSAGES_JA,
  OAUTH_SESSION_MESSAGES_RU,
  OAUTH_SESSION_MESSAGES_ZH,
  OAUTH_SESSION_MESSAGES_ZH_TW,
} from './oauth-session-messages';
import * as oauthSessionStub from './oauth-session-messages.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../vite.lib.config.ts');
const OAUTH_MESSAGES_MODULE = './client/components/oauth-session-messages.ts';
const OAUTH_MESSAGES_STUB =
  './client/components/oauth-session-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const pairs: string[][] = [];
  for (const match of source
    .slice(start, end)
    .matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

const workspaceState = {
  baseUrl: 'http://localhost:4170',
  token: undefined as string | undefined,
  client: undefined,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
}));

vi.mock('../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => 'available',
}));

const OAUTH_SESSION_KEYS = [
  'oauthSession.title',
  'oauthSession.description',
  'oauthSession.signedInAs',
  'oauthSession.viaBearer',
  'oauthSession.currentDevice',
  'oauthSession.signOut',
  'oauthSession.signOutOthers',
  'oauthSession.revoke',
  'oauthSession.noSessions',
  'oauthSession.actionFailed',
  'oauthSession.provider',
  'oauthSession.signedInAt',
  'oauthSession.lastSeenAt',
  'oauthSession.expiresAt',
  'oauthSession.alertsSummary',
  'oauthSession.acknowledgeAlert',
  'oauthSession.acknowledging',
  'oauthSession.ackFailed',
  'oauthSession.ackRequiresPrimary',
  'daemon.connection.oauthSessionExpired',
  'daemon.connection.relogin',
] as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OAuthSessionCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    workspaceState.token = undefined;
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('registers the transcript stub pair in vite.lib.config.ts as its own entry', () => {
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === OAUTH_MESSAGES_MODULE)).toEqual([
      [OAUTH_MESSAGES_MODULE, OAUTH_MESSAGES_STUB],
    ]);
  });

  it('pins all oauthSession i18n keys across every supported locale with non-English translations', () => {
    const en = getTranslator('en');
    for (const key of OAUTH_SESSION_KEYS) {
      const enVal = en(key);
      expect(enVal).not.toBe(key);
      expect(enVal.length).toBeGreaterThan(0);
    }
    for (const lang of WEB_SHELL_LANGUAGES) {
      if (lang === 'en') continue;
      const tr = getTranslator(lang);
      for (const key of OAUTH_SESSION_KEYS) {
        const val = tr(key);
        expect(val).not.toBe(key);
        expect(val).not.toBe(en(key));
      }
    }
    for (const messages of [
      OAUTH_SESSION_MESSAGES_EN,
      OAUTH_SESSION_MESSAGES_ZH,
      OAUTH_SESSION_MESSAGES_ZH_TW,
      OAUTH_SESSION_MESSAGES_RU,
      OAUTH_SESSION_MESSAGES_AR,
      OAUTH_SESSION_MESSAGES_JA,
    ]) {
      expect(Object.keys(messages).sort()).toEqual(
        [...OAUTH_SESSION_KEYS].sort(),
      );
    }
    expect(oauthSessionStub.OAUTH_SESSION_MESSAGES_EN).toEqual({});
    expect(oauthSessionStub.OAUTH_SESSION_MESSAGES_ZH).toEqual({});
    expect(oauthSessionStub.OAUTH_SESSION_MESSAGES_ZH_TW).toEqual({});
    expect(oauthSessionStub.OAUTH_SESSION_MESSAGES_RU).toEqual({});
    expect(oauthSessionStub.OAUTH_SESSION_MESSAGES_AR).toEqual({});
    expect(oauthSessionStub.OAUTH_SESSION_MESSAGES_JA).toEqual({});
  });

  it('renders nothing when the daemon returns 404 or enabled:false for OAuth sessions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'Not found' }, 404)),
    );

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <OAuthSessionCard />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).toBe('');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          enabled: false,
          allowBearer: true,
          authenticatedVia: 'bearer',
          currentSession: null,
          sessions: [],
        }),
      ),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <OAuthSessionCard />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).toBe('');
  });

  it('renders active OAuth sessions in zh-CN, revokes other sessions, and signs out', async () => {
    const now = Date.now();
    let sessions = [
      {
        id: 'sess-current',
        providerId: 'github',
        providerType: 'github',
        subject: '424242',
        displayName: 'Alice (@alice)',
        createdAt: now - 60_000,
        lastSeenAt: now,
        expiresAt: now + 3_600_000,
        idleExpiresAt: now + 1_800_000,
        userAgent: 'Safari Mobile',
        current: true,
      },
      {
        id: 'sess-other',
        providerId: 'corp',
        providerType: 'oidc',
        subject: 'sub-1',
        displayName: 'Alice Corp',
        createdAt: now - 120_000,
        lastSeenAt: now - 30_000,
        expiresAt: now + 3_600_000,
        idleExpiresAt: now + 1_800_000,
        userAgent: 'Chrome Desktop',
      },
    ];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/oauth/session') && method === 'GET') {
          return jsonResponse({
            enabled: true,
            allowBearer: true,
            authenticatedVia: 'oauth',
            currentSession: sessions[0],
            sessions,
          });
        }
        if (
          url.endsWith('/auth/oauth/sessions/revoke-all') &&
          method === 'POST'
        ) {
          sessions = sessions.filter((s) => s.current);
          return jsonResponse({ revoked: 1 });
        }
        if (url.endsWith('/auth/oauth/logout') && method === 'POST') {
          return new Response(null, { status: 204 });
        }
        return jsonResponse({}, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    const onSignedOut = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <OAuthSessionCard onSignedOut={onSignedOut} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).toContain('OAuth 登录会话');
    expect(container.textContent).toContain('Alice (@alice)');
    expect(container.textContent).toContain('当前会话');
    expect(container.textContent).toContain('Alice Corp');

    // Revoke other sessions.
    const revokeOthersBtn = Array.from(
      container.querySelectorAll('button'),
    ).find((b) => b.textContent === '退出其他会话');
    expect(revokeOthersBtn).toBeTruthy();
    await act(async () => {
      revokeOthersBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).not.toContain('Alice Corp');

    // Sign out current session.
    const signOutBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '退出登录',
    );
    expect(signOutBtn).toBeTruthy();
    await act(async () => {
      signOutBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it('drops a stale failed refresh before clearing a newer snapshot', async () => {
    const now = Date.now();
    const currentSession = {
      id: 'sess-current',
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: 'Alice Current',
      createdAt: now - 60_000,
      lastSeenAt: now,
      expiresAt: now + 3_600_000,
      idleExpiresAt: now + 1_800_000,
      current: true,
    };
    const otherSession = {
      id: 'sess-other',
      providerId: 'github',
      providerType: 'github',
      subject: '434343',
      displayName: 'Bob Other',
      createdAt: now - 120_000,
      lastSeenAt: now - 30_000,
      expiresAt: now + 3_600_000,
      idleExpiresAt: now + 1_800_000,
    };
    let getCount = 0;
    let resolveStaleRefresh: (() => void) | undefined;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/oauth/session') && method === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            return jsonResponse({
              enabled: true,
              allowBearer: true,
              authenticatedVia: 'oauth',
              currentSession,
              sessions: [currentSession, otherSession],
            });
          }
          if (getCount === 2) {
            return await new Promise<Response>((resolve) => {
              resolveStaleRefresh = () =>
                resolve(jsonResponse({ error: 'stale' }, 404));
            });
          }
          return jsonResponse({
            enabled: true,
            allowBearer: true,
            authenticatedVia: 'oauth',
            currentSession,
            sessions: [currentSession],
          });
        }
        if (
          url.endsWith('/auth/oauth/sessions/revoke-all') &&
          method === 'POST'
        ) {
          return jsonResponse({ revoked: 1 });
        }
        return jsonResponse({}, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <OAuthSessionCard />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).toContain('Bob Other');

    const revokeOthersBtn = Array.from(
      container.querySelectorAll('button'),
    ).find((b) => b.textContent === '退出其他会话');
    expect(revokeOthersBtn).toBeTruthy();
    await act(async () => {
      revokeOthersBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(resolveStaleRefresh).toBeTruthy();

    workspaceState.token = 'new-token';
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <OAuthSessionCard />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      resolveStaleRefresh!();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).toContain('Alice Current');
    expect(container.textContent).not.toContain('Bob Other');
    workspaceState.token = undefined;
  });

  it('drops a stale session response whose body resolves after a newer request starts', async () => {
    const now = Date.now();
    const currentSession = {
      id: 'sess-current',
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: 'Alice Current',
      createdAt: now - 60_000,
      lastSeenAt: now,
      expiresAt: now + 3_600_000,
      idleExpiresAt: now + 1_800_000,
      current: true,
    };
    const otherSession = {
      id: 'sess-other',
      providerId: 'github',
      providerType: 'github',
      subject: '434343',
      displayName: 'Bob Other',
      createdAt: now - 120_000,
      lastSeenAt: now - 30_000,
      expiresAt: now + 3_600_000,
      idleExpiresAt: now + 1_800_000,
    };
    const encoder = new TextEncoder();
    let getCount = 0;
    let staleBodyController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/oauth/session') && method === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            return jsonResponse({
              enabled: true,
              allowBearer: true,
              authenticatedVia: 'oauth',
              currentSession,
              sessions: [currentSession, otherSession],
            });
          }
          if (getCount === 2) {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                staleBodyController = controller;
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return jsonResponse({
            enabled: true,
            allowBearer: true,
            authenticatedVia: 'oauth',
            currentSession,
            sessions: [currentSession],
          });
        }
        if (
          url.endsWith('/auth/oauth/sessions/revoke-all') &&
          method === 'POST'
        ) {
          return jsonResponse({ revoked: 1 });
        }
        return jsonResponse({}, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <OAuthSessionCard />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).toContain('Bob Other');

    const revokeOthersBtn = Array.from(
      container.querySelectorAll('button'),
    ).find((b) => b.textContent === '退出其他会话');
    expect(revokeOthersBtn).toBeTruthy();
    await act(async () => {
      revokeOthersBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(staleBodyController).toBeTruthy();

    // The stale response's headers landed while it was current, then a newer
    // load started while its body was still streaming.
    workspaceState.token = 'new-token';
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <OAuthSessionCard />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      staleBodyController!.enqueue(
        encoder.encode(
          JSON.stringify({
            enabled: true,
            allowBearer: true,
            authenticatedVia: 'oauth',
            currentSession,
            sessions: [currentSession, otherSession],
          }),
        ),
      );
      staleBodyController!.close();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).toContain('Alice Current');
    expect(container.textContent).not.toContain('Bob Other');
    workspaceState.token = undefined;
  });

  it('renders an active DingTalk OAuth session', async () => {
    const dtSession: OAuthSessionItem = {
      id: 'dt-session-1',
      providerId: 'dingtalk',
      providerType: 'dingtalk',
      subject: 'union-alice-1',
      displayName: 'Alice Ding',
      createdAt: Date.now() - 10_000,
      lastSeenAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      idleExpiresAt: Date.now() + 1800_000,
      current: true,
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        enabled: true,
        allowBearer: true,
        authenticatedVia: 'oauth',
        currentSession: dtSession,
        sessions: [dtSession],
      }),
    );

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <OAuthSessionCard />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).toContain('Alice Ding');
    expect(container.textContent).toContain('dingtalk');
    expect(container.textContent).toContain('Signed in:');
    expect(container.textContent).toContain('Last active:');
    expect(container.textContent).toContain('Expires:');
    expect(container.querySelector('[data-oauth-security-alerts]')).toBeNull();
  });

  it('acknowledges only displayed categories and hides the strip when showAlerts is false', async () => {
    const now = Date.now();
    const session: OAuthSessionItem = {
      id: 'sess-1',
      providerId: 'dingtalk',
      providerType: 'dingtalk',
      subject: 'union-alice',
      displayName: 'Alice Ding',
      createdAt: now - 60_000,
      lastSeenAt: now - 5_000,
      expiresAt: now + 3_600_000,
      idleExpiresAt: now + 1_800_000,
      current: true,
    };
    let activeAlerts = [
      {
        code: 'oauth_unauthorized_attempt',
        severity: 'warning' as const,
        count: 2,
        lastOccurredAt: now - 1_000,
        providers: ['dingtalk'],
        message:
          '2 unauthorized OAuth sign-in attempt(s) blocked (providers: dingtalk). Check the daemon log for details.',
      },
      {
        code: 'oauth_provider_error',
        severity: 'warning' as const,
        count: 1,
        lastOccurredAt: now - 500,
        providers: ['dingtalk'],
        message:
          '1 upstream OAuth provider error(s) occurred (providers: dingtalk). Check the daemon log for details.',
      },
    ];
    const ackBodies: Array<string | undefined> = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/oauth/session') && method === 'GET') {
          return jsonResponse({
            enabled: true,
            allowBearer: false,
            authenticatedVia: 'oauth',
            currentSession: session,
            sessions: [session],
            alerts: { alerts: activeAlerts, acknowledgedAt: null },
          });
        }
        if (url.endsWith('/auth/oauth/alerts/ack') && method === 'POST') {
          ackBodies.push(init?.body as string | undefined);
          const { code } = JSON.parse(String(init?.body)) as { code?: string };
          activeAlerts = activeAlerts.filter(
            (item) => code && item.code !== code,
          );
          return jsonResponse({
            acknowledgedAt: now,
            alerts: { alerts: activeAlerts, acknowledgedAt: now },
          });
        }
        return jsonResponse({}, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    // When showAlerts=false, alert banner must not render.
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <OAuthSessionCard showAlerts={false} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.querySelector('[data-oauth-security-alerts]')).toBeNull();
    expect(container.textContent).toContain('登录时间:');
    expect(container.textContent).toContain('最近活跃:');

    // With default showAlerts=true, compact alert strip appears and clears on ack.
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <OAuthSessionCard />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const banner = container.querySelector('[data-oauth-security-alerts]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('2 条 OAuth 安全告警');
    expect(banner?.textContent).toContain('2 unauthorized OAuth');
    expect(banner?.textContent).toContain('1 upstream OAuth provider error');
    // Every active alert message must be readable without hover-only title text.
    expect(banner?.querySelector('[title]')).toBeNull();

    const ackBtn = container.querySelector<HTMLButtonElement>(
      '[data-oauth-alerts-ack="all"]',
    );
    expect(ackBtn).not.toBeNull();
    activeAlerts.push({
      code: 'oauth_session_evicted',
      severity: 'warning',
      count: 1,
      lastOccurredAt: now,
      providers: ['dingtalk'],
      message: 'New session eviction',
    });
    expect(container.textContent).not.toContain('New session eviction');
    await act(async () => {
      ackBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ackBodies).toEqual([
      '{"code":"oauth_unauthorized_attempt"}',
      '{"code":"oauth_provider_error"}',
    ]);
    expect(container.textContent).toContain('New session eviction');
    expect(container.textContent).not.toContain('2 unauthorized OAuth');
    await act(async () => {
      ackBtn!.click();
    });
    expect(ackBodies.at(-1)).toBe('{"code":"oauth_session_evicted"}');
    expect(container.querySelector('[data-oauth-security-alerts]')).toBeNull();
  });

  it.each([200, 503])(
    'keeps only failed alerts available to retry when the refresh returns %i',
    async (refreshStatus) => {
      const now = Date.now();
      let alerts = [
        { code: 'oauth_unauthorized_attempt', message: 'Unauthorized attempt' },
        { code: 'oauth_provider_error', message: 'Provider error' },
      ];
      let refreshes = 0;
      const requested: string[] = [];
      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url.endsWith('/auth/oauth/session') && method === 'GET') {
            if (requested.length) {
              refreshes++;
              if (refreshStatus !== 200) return jsonResponse({}, refreshStatus);
            }
            return jsonResponse({
              enabled: true,
              sessions: [],
              alerts: { alerts, acknowledgedAt: null },
            });
          }
          if (url.endsWith('/auth/oauth/alerts/ack') && method === 'POST') {
            const { code } = JSON.parse(String(init?.body)) as { code: string };
            requested.push(code);
            if (code === 'oauth_unauthorized_attempt') {
              return jsonResponse({ error: 'Server error' }, 500);
            }
            alerts = alerts.filter((item) => item.code !== code);
            return jsonResponse({
              acknowledgedAt: now,
              alerts: { alerts, acknowledgedAt: now },
            });
          }
          return jsonResponse({}, 404);
        },
      );
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(
          <I18nProvider language="zh-CN">
            <OAuthSessionCard />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      const ackBtn = container.querySelector<HTMLButtonElement>(
        '[data-oauth-alerts-ack="all"]',
      );
      expect(ackBtn).not.toBeNull();
      await act(async () => {
        ackBtn!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        '确认告警失败',
      );
      expect(container.textContent).toContain('Unauthorized attempt');
      expect(container.textContent).not.toContain('Provider error');
      expect(refreshes).toBe(1);
      expect(ackBtn!.disabled).toBe(false);
      await act(async () => {
        ackBtn!.click();
      });
      expect(requested).toEqual([
        'oauth_unauthorized_attempt',
        'oauth_provider_error',
        'oauth_unauthorized_attempt',
      ]);
    },
  );
});
