/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountAcpHttp } from '../acp-http/index.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { tagListener } from '../local-control/listener-identity.js';
import { createOAuthTestFixture } from './revoke-disconnect.test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function sendUpgradeRequest(
  port: number,
  headers: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        [
          'GET /acp HTTP/1.1',
          ...Object.entries(headers).map(
            ([name, value]) => `${name}: ${value}`,
          ),
          '',
          '',
        ].join('\r\n'),
      );
    });
    let buffer = '';
    let settled = false;
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(status);
    };
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lineEnd = buffer.indexOf('\r\n');
      if (lineEnd < 0) return;
      const statusLine = buffer.slice(0, lineEnd);
      const match = /^HTTP\/1\.1 (\d{3})\b/.exec(statusLine);
      if (!match) {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`Unexpected status line: ${statusLine}`));
        }
        return;
      }
      finish(Number(match[1]));
    });
    socket.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    socket.setTimeout(5_000, () => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('Timed out waiting for WS upgrade response'));
      }
    });
  });
}

function webSocketHeaders(
  host: string,
  origin?: string,
): Record<string, string> {
  return {
    Host: host,
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
    'Sec-WebSocket-Version': '13',
    ...(origin ? { Origin: origin } : {}),
  };
}

describe('remote OAuth WS upgrade auth-rejection counting', () => {
  it('counts every host, origin, and auth rejection branch toward oauth_probe_spike', async () => {
    const app = express();
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const warn = vi.fn();
    const fixture = createOAuthTestFixture(origin, 'static-bearer', {
      warn,
    } as unknown as DaemonLogger);

    const recordRejectionSpy = vi.spyOn(
      fixture.credentials,
      'recordAuthRejection',
    );
    const handle = mountAcpHttp(
      app,
      {
        getSession: () => undefined,
        listSessions: () => [],
      } as never,
      {
        enabled: true,
        hostname: '127.0.0.1',
        boundWorkspace: '/tmp/ws-alerts',
        token: 'static-bearer',
        credentials: fixture.credentials,
        workspace: {} as never,
        requestedSessionIdAdmission: {} as never,
        workspaceRememberLane: { dispose: () => {} } as never,
      },
    );
    expect(handle).toBeDefined();
    handle!.attachServer(server);
    cleanups.push(async () => {
      handle!.dispose();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // 1. Primary loopback host-not-allowed.
    expect(
      await sendUpgradeRequest(port, webSocketHeaders('evil.example:80')),
    ).toBe(403);
    expect(recordRejectionSpy).toHaveBeenCalledTimes(1);

    // 2. Origin-not-allowed (CSWSH defence).
    expect(
      await sendUpgradeRequest(
        port,
        webSocketHeaders(`127.0.0.1:${port}`, 'http://evil.example'),
      ),
    ).toBe(403);
    expect(recordRejectionSpy).toHaveBeenCalledTimes(2);

    // 3. Invalid Origin that fails URL parsing.
    expect(
      await sendUpgradeRequest(
        port,
        webSocketHeaders(`127.0.0.1:${port}`, 'http://[::1'),
      ),
    ).toBe(403);
    expect(recordRejectionSpy).toHaveBeenCalledTimes(3);

    // 4. Missing / mismatched credentials.
    expect(
      await sendUpgradeRequest(port, webSocketHeaders(`127.0.0.1:${port}`)),
    ).toBe(401);
    expect(recordRejectionSpy).toHaveBeenCalledTimes(4);

    // 5. Non-primary listener host-not-allowed.
    const lanServer = http.createServer(app);
    tagListener(lanServer, {
      kind: 'local-control',
      authority: '192.168.1.5:4171',
      origin: 'http://192.168.1.5:4171',
    });
    await new Promise<void>((resolve) =>
      lanServer.listen(0, '127.0.0.1', resolve),
    );
    const lanPort = (lanServer.address() as AddressInfo).port;
    handle!.attachServer(lanServer);
    cleanups.push(async () => {
      handle!.detachServer(lanServer);
      lanServer.closeAllConnections?.();
      await new Promise<void>((resolve) => lanServer.close(() => resolve()));
    });
    expect(
      await sendUpgradeRequest(
        lanPort,
        webSocketHeaders('evil.example', 'http://192.168.1.5:4171'),
      ),
    ).toBe(403);
    expect(recordRejectionSpy).toHaveBeenCalledTimes(5);
    expect(
      recordRejectionSpy.mock.calls.map(([identity]) => identity.kind),
    ).toEqual(['primary', 'primary', 'primary', 'primary', 'local-control']);

    // A burst of rejected WS upgrades crosses the primary-listener threshold:
    // 4 primary rejections above + 16 more = 20.
    for (let i = 0; i < 16; i += 1) {
      expect(warn).not.toHaveBeenCalled();
      expect(
        await sendUpgradeRequest(
          port,
          webSocketHeaders(`127.0.0.1:${port}`, 'http://evil.example'),
        ),
      ).toBe(403);
    }
    const alerts = fixture.runtime.alertMonitor.getSnapshot().alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.code).toBe('oauth_probe_spike');
    expect(alerts[0]!.count).toBe(20);
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      event: 'oauth.probe_spike',
      count: 20,
      windowMs: 900_000,
    });
    for (let i = 0; i < 600; i++) {
      fixture.credentials.recordAuthRejection({ kind: 'primary' });
    }
    expect(warn).toHaveBeenCalledTimes(1);
    const flooded = fixture.runtime.alertMonitor.getSnapshot().alerts;
    expect(flooded).toHaveLength(1);
    expect(flooded[0]).toMatchObject({
      code: 'oauth_probe_spike',
      count: 512,
      capped: true,
    });
    expect(flooded[0]!.message).toContain('512+');
    fixture.runtime.alertMonitor.acknowledge('oauth_probe_spike');
    for (let i = 0; i < 20; i++) {
      fixture.credentials.recordAuthRejection({ kind: 'primary' });
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
