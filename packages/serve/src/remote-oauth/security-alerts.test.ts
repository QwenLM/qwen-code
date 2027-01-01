/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bearerAuth, createMutationGate } from '../auth.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { buildDaemonStatusResponse } from '../daemon-status.js';
import { makeOptions } from '../daemon-status.test-helpers.js';
import { CredentialStore } from '../local-control/credentials.js';
import { tagListener } from '../local-control/listener-identity.js';
import { registerDaemonStatusRoutes } from '../routes/daemon-status.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { resolveRemoteOAuthConfig } from './config.js';
import {
  OAUTH_ALERTS_ACK_PATH,
  OAUTH_SESSION_PATH,
  createRemoteOAuthRuntime,
  registerRemoteOAuthPreAuthRoutes,
  registerRemoteOAuthSessionRoutes,
  type RemoteOAuthRuntime,
} from './routes.js';
import {
  OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD,
  OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD,
} from './alert-monitor.js';

interface LoggedRecord {
  level: 'info' | 'warn';
  message: string;
  context?: Record<string, unknown>;
}

function makeFakeLogger(): { logger: DaemonLogger; records: LoggedRecord[] } {
  const records: LoggedRecord[] = [];
  const logger = {
    info: vi.fn((message: string, context?: Record<string, unknown>) => {
      records.push({ level: 'info', message, context });
    }),
    warn: vi.fn((message: string, context?: Record<string, unknown>) => {
      records.push({ level: 'warn', message, context });
    }),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as DaemonLogger;
  return { logger, records };
}

async function startFakeGitHubProvider(mode: {
  subject: string;
  login: string;
  failToken?: boolean;
  tokenAccessDenied?: boolean;
}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/login/oauth/access_token' && req.method === 'POST') {
      if (mode.tokenAccessDenied) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'access_denied' }));
        return;
      }
      if (mode.failToken) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream_down' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'gho_test_token',
          token_type: 'bearer',
        }),
      );
      return;
    }
    if (req.url === '/user' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: Number(mode.subject),
          login: mode.login,
          name: `User ${mode.login}`,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function mountOAuthApp(params: {
  providerBaseUrl: string;
  maxSessions?: number;
  allowBearer?: boolean;
  includeWeChat?: boolean;
  token?: string;
}): {
  app: express.Express;
  runtime: RemoteOAuthRuntime;
  credentials: CredentialStore;
  records: LoggedRecord[];
  setListenerKind: (
    kind: 'primary' | 'local-control' | 'remote-access',
  ) => void;
} {
  const { logger, records } = makeFakeLogger();
  const providers = [
    {
      id: 'github',
      type: 'github' as const,
      clientId: 'cid',
      clientSecret: 'secret',
      webBaseUrl: params.providerBaseUrl,
      apiBaseUrl: params.providerBaseUrl,
      allowedSubjects: ['42'],
    },
    ...(params.includeWeChat
      ? [
          {
            id: 'wechat',
            type: 'wechat' as const,
            clientId: 'wx-cid',
            clientSecret: 'wx-secret',
            authBaseUrl: params.providerBaseUrl,
            apiBaseUrl: params.providerBaseUrl,
            allowedSubjects: ['union-alice'],
          },
        ]
      : []),
  ];

  const config = resolveRemoteOAuthConfig({
    enabled: true,
    publicOrigin: 'http://127.0.0.1:4170',
    allowBearer: params.allowBearer ?? true,
    persistSessions: false,
    maxSessions: params.maxSessions ?? 16,
    providers,
  })!;

  const runtime = createRemoteOAuthRuntime({
    config,
    daemonLog: logger,
  });
  const credentials = new CredentialStore(
    params.token ?? 'daemon-token',
    runtime.authenticator,
  );
  credentials.addPairingToken('pair-1', 'lan-pair-secret');

  let listenerKind: 'primary' | 'local-control' | 'remote-access' = 'primary';
  const app = express();
  app.use(express.json());
  const fakeServer = {} as http.Server;
  const syncListenerTag = () => {
    tagListener(
      fakeServer,
      listenerKind === 'primary'
        ? { kind: 'primary' }
        : listenerKind === 'local-control'
          ? {
              kind: 'local-control',
              origin: 'http://192.168.1.5:4171',
            }
          : {
              kind: 'remote-access',
              origin: 'http://192.168.1.5:4172',
            },
    );
  };
  syncListenerTag();
  app.use((req, _res, next) => {
    (req.socket as unknown as { server?: http.Server }).server = fakeServer;
    next();
  });

  registerRemoteOAuthPreAuthRoutes(app, runtime, { daemonLog: logger });
  app.use(bearerAuth(credentials));
  const mutate = createMutationGate({
    tokenConfigured: true,
    requireAuth: true,
    trustedLoopbackMode: false,
  });
  registerRemoteOAuthSessionRoutes(app, runtime, {
    strictMutationGate: mutate({ strict: true }),
    daemonLog: logger,
  });
  app.get('/protected', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  return {
    app,
    runtime,
    credentials,
    records,
    setListenerKind: (kind) => {
      listenerKind = kind;
      syncListenerTag();
    },
  };
}

function extractTxCookieAndState(loginRes: request.Response): {
  txCookie: string;
  state: string;
} {
  const setCookie = loginRes.headers['set-cookie'];
  const cookieList = Array.isArray(setCookie)
    ? setCookie
    : typeof setCookie === 'string'
      ? [setCookie]
      : [];
  const txCookie = cookieList[0]!.split(';')[0]!;
  const location = new URL(loginRes.headers['location']!);
  const state = location.searchParams.get('state')!;
  return { txCookie, state };
}

describe('remote OAuth security alerts and structured logging', () => {
  let providerClose: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await providerClose?.();
    providerClose = undefined;
  });

  it('logs structured OAuth lifecycle events and alerts on unauthorized attempt without leaking subject PII', async () => {
    const mode = { subject: '42', login: 'alice', failToken: false };
    const fakeProvider = await startFakeGitHubProvider(mode);
    providerClose = fakeProvider.close;
    const { app, runtime, records } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
    });

    // 1. Authorized sign-in succeeds with zero alerts and emits structured log.
    const loginOk = await request(app).get('/auth/oauth/login/github');
    expect(loginOk.status).toBe(302);
    const okTx = extractTxCookieAndState(loginOk);
    const cbOk = await request(app)
      .get(`/auth/oauth/callback/github?state=${okTx.state}&code=good-code`)
      .set('Cookie', okTx.txCookie);
    expect(cbOk.status).toBe(302);
    expect(cbOk.headers['location']).toBe('/');
    expect(runtime.alertMonitor.getSnapshot().alerts).toEqual([]);
    expect(
      records.some(
        (r) =>
          r.level === 'info' &&
          r.context?.['event'] === 'oauth.login.succeeded' &&
          r.context?.['providerId'] === 'github',
      ),
    ).toBe(true);

    const sessionCookie = (
      Array.isArray(cbOk.headers['set-cookie'])
        ? cbOk.headers['set-cookie']
        : [cbOk.headers['set-cookie']!]
    )
      .find((c) => c.startsWith('qwen_session='))!
      .split(';')[0]!;

    // 2. Unauthorized external account triggers oauth_unauthorized_attempt without leaking subject/login.
    mode.subject = '999999';
    mode.login = 'mallory-secret-handle';
    const loginDenied = await request(app).get('/auth/oauth/login/github');
    const deniedTx = extractTxCookieAndState(loginDenied);
    const cbDenied = await request(app)
      .get(
        `/auth/oauth/callback/github?state=${deniedTx.state}&code=denied-code`,
      )
      .set('Cookie', deniedTx.txCookie);
    expect(cbDenied.status).toBe(302);
    expect(cbDenied.headers['location']).toContain(
      'oauth_error=not_authorized',
    );

    const sessionRes = await request(app)
      .get(OAUTH_SESSION_PATH)
      .set('Cookie', sessionCookie);
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.alerts.alerts).toHaveLength(1);
    expect(sessionRes.body.alerts.alerts[0].code).toBe(
      'oauth_unauthorized_attempt',
    );
    expect(JSON.stringify(sessionRes.body.alerts)).not.toContain('999999');
    expect(JSON.stringify(sessionRes.body.alerts)).not.toContain('mallory');

    // 3. Upstream provider failure triggers oauth_provider_error.
    mode.failToken = true;
    const loginErr = await request(app).get('/auth/oauth/login/github');
    const errTx = extractTxCookieAndState(loginErr);
    const cbErr = await request(app)
      .get(`/auth/oauth/callback/github?state=${errTx.state}&code=err-code`)
      .set('Cookie', errTx.txCookie);
    expect(cbErr.status).toBe(302);
    expect(cbErr.headers['location']).toContain('oauth_error=provider_error');

    const alertsBeforeAck = runtime.alertMonitor.getSnapshot().alerts;
    expect(alertsBeforeAck.map((a) => a.code)).toEqual([
      'oauth_unauthorized_attempt',
      'oauth_provider_error',
    ]);
    const failedLogs = records.filter(
      (r) => r.context?.['event'] === 'oauth.login.failed',
    );
    expect(
      failedLogs.some(
        (r) =>
          r.level === 'warn' &&
          r.context?.['providerId'] === 'github' &&
          r.context?.['code'] === 'not_authorized',
      ),
    ).toBe(true);
    expect(
      failedLogs.some(
        (r) =>
          r.level === 'warn' &&
          r.context?.['providerId'] === 'github' &&
          r.context?.['code'] === 'provider_error',
      ),
    ).toBe(true);

    // 4. Acknowledge single code via authenticated same-origin cookie POST.
    const ackOne = await request(app)
      .post(OAUTH_ALERTS_ACK_PATH)
      .set('Cookie', sessionCookie)
      .set('Origin', 'http://127.0.0.1:4170')
      .send({ code: 'oauth_unauthorized_attempt' });
    expect(ackOne.status).toBe(200);
    expect(
      ackOne.body.alerts.alerts.map((a: { code: string }) => a.code),
    ).toEqual(['oauth_provider_error']);
    expect(
      records.some(
        (r) =>
          r.level === 'info' &&
          r.context?.['event'] === 'oauth.alerts.acknowledged' &&
          r.context?.['scope'] === 'oauth_unauthorized_attempt',
      ),
    ).toBe(true);

    // 5. Acknowledge remaining alerts with empty body.
    const ackAll = await request(app)
      .post(OAUTH_ALERTS_ACK_PATH)
      .set('Cookie', sessionCookie)
      .set('Origin', 'http://127.0.0.1:4170')
      .send({});
    expect(ackAll.status).toBe(200);
    expect(ackAll.body.alerts.alerts).toEqual([]);

    // 6. Normal logout logs structured info and does not raise any alert.
    const logoutRes = await request(app)
      .post('/auth/oauth/logout')
      .set('Cookie', sessionCookie)
      .set('Origin', 'http://127.0.0.1:4170');
    expect(logoutRes.status).toBe(204);
    expect(runtime.alertMonitor.getSnapshot().alerts).toEqual([]);
    expect(
      records.some(
        (r) =>
          r.level === 'info' && r.context?.['event'] === 'oauth.session.logout',
      ),
    ).toBe(true);
  });

  it('does not raise alerts when a user cancels OAuth (including token-exchange access_denied and WeChat empty-code cancel)', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '42',
      login: 'alice',
      tokenAccessDenied: true,
    });
    providerClose = fakeProvider.close;
    const { app, runtime, records } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
      includeWeChat: true,
    });

    const ghLogin = await request(app).get('/auth/oauth/login/github');
    const ghTx = extractTxCookieAndState(ghLogin);
    const ghCancel = await request(app)
      .get(
        `/auth/oauth/callback/github?state=${ghTx.state}&error=access_denied`,
      )
      .set('Cookie', ghTx.txCookie);
    expect(ghCancel.status).toBe(302);
    expect(ghCancel.headers['location']).toContain('oauth_error=access_denied');

    // Token exchange itself returning access_denied is also a user
    // cancellation, not an upstream provider failure.
    const ghTokenLogin = await request(app).get('/auth/oauth/login/github');
    const ghTokenTx = extractTxCookieAndState(ghTokenLogin);
    const ghTokenCancel = await request(app)
      .get(
        `/auth/oauth/callback/github?state=${ghTokenTx.state}&code=denied-code`,
      )
      .set('Cookie', ghTokenTx.txCookie);
    expect(ghTokenCancel.status).toBe(302);
    expect(ghTokenCancel.headers['location']).toContain(
      'oauth_error=access_denied',
    );

    const wxLogin = await request(app).get('/auth/oauth/login/wechat');
    const wxTx = extractTxCookieAndState(wxLogin);
    const wxCancel = await request(app)
      .get(`/auth/oauth/callback/wechat?state=${wxTx.state}`)
      .set('Cookie', wxTx.txCookie);
    expect(wxCancel.status).toBe(302);
    expect(wxCancel.headers['location']).toContain('oauth_error=access_denied');

    expect(runtime.alertMonitor.getSnapshot().alerts).toEqual([]);
    expect(
      records.filter((r) => r.context?.['event'] === 'oauth.login.cancelled'),
    ).toHaveLength(3);
    expect(records.filter((r) => r.level === 'warn')).toEqual([]);
  });

  it('detects callback probe spikes and primary-only auth rejection spikes while isolating non-primary listeners', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '42',
      login: 'alice',
    });
    providerClose = fakeProvider.close;
    const { app, runtime, setListenerKind } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
    });

    // Rejections on non-primary listeners must never count toward OAuth alerts.
    setListenerKind('local-control');
    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD + 5; i += 1) {
      const res = await request(app).get('/protected');
      expect(res.status).toBe(401);
    }
    expect(runtime.alertMonitor.getSnapshot().alerts).toEqual([]);

    // Unknown provider / invalid_state probes on primary listener trigger at threshold.
    setListenerKind('primary');
    for (let i = 0; i < OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD; i += 1) {
      const res = await request(app).get('/auth/oauth/login/attacker-probe');
      expect(res.status).toBe(404);
    }
    const probeAlerts = runtime.alertMonitor.getSnapshot().alerts;
    expect(probeAlerts).toHaveLength(1);
    expect(probeAlerts[0]!.code).toBe('oauth_probe_spike');
    expect(probeAlerts[0]!.message).not.toContain('attacker-probe');

    runtime.alertMonitor.acknowledge('oauth_probe_spike');
    expect(runtime.alertMonitor.getSnapshot().alerts).toEqual([]);

    // Primary-listener 401 rejections trigger oauth_probe_spike at threshold.
    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD; i += 1) {
      const res = await request(app).get('/protected');
      expect(res.status).toBe(401);
    }
    const authAlerts = runtime.alertMonitor.getSnapshot().alerts;
    expect(authAlerts).toHaveLength(1);
    expect(authAlerts[0]!.code).toBe('oauth_probe_spike');
    expect(authAlerts[0]!.message).toContain('rejected primary auth');
  });

  it('raises oauth_session_evicted on maxSessions LRU eviction and revoke disconnect failure', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '42',
      login: 'alice',
    });
    providerClose = fakeProvider.close;
    const { runtime, records } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
      maxSessions: 1,
    });

    const first = runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });
    expect(runtime.alertMonitor.getSnapshot().alerts).toEqual([]);

    // Creating a second session with maxSessions=1 evicts the first.
    const second = runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });
    expect(second.session.id).not.toBe(first.session.id);
    expect(runtime.alertMonitor.getSnapshot().alerts).toHaveLength(1);
    expect(runtime.alertMonitor.getSnapshot().alerts[0]!.code).toBe(
      'oauth_session_evicted',
    );
    expect(
      records.some(
        (r) =>
          r.level === 'warn' &&
          r.context?.['event'] === 'oauth.session.evicted',
      ),
    ).toBe(true);

    runtime.alertMonitor.acknowledge();

    // Failing disconnect listeners on revoke count one anomaly per session
    // even when both a WS and an SSE listener throw.
    runtime.sessionStore.registerSessionConnection(second.session.id, () => {
      throw new Error('simulated ws teardown error');
    });
    runtime.sessionStore.registerSessionConnection(second.session.id, () => {
      throw new Error('simulated sse teardown error');
    });
    runtime.sessionStore.revokeById(second.session.id);
    const alertsAfterRevoke = runtime.alertMonitor.getSnapshot().alerts;
    expect(alertsAfterRevoke).toHaveLength(1);
    expect(alertsAfterRevoke[0]!.code).toBe('oauth_session_evicted');
    expect(alertsAfterRevoke[0]!.count).toBe(1);
    expect(
      records.filter(
        (r) =>
          r.context?.['event'] === 'oauth.session.revoke_disconnect_failed',
      ),
    ).toHaveLength(1);
  });

  it('counts a single oauth_session_evicted event when an evicted session has a failing revoke listener', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '42',
      login: 'alice',
    });
    providerClose = fakeProvider.close;
    const { runtime, records } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
      maxSessions: 1,
    });

    const first = runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });
    runtime.sessionStore.registerSessionConnection(first.session.id, () => {
      throw new Error('simulated eviction teardown error');
    });

    runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });

    const alerts = runtime.alertMonitor.getSnapshot().alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.code).toBe('oauth_session_evicted');
    expect(alerts[0]!.count).toBe(1);
    expect(
      records.filter((r) => r.context?.['event'] === 'oauth.session.evicted'),
    ).toHaveLength(1);
    expect(
      records.filter(
        (r) =>
          r.context?.['event'] === 'oauth.session.revoke_disconnect_failed',
      ),
    ).toHaveLength(1);
  });

  it('enforces auth, CSRF, primary-listener scope, and body validation on POST /auth/oauth/alerts/ack', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '42',
      login: 'alice',
    });
    providerClose = fakeProvider.close;
    const { app, runtime, setListenerKind } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
    });

    const { cookieValue } = runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });
    const cookie = `qwen_session=${cookieValue}`;

    // Unauthenticated -> 401
    expect(
      (await request(app).post(OAUTH_ALERTS_ACK_PATH).send({})).status,
    ).toBe(401);

    // Cross-site Origin with session cookie -> 403 CSRF
    expect(
      (
        await request(app)
          .post(OAUTH_ALERTS_ACK_PATH)
          .set('Cookie', cookie)
          .set('Origin', 'https://evil.example')
          .send({})
      ).status,
    ).toBe(403);

    // Unknown code -> 400
    const badCode = await request(app)
      .post(OAUTH_ALERTS_ACK_PATH)
      .set('Authorization', 'Bearer daemon-token')
      .send({ code: 'not_a_real_code' });
    expect(badCode.status).toBe(400);
    expect(badCode.body.code).toBe('invalid_alert_code');

    // Array body -> 400
    const badBody = await request(app)
      .post(OAUTH_ALERTS_ACK_PATH)
      .set('Authorization', 'Bearer daemon-token')
      .send(['oauth_unauthorized_attempt']);
    expect(badBody.status).toBe(400);

    // Non-primary listener -> 404
    setListenerKind('local-control');
    const nonPrimary = await request(app)
      .post(OAUTH_ALERTS_ACK_PATH)
      .set('Authorization', 'Bearer lan-pair-secret')
      .send({});
    expect(nonPrimary.status).toBe(404);
  });

  it('rejects unparsed and unknown acknowledgement inputs without clearing alerts', async () => {
    const { app, runtime } = mountOAuthApp({
      providerBaseUrl: 'http://127.0.0.1:4170',
    });
    runtime.alertMonitor.recordProviderError('github');
    runtime.alertMonitor.recordUnauthorizedAttempt('github');
    const before = runtime.alertMonitor.getSnapshot();
    const ack = () =>
      request(app)
        .post(OAUTH_ALERTS_ACK_PATH)
        .set('Authorization', 'Bearer daemon-token');
    const code = 'oauth_provider_error';
    await ack()
      .send({ codes: [code] })
      .expect(400);
    await ack().send({ code, extra: true }).expect(400);
    await ack().type('text').send(JSON.stringify({ code })).expect(415);
    await ack().type('form').send({ code }).expect(415);
    expect(runtime.alertMonitor.getSnapshot()).toEqual(before);

    await ack().expect(200);
    expect(runtime.alertMonitor.getSnapshot().alerts).toEqual([]);
  });

  it('advertises acknowledgement only on the primary listener while keeping global warnings', async () => {
    const { app, runtime, credentials, setListenerKind } = mountOAuthApp({
      providerBaseUrl: 'http://127.0.0.1:4170',
    });
    credentials.setRemoteToken('remote-token');
    runtime.alertMonitor.recordProviderError('github');
    registerDaemonStatusRoutes(app, {
      ...makeOptions(),
      workspaceRegistry: {
        list: () => [],
        listAll: () => [],
      } as unknown as WorkspaceRegistry,
      getAcpHandle: () => undefined,
      getRateLimiter: () => undefined,
      currentServeFeatures: () => [],
      getSupportedDeviceFlowProviders: () => [],
      oauthEnabled: true,
      getOAuthSecurityIssues: () => runtime.alertMonitor.toDaemonIssues(),
    });
    for (const [kind, token] of [
      ['primary', 'daemon-token'],
      ['local-control', 'lan-pair-secret'],
      ['remote-access', 'remote-token'],
    ] as const) {
      setListenerKind(kind);
      for (const detail of ['summary', 'full']) {
        const { body } = await request(app)
          .get(`/daemon/status?detail=${detail}`)
          .set('Authorization', `Bearer ${token}`)
          .expect(200);
        expect(body.issues).toContainEqual(
          expect.objectContaining({ code: 'oauth_provider_error' }),
        );
        expect(body.security.canAcknowledgeOAuthAlerts).toBe(
          kind === 'primary',
        );
      }
    }
  });

  it('surfaces OAuth security alerts through buildDaemonStatusResponse health and clears on ack', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '42',
      login: 'alice',
    });
    providerClose = fakeProvider.close;
    const { runtime } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
    });

    const baseStatusInput = {
      ...makeOptions(),
      oauthEnabled: true,
      getOAuthSecurityIssues: () => runtime.alertMonitor.toDaemonIssues(),
    };

    const healthy = await buildDaemonStatusResponse('health', baseStatusInput);
    expect(healthy.status).toBe('ok');
    expect(healthy.issues).toEqual([]);

    runtime.alertMonitor.recordUnauthorizedAttempt('github');
    const warned = await buildDaemonStatusResponse('health', baseStatusInput);
    expect(warned.status).toBe('warning');
    expect(warned.issues).toEqual([
      expect.objectContaining({
        code: 'oauth_unauthorized_attempt',
        severity: 'warning',
      }),
    ]);

    runtime.alertMonitor.acknowledge('oauth_unauthorized_attempt');
    const cleared = await buildDaemonStatusResponse('health', baseStatusInput);
    expect(cleared.status).toBe('ok');
    expect(cleared.issues).toEqual([]);
  });

  it('excludes GET/HEAD /health liveness probes from primary auth-rejection counting', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '42',
      login: 'alice',
    });
    providerClose = fakeProvider.close;
    const { app, runtime } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
    });

    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD + 2; i += 1) {
      expect((await request(app).get('/health')).status).toBe(401);
    }
    for (let i = 0; i < 5; i += 1) {
      expect((await request(app).head('/health')).status).toBe(401);
    }
    expect(runtime.alertMonitor.getSnapshot().alerts).toEqual([]);

    // Non-health unauthenticated 401s on the primary listener still count
    // and trigger at the exact threshold.
    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD; i += 1) {
      expect((await request(app).get('/protected')).status).toBe(401);
    }
    const alerts = runtime.alertMonitor.getSnapshot().alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.code).toBe('oauth_probe_spike');
    expect(alerts[0]!.count).toBe(OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD);
  });

  it('counts disallowed bearer, non-Bearer scheme, and wrong-bearer rejections toward oauth_probe_spike', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '42',
      login: 'alice',
    });
    providerClose = fakeProvider.close;

    // allowBearer=false rejects presented bearer credentials.
    const noBearer = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
      allowBearer: false,
    });
    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD; i += 1) {
      const res = await request(noBearer.app)
        .get('/protected')
        .set('Authorization', 'Bearer daemon-token');
      expect(res.status).toBe(401);
    }
    expect(noBearer.runtime.alertMonitor.getSnapshot().alerts).toHaveLength(1);
    expect(noBearer.runtime.alertMonitor.getSnapshot().alerts[0]).toMatchObject(
      {
        code: 'oauth_probe_spike',
        count: OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD,
      },
    );

    // Non-Bearer authorization schemes are rejected and counted.
    const nonBearerScheme = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
    });
    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD; i += 1) {
      const res = await request(nonBearerScheme.app)
        .get('/protected')
        .set('Authorization', 'Basic dXNlcjpwYXNz');
      expect(res.status).toBe(401);
    }
    expect(
      nonBearerScheme.runtime.alertMonitor.getSnapshot().alerts,
    ).toHaveLength(1);
    expect(
      nonBearerScheme.runtime.alertMonitor.getSnapshot().alerts[0],
    ).toMatchObject({
      code: 'oauth_probe_spike',
      count: OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD,
    });

    // Wrong bearer credentials are rejected and counted.
    const wrongBearer = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
    });
    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD; i += 1) {
      const res = await request(wrongBearer.app)
        .get('/protected')
        .set('Authorization', 'Bearer wrong-token');
      expect(res.status).toBe(401);
    }
    expect(wrongBearer.runtime.alertMonitor.getSnapshot().alerts).toHaveLength(
      1,
    );
    expect(
      wrongBearer.runtime.alertMonitor.getSnapshot().alerts[0],
    ).toMatchObject({
      code: 'oauth_probe_spike',
      count: OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD,
    });
  });

  it('sanitizes untrusted OAuth error text before logging while keeping rejected identity details host-log only', async () => {
    const fakeProvider = await startFakeGitHubProvider({
      subject: '999999',
      login: 'evil\n2026-01-01T00:00:00.000Z [WARN] [DAEMON] forged\tlogin',
    });
    providerClose = fakeProvider.close;
    const { app, runtime, records } = mountOAuthApp({
      providerBaseUrl: fakeProvider.baseUrl,
    });

    // Untrusted callback error query parameter containing CR/LF, Unicode
    // line/bidi controls, C1 controls, and excess length.
    const login1 = await request(app).get('/auth/oauth/login/github');
    const tx1 = extractTxCookieAndState(login1);
    const rawError = `bad\nforged-line\r\u2028\u202e\u009b${'x'.repeat(400)}`;
    const cb1 = await request(app)
      .get(
        `/auth/oauth/callback/github?state=${tx1.state}&error=${encodeURIComponent(rawError)}`,
      )
      .set('Cookie', tx1.txCookie);
    expect(cb1.status).toBe(302);

    // Provider rejection message carrying a caller-controlled login with CR/LF.
    const login2 = await request(app).get('/auth/oauth/login/github');
    const tx2 = extractTxCookieAndState(login2);
    const cb2 = await request(app)
      .get(`/auth/oauth/callback/github?state=${tx2.state}&code=denied-code`)
      .set('Cookie', tx2.txCookie);
    expect(cb2.status).toBe(302);
    expect(cb2.headers['location']).toContain('oauth_error=not_authorized');

    // Login-initiation failure path sanitizes thrown provider error messages.
    vi.spyOn(
      runtime.providerClient,
      'buildAuthorizationUrl',
    ).mockRejectedValueOnce(
      new Error(`discovery\r\nforged\u2028\u202e${'y'.repeat(400)}`),
    );
    const initFailed = await request(app).get('/auth/oauth/login/github');
    expect(initFailed.status).toBe(302);
    expect(initFailed.headers['location']).toContain(
      'oauth_error=provider_error',
    );

    const failedLogs = records.filter(
      (r) => r.context?.['event'] === 'oauth.login.failed',
    );
    expect(failedLogs.length).toBeGreaterThanOrEqual(3);
    for (const record of failedLogs) {
      expect(record.message).not.toMatch(/[\r\n\u2028\u2029\u202e\u009b]/);
      expect(record.message.length).toBeLessThan(400);
    }
    expect(failedLogs.some((r) => r.message.includes('bad forged-line'))).toBe(
      true,
    );
    expect(
      failedLogs.some(
        (r) =>
          r.message.includes('OAuth login initiation failed') &&
          r.message.includes('discovery'),
      ),
    ).toBe(true);
    const identityLog = failedLogs.find((r) =>
      r.message.includes('not_authorized'),
    );
    expect(identityLog?.message).toContain('evil 2026-01-01T00:00:00.000Z');
    expect(identityLog?.message).not.toContain('forged\tlogin');

    // Rejected identity details never surface in alert/session API payloads.
    const sessionRes = await request(app)
      .get(OAUTH_SESSION_PATH)
      .set('Authorization', 'Bearer daemon-token');
    expect(sessionRes.status).toBe(200);
    expect(JSON.stringify(sessionRes.body.alerts)).not.toContain('999999');
    expect(JSON.stringify(sessionRes.body.alerts)).not.toContain('evil');
    expect(runtime.alertMonitor.getSnapshot().alerts[0]?.code).toBe(
      'oauth_unauthorized_attempt',
    );
  });
});
