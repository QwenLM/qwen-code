/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  baseOpts,
  createServeApp,
  expectFixtureIntervalsReleased,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
} from './__tests__/server-test-fixture.js';
import { FakeLiveHostSocket } from './__tests__/fake-live-host-socket.js';
import { SessionBusyError } from './acp-session-bridge.js';
import { ConversationWorkspace } from './conversations/conversation-workspace.js';
import type { LiveHostCoordinator } from './live/live-host-coordinator.js';
import { createSingleWorkspaceRegistry } from './workspace-registry.js';

async function seedSession(
  workspaceDir: string,
  sessionId: string,
  parentSessionId?: string,
): Promise<string> {
  const service = new SessionService(workspaceDir);
  const dir = service.getChatsDirForArchiveState('active');
  await fsp.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const records: string[] = [];
  if (parentSessionId) {
    records.push(
      JSON.stringify({
        uuid: `sys-${sessionId}`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-22T00:00:00.000Z',
        type: 'system',
        subtype: 'parent_session',
        cwd: workspaceDir,
        version: '0.31.0',
        systemPayload: { parentSessionId },
      }),
    );
  }
  records.push(
    JSON.stringify({
      uuid: `msg-${sessionId}`,
      parentUuid: parentSessionId ? `sys-${sessionId}` : null,
      sessionId,
      timestamp: '2026-12-22T00:00:01.000Z',
      type: 'user',
      cwd: workspaceDir,
      version: '0.31.0',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }),
  );
  await fsp.writeFile(filePath, `${records.join('\n')}\n`, 'utf8');
  return filePath;
}

async function deleteViaAcp(
  app: ReturnType<typeof createServeApp>,
  parentId: string,
  includeChildren: boolean | string,
): Promise<unknown> {
  const host = `127.0.0.1:${baseOpts.port}`;
  const init = await request(app)
    .post('/acp')
    .set('Host', host)
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1 },
    })
    .expect(200);
  const connId = init.headers['acp-connection-id'] as string;
  expect(connId).toBeTruthy();
  await request(app)
    .post('/acp')
    .set('Host', host)
    .set('Acp-Connection-Id', connId)
    .send({
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/sessions/delete',
      params: { sessionIds: [parentId], includeChildren },
    })
    .expect(202);

  // The POST only acknowledges receipt; the JSON-RPC reply is buffered for SSE.
  const reply = await request(app)
    .get('/acp')
    .set('Host', host)
    .set('Acp-Connection-Id', connId)
    .set('Accept', 'text/event-stream')
    .timeout(5000)
    .buffer(true)
    .parse((response, callback) => {
      const input = response.setEncoding('utf8');
      const lines = createInterface({ input });
      lines.on('line', (line) => {
        if (!line.startsWith('data: ')) return;
        callback(null, line.slice('data: '.length));
        input.destroy();
      });
    })
    .expect(200);
  const frame: unknown = JSON.parse(reply.body);
  expect(frame).toMatchObject({ jsonrpc: '2.0', id: 2 });
  return frame;
}

describe('POST /sessions/delete includeChildren', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  beforeEach(async () => {
    runtimeDir = realpathSync(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-route-del-rt-')),
    );
    workspaceDir = realpathSync(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-route-del-ws-')),
    );
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    expectFixtureIntervalsReleased();
    await fsp.rm(runtimeDir, { recursive: true, force: true });
    await fsp.rm(workspaceDir, { recursive: true, force: true });
  });

  it('rejects non-boolean includeChildren with 400 invalid_request', async () => {
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge: fakeBridge(), boundWorkspace: workspaceDir },
    );
    const res = await request(app)
      .post('/sessions/delete')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        sessionIds: ['550e8400-e29b-41d4-a716-446655440001'],
        includeChildren: 'yes',
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
  });

  it('deletes idle descendants and skips active descendants when includeChildren is true', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440101';
    const idleChildId = '550e8400-e29b-41d4-a716-446655440102';
    const busyChildId = '550e8400-e29b-41d4-a716-446655440103';

    await seedSession(workspaceDir, parentId);
    await seedSession(workspaceDir, idleChildId, parentId);
    await seedSession(workspaceDir, busyChildId, parentId);

    const bridge = fakeBridge({
      closeImpl: async (sessionId, _ctx, opts) => {
        if (sessionId === busyChildId && opts?.requireIdle) {
          throw new SessionBusyError(sessionId);
        }
      },
    });
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge, boundWorkspace: workspaceDir },
    );

    const res = await request(app)
      .post('/sessions/delete')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        sessionIds: [parentId],
        includeChildren: true,
      });

    expect(res.status).toBe(200);
    expect(new Set(res.body.removed)).toEqual(new Set([parentId, idleChildId]));
    expect(res.body.errors).toEqual([
      {
        sessionId: busyChildId,
        error: expect.stringContaining(busyChildId),
      },
    ]);
  });

  it('advertises session_delete_include_children in /capabilities', async () => {
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge: fakeBridge(), boundWorkspace: workspaceDir },
    );
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body.features).toContain('session_delete_include_children');
  });

  it('supports includeChildren on POST /workspaces/:workspace/sessions/delete and rejects non-boolean values', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440201';
    const childId = '550e8400-e29b-41d4-a716-446655440202';
    await seedSession(workspaceDir, parentId);
    await seedSession(workspaceDir, childId, parentId);

    const bridge = fakeBridge();
    const registry = createSingleWorkspaceRegistry(
      makeWorkspaceRuntimeForTest({
        workspaceId: 'ws-main',
        workspaceCwd: workspaceDir,
        primary: true,
        trusted: true,
        bridge,
      }),
    );
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge, boundWorkspace: workspaceDir, workspaceRegistry: registry },
    );

    const badRes = await request(app)
      .post('/workspaces/ws-main/sessions/delete')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ sessionIds: [parentId], includeChildren: 1 });
    expect(badRes.status).toBe(400);
    expect(badRes.body.code).toBe('invalid_request');

    const okRes = await request(app)
      .post('/workspaces/ws-main/sessions/delete')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ sessionIds: [parentId], includeChildren: true });
    expect(okRes.status).toBe(200);
    expect(new Set(okRes.body.removed)).toEqual(new Set([parentId, childId]));
  });

  it('handles includeChildren on ACP-HTTP _qwen/sessions/delete and rejects non-boolean values', async () => {
    const parentId = '550e8400-e29b-41d4-a716-446655440301';
    const childId = '550e8400-e29b-41d4-a716-446655440302';
    const parentFile = await seedSession(workspaceDir, parentId);
    const childFile = await seedSession(workspaceDir, childId, parentId);
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge: fakeBridge(), boundWorkspace: workspaceDir },
    );

    await expect(deleteViaAcp(app, parentId, 'nope')).resolves.toMatchObject({
      error: {
        code: -32602,
        message: expect.stringContaining('includeChildren'),
      },
    });
    await expect(fsp.access(parentFile)).resolves.toBeUndefined();
    await expect(fsp.access(childFile)).resolves.toBeUndefined();

    await expect(deleteViaAcp(app, parentId, true)).resolves.toMatchObject({
      result: {
        removed: expect.arrayContaining([parentId, childId]),
        errors: [],
      },
    });
    await expect(fsp.access(parentFile)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.access(childFile)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each(['HTTP', 'ACP-HTTP'])(
    '%s deletes the parent but preserves an active Live Voice child with includeChildren',
    async (transport) => {
      const parentId = '550e8400-e29b-41d4-a716-446655440401';
      const childId = '550e8400-e29b-41d4-a716-446655440402';
      const parentFile = await seedSession(workspaceDir, parentId);
      const childFile = await seedSession(workspaceDir, childId, parentId);
      const transcript = await fsp.readFile(childFile, 'utf8');
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: workspaceDir },
        undefined,
        {
          bridge,
          boundWorkspace: workspaceDir,
          liveConversationWorkspace: new ConversationWorkspace({
            rootPath: path.join(runtimeDir, 'conversations'),
          }),
        },
      );
      const live = app.locals['liveCoordinator'] as LiveHostCoordinator;
      // Register a real call and worker without opening a provider connection.
      live.setHandlers({});
      live.setProviderReachability({ state: 'ready' });
      live.setAppshotReadiness({ state: 'ready' });
      const socket = new FakeLiveHostSocket();
      live.attachHost(socket as unknown as WebSocket, live.daemonInstanceNonce);
      socket.hello('host_live_delete_children_nonce');
      const { epoch } = live.start('new');
      live.setWorkers(epoch, [
        { workspaceCwd: workspaceDir, sessionId: childId },
      ]);
      expect(live.isActiveSession(childId)).toBe(true);

      if (transport === 'HTTP') {
        await request(app)
          .post('/sessions/delete')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds: [childId.toUpperCase()] })
          .expect(409);
      } else {
        await expect(
          deleteViaAcp(app, childId.toUpperCase(), false),
        ).resolves.toMatchObject({
          error: {
            data: {
              errorKind: 'live_session_active',
              httpStatus: 409,
              sessionId: childId,
            },
          },
        });
      }
      const expected = {
        removed: [parentId],
        errors: [
          { sessionId: childId, error: expect.stringContaining('Live Voice') },
        ],
      };
      if (transport === 'HTTP') {
        const res = await request(app)
          .post('/sessions/delete')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds: [parentId], includeChildren: true })
          .expect(200);
        expect(res.body).toMatchObject(expected);
      } else {
        await expect(deleteViaAcp(app, parentId, true)).resolves.toMatchObject({
          result: expected,
        });
      }
      expect(bridge.closeCalls.map((call) => call.sessionId)).toEqual([
        parentId,
      ]);
      await expect(fsp.access(parentFile)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(fsp.readFile(childFile, 'utf8')).resolves.toBe(transcript);
    },
  );
});
