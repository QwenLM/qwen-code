/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { mountAcpHttp } from '../acp-http/index.js';
import { parseAllowOriginPatterns } from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import { resolveRemoteOAuthConfig } from './config.js';
import { createRemoteOAuthRuntime } from './routes.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function attemptWsUpgrade(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; upgraded: boolean }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      ws.close();
      resolve({ status: 101, upgraded: true });
    });
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      resolve({ status: res.statusCode ?? 0, upgraded: false });
    });
    ws.once('error', () => {
      if (settled) return;
      settled = true;
      resolve({ status: 0, upgraded: false });
    });
  });
}

describe('WebSocket upgrade authentication with OAuth session cookies', () => {
  it('accepts same-origin OAuth cookie upgrades, blocks CSWSH/missing-Origin, and respects allowBearer=false', async () => {
    const app = express();
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const directOrigin = `http://127.0.0.1:${port}`;
    const publicOrigin = 'https://daemon.example.com';

    const config = resolveRemoteOAuthConfig({
      enabled: true,
      publicOrigin,
      allowBearer: false,
      persistSessions: false,
      providers: [
        {
          id: 'github',
          type: 'github',
          clientId: 'cid',
          clientSecret: 'csec',
          allowedSubjects: ['424242'],
        },
      ],
    })!;
    const runtime = createRemoteOAuthRuntime({ config });
    const credentials = new CredentialStore(
      'static-bearer',
      runtime.authenticator,
    );
    const { cookieValue } = runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });

    const handle = mountAcpHttp(
      app,
      {
        getSession: () => undefined,
        listSessions: () => [],
      } as never,
      {
        hostname: '127.0.0.1',
        boundWorkspace: '/tmp/ws',
        token: 'static-bearer',
        credentials,
        allowedOrigins: parseAllowOriginPatterns([
          'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        ]),
        workspace: {} as never,
        requestedSessionIdAdmission: {} as never,
        workspaceRememberLane: { dispose: () => {} } as never,
      },
    );
    expect(handle).toBeDefined();
    handle!.attachServer(server);
    cleanups.push(async () => {
      handle!.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const wsUrl = `ws://127.0.0.1:${port}/acp`;

    // 1. Exact OAuth publicOrigin + valid session cookie -> 101 upgrade.
    const okPublicOrigin = await attemptWsUpgrade(wsUrl, {
      Origin: publicOrigin,
      Cookie: `__Host-qwen_session=${cookieValue}`,
    });
    expect(okPublicOrigin).toEqual({ status: 101, upgraded: true });

    // 2. Same direct loopback origin + valid session cookie -> 101 upgrade.
    const okDirectOrigin = await attemptWsUpgrade(wsUrl, {
      Origin: directOrigin,
      Cookie: `__Host-qwen_session=${cookieValue}`,
    });
    expect(okDirectOrigin).toEqual({ status: 101, upgraded: true });

    // 3. CSWSH defense: cross-origin allowlisted extension MUST NOT authenticate via cookie!
    const crossOriginExtension = await attemptWsUpgrade(wsUrl, {
      Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
      Cookie: `__Host-qwen_session=${cookieValue}`,
    });
    expect(crossOriginExtension).toEqual({ status: 401, upgraded: false });

    // 4. CSWSH defense: evil third-party Origin rejected with 403.
    const evilOrigin = await attemptWsUpgrade(wsUrl, {
      Origin: 'https://evil.example',
      Cookie: `__Host-qwen_session=${cookieValue}`,
    });
    expect(evilOrigin).toEqual({ status: 403, upgraded: false });

    // 5. Missing Origin header + cookie -> rejected with 401 (browsers always send Origin).
    const missingOrigin = await attemptWsUpgrade(wsUrl, {
      Cookie: `__Host-qwen_session=${cookieValue}`,
    });
    expect(missingOrigin).toEqual({ status: 401, upgraded: false });

    // 6. allowBearer=false rejects static bearer token on WS upgrade.
    const rejectedBearer = await attemptWsUpgrade(wsUrl, {
      Origin: publicOrigin,
      Authorization: 'Bearer static-bearer',
    });
    expect(rejectedBearer).toEqual({ status: 401, upgraded: false });
  });
});
