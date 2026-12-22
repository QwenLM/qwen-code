/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { SessionBusyError } from './acp-session-bridge.js';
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
    await seedSession(workspaceDir, parentId);
    await seedSession(workspaceDir, childId, parentId);

    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge: fakeBridge(), boundWorkspace: workspaceDir },
    );
    const host = `127.0.0.1:${baseOpts.port}`;
    const initRes = await request(app)
      .post('/acp')
      .set('Host', host)
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1 },
      });
    expect(initRes.status).toBe(200);
    const connId = initRes.headers['acp-connection-id'] as string;
    expect(connId).toBeTruthy();

    const badRes = await request(app)
      .post('/acp')
      .set('Host', host)
      .set('Acp-Connection-Id', connId)
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: '_qwen/sessions/delete',
        params: { sessionIds: [parentId], includeChildren: 'nope' },
      });
    expect(badRes.status).toBe(202);

    const service = new SessionService(workspaceDir);
    const parentFile = path.join(
      service.getChatsDirForArchiveState('active'),
      `${parentId}.jsonl`,
    );
    const childFile = path.join(
      service.getChatsDirForArchiveState('active'),
      `${childId}.jsonl`,
    );
    // Non-boolean includeChildren must reject without deleting either session.
    await new Promise((r) => setTimeout(r, 40));
    await expect(fsp.access(parentFile)).resolves.toBeUndefined();
    await expect(fsp.access(childFile)).resolves.toBeUndefined();

    const okRes = await request(app)
      .post('/acp')
      .set('Host', host)
      .set('Acp-Connection-Id', connId)
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: '_qwen/sessions/delete',
        params: { sessionIds: [parentId], includeChildren: true },
      });
    expect(okRes.status).toBe(202);

    await vi.waitFor(async () => {
      await expect(fsp.access(parentFile)).rejects.toThrow();
      await expect(fsp.access(childFile)).rejects.toThrow();
    });
  });
});
