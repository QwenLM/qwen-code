/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type Application, type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bearerAuth } from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import {
  createRemoteOAuthRuntime,
  type RemoteOAuthRuntime,
} from '../remote-oauth/routes.js';
import { resolveRemoteOAuthConfig } from '../remote-oauth/config.js';
import {
  mountAuthGateAndHealth,
  mountPreAuthHealthRoute,
  type MountHealthRoutesHandle,
} from './auth-mount.js';

const healthRoutes: MountHealthRoutesHandle = {
  exposeHealthPreAuth: true,
  register(app: Application) {
    app.get('/health', (_req, res) => {
      res.json({ ok: true });
    });
  },
};

function makeRuntime(allowBearer: boolean): RemoteOAuthRuntime {
  const config = resolveRemoteOAuthConfig({
    enabled: true,
    publicOrigin: 'http://127.0.0.1:4170',
    allowBearer,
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
  })!;
  return createRemoteOAuthRuntime({ config });
}

describe('mountAuthGateAndHealth', () => {
  it('mounts OAuth pre-auth routes before the auth gate and keeps /health protected when OAuth is enabled', async () => {
    const app = express();
    const runtime = makeRuntime(true);
    const credentials = new CredentialStore(
      'daemon-token',
      runtime.authenticator,
    );
    const authenticate = bearerAuth(credentials);

    const exposeHealthPreAuth = mountPreAuthHealthRoute(
      app,
      healthRoutes,
      authenticate,
      runtime,
    );
    expect(exposeHealthPreAuth).toBe(false);
    mountAuthGateAndHealth({
      app,
      webShellDir: undefined,
      credentials,
      hostname: '127.0.0.1',
      rateLimiter: undefined,
      remoteOAuth: runtime,
      daemonLog: undefined,
      authenticate,
      exposeHealthPreAuth,
      healthRoutes,
    });

    const configRes = await request(app).get('/auth/oauth/config');
    expect(configRes.status).toBe(200);
    expect(configRes.body.enabled).toBe(true);

    const unauthenticatedHealth = await request(app).get('/health');
    expect(unauthenticatedHealth.status).toBe(401);

    const authenticatedHealth = await request(app)
      .get('/health')
      .set('Authorization', 'Bearer daemon-token');
    expect(authenticatedHealth.status).toBe(200);
  });

  it('keeps the documented pre-auth /health path when OAuth is not configured', async () => {
    const app = express();
    const credentials = new CredentialStore('daemon-token');
    const authenticate = bearerAuth(credentials);
    const exposeHealthPreAuth = mountPreAuthHealthRoute(
      app,
      healthRoutes,
      authenticate,
      undefined,
    );
    expect(exposeHealthPreAuth).toBe(true);
    mountAuthGateAndHealth({
      app,
      webShellDir: undefined,
      credentials,
      hostname: '127.0.0.1',
      rateLimiter: undefined,
      remoteOAuth: undefined,
      daemonLog: undefined,
      authenticate,
      exposeHealthPreAuth,
      healthRoutes,
    });

    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
  });

  it.each([
    [false, 404],
    [true, 401],
  ])(
    'gates Web Shell pairing exchange when allowBearer is %s but keeps device management mounted',
    async (allowBearer, expectedExchangeStatus) => {
      const app = express();
      const runtime = makeRuntime(allowBearer);
      const credentials = new CredentialStore(
        'daemon-token',
        runtime.authenticator,
      );
      const passThrough: RequestHandler = (_req, _res, next) => next();
      mountAuthGateAndHealth({
        app,
        webShellDir: '/tmp/web-shell-fixture',
        credentials,
        hostname: '0.0.0.0',
        rateLimiter: undefined,
        remoteOAuth: runtime,
        daemonLog: undefined,
        authenticate: passThrough,
        exposeHealthPreAuth: false,
        healthRoutes,
      });

      const exchange = await request(app).post('/web-shell/pairing/exchange');
      expect(exchange.status).toBe(expectedExchangeStatus);

      const { cookieValue } = runtime.sessionStore.createSession({
        providerId: 'github',
        providerType: 'github',
        subject: '42',
        displayName: '@alice',
      });
      const cookie = `qwen_session=${cookieValue}`;
      const devices = await request(app)
        .get('/web-shell/devices')
        .set('Cookie', cookie);
      expect(devices.status).toBe(200);
      expect(devices.body).toEqual({ devices: [] });

      const pairing = await request(app)
        .post('/web-shell/pairing')
        .set('Cookie', cookie)
        .set('Origin', 'http://127.0.0.1:4170')
        .send({});
      expect(pairing.status).toBe(allowBearer ? 200 : 404);
    },
  );
});
