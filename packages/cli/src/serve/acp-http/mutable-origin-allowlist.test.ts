/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { WebSocket } from 'ws';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { MutableOriginAllowlist, parseAllowOriginPatterns } from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { mountAcpHttp } from './index.js';

const TEST_WORKSPACE = '/tmp/qwen-acp-ws-mutable-origin-test';

describe('mountAcpHttp WebSocket origin wall with MutableOriginAllowlist', () => {
  let server: Server | undefined;
  let port = 0;

  afterEach(async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) =>
      server ? server.close(() => resolve()) : resolve(),
    );
    server = undefined;
  });

  function wsConnectRaw(
    origin: string,
    token: string,
  ): Promise<{ code: number }> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, {
        headers: {
          Origin: origin,
          Authorization: `Bearer ${token}`,
        },
        handshakeTimeout: 2000,
      });
      ws.once('open', () => {
        ws.close();
        resolve({ code: 101 });
      });
      ws.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve({ code: res.statusCode ?? 0 });
      });
      ws.once('error', () => {
        // unexpected-response already resolves the handshake status.
      });
    });
  }

  it('keeps * REST-only, rejects webSocket:false dynamic groups, and admits/revokes webSocket:true origins live', async () => {
    const token = 'ws-mutable-origin-secret';
    const allowlist = new MutableOriginAllowlist(
      parseAllowOriginPatterns(['*']),
    );
    const app = express();
    const archiveCoordinator = new SessionArchiveCoordinator();
    const bridge = {} as HttpAcpBridge;
    const handle = mountAcpHttp(app, bridge, {
      boundWorkspace: TEST_WORKSPACE,
      workspace: {} as DaemonWorkspaceService,
      enabled: true,
      token,
      credentials: new CredentialStore(token),
      allowedOrigins: allowlist,
      hostname: '0.0.0.0',
      workspaceRememberLane: new WorkspaceRememberTaskLane(bridge),
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge],
        getPersistenceTargets: () => [
          {
            workspaceCwd: TEST_WORKSPACE,
            runtimeBaseDir: Storage.getRuntimeBaseDir(),
          },
        ],
      }),
    });

    await new Promise<void>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => {
        port = (listening.address() as AddressInfo).port;
        handle?.attachServer(listening);
        server = listening;
        resolve();
      });
    });

    // 1. Base '*' must NOT admit arbitrary origins on the WS upgrade wall.
    expect(await wsConnectRaw('https://215.192.77.27:4170', token)).toEqual({
      code: 403,
    });

    // 2. REST-only dynamic group (default webSocket: false, e.g. local-control) stays rejected on WS.
    allowlist.add('local-control', 'https://lan-pair.example');
    expect(await wsConnectRaw('https://lan-pair.example', token)).toEqual({
      code: 403,
    });

    // 3. Operator-approved primary origin with webSocket: true is admitted immediately without remounting.
    allowlist.set('primary-origins', ['https://215.192.77.27:4170'], {
      webSocket: true,
    });
    expect(await wsConnectRaw('https://215.192.77.27:4170', token)).toEqual({
      code: 101,
    });
    // Unapproved origins remain blocked.
    expect(await wsConnectRaw('https://unapproved.example', token)).toEqual({
      code: 403,
    });

    // 4. Clearing the group immediately revokes subsequent WS upgrades.
    allowlist.set('primary-origins', [], { webSocket: true });
    expect(await wsConnectRaw('https://215.192.77.27:4170', token)).toEqual({
      code: 403,
    });
  });
});
