/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  baseOpts,
  createServeApp,
  expectFixtureIntervalsReleased,
  fakeBridge,
  request,
} from './__tests__/server-test-fixture.js';
import { FakeLiveHostSocket } from './__tests__/fake-live-host-socket.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { LiveHostCoordinator } from './live/live-host-coordinator.js';

function sessionIdFor(index: number): string {
  return `550e8400-e29b-41d4-a716-${String(index + 1).padStart(12, '0')}`;
}

async function seedSession(
  workspaceDir: string,
  sessionId: string,
): Promise<string> {
  const service = new SessionService(workspaceDir);
  const dir = service.getChatsDirForArchiveState('active');
  await fsp.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  await fsp.writeFile(
    filePath,
    `${JSON.stringify({
      uuid: `msg-${sessionId}`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-24T00:00:01.000Z',
      type: 'user',
      cwd: workspaceDir,
      version: '0.31.0',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    })}\n`,
    'utf8',
  );
  return filePath;
}

describe('POST /sessions/archive queued Live Voice protection', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  beforeEach(async () => {
    runtimeDir = realpathSync(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-archive-live-queue-rt-')),
    );
    workspaceDir = realpathSync(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-archive-live-queue-ws-')),
    );
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    expectFixtureIntervalsReleased();
    await fsp.rm(runtimeDir, { recursive: true, force: true });
    await fsp.rm(workspaceDir, { recursive: true, force: true });
  });

  it.each(['HTTP', 'ACP-HTTP'])(
    '%s preserves a queued session that becomes an active Live Voice call before its turn',
    async (transport) => {
      const sessionIds = Array.from({ length: 5 }, (_, index) =>
        sessionIdFor(index),
      );
      const files = await Promise.all(
        sessionIds.map((sessionId) => seedSession(workspaceDir, sessionId)),
      );
      let releaseFirstFour!: () => void;
      const firstFourGate = new Promise<void>((resolve) => {
        releaseFirstFour = resolve;
      });
      const bridge = fakeBridge({
        closeImpl: async (sessionId: string) => {
          if (sessionIds.indexOf(sessionId) < 4) {
            await firstFourGate;
          }
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: workspaceDir },
        undefined,
        { bridge, boundWorkspace: workspaceDir },
      );
      const live = app.locals['liveCoordinator'] as LiveHostCoordinator;
      live.setHandlers({});
      live.setProviderReachability({ state: 'ready' });
      live.setAppshotReadiness({ state: 'ready' });
      const socket = new FakeLiveHostSocket();
      live.attachHost(socket as unknown as WebSocket, live.daemonInstanceNonce);
      socket.hello('host_archive_live_queue_nonce');

      const host = `127.0.0.1:${baseOpts.port}`;
      let responsePromise: Promise<{ status: number; body: unknown }>;
      let acpConnId: string | undefined;
      if (transport === 'HTTP') {
        responsePromise = request(app)
          .post('/sessions/archive')
          .set('Host', host)
          .send({ sessionIds })
          .then((response) => ({
            status: response.status,
            body: response.body,
          }));
      } else {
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
        acpConnId = init.headers['acp-connection-id'] as string;
        expect(acpConnId).toBeTruthy();
        await request(app)
          .post('/acp')
          .set('Host', host)
          .set('Acp-Connection-Id', acpConnId)
          .send({
            jsonrpc: '2.0',
            id: 2,
            method: '_qwen/sessions/archive',
            params: { sessionIds },
          })
          .expect(202);
        responsePromise = Promise.resolve({ status: 202, body: undefined });
      }

      await vi.waitFor(() => {
        expect(bridge.closeCalls).toHaveLength(4);
      });
      const { epoch } = live.start('new');
      expect(
        live.setWorkers(epoch, [
          { workspaceCwd: workspaceDir, sessionId: sessionIds[4]! },
        ]),
      ).toBe(true);
      expect(live.isActiveSession(sessionIds[4]!)).toBe(true);
      releaseFirstFour();

      let archived: string[];
      let errors: Array<{ sessionId: string; error: string }>;
      if (transport === 'HTTP') {
        const response = await responsePromise;
        expect(response.status).toBe(200);
        const body = response.body as {
          archived: string[];
          errors: Array<{ sessionId: string; error: string }>;
        };
        archived = body.archived;
        errors = body.errors;
      } else {
        const reply = await request(app)
          .get('/acp')
          .set('Host', host)
          .set('Acp-Connection-Id', acpConnId!)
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
        const frame = JSON.parse(reply.body) as {
          result: {
            archived: string[];
            errors: Array<{ sessionId: string; error: string }>;
          };
        };
        archived = frame.result.archived;
        errors = frame.result.errors;
      }

      expect(archived).toEqual(sessionIds.slice(0, 4));
      expect(errors).toEqual([
        {
          sessionId: sessionIds[4],
          error: expect.stringContaining('Live Voice'),
        },
      ]);
      expect(bridge.closeCalls.map((call) => call.sessionId)).toEqual(
        sessionIds.slice(0, 4),
      );
      await expect(fsp.readFile(files[4]!, 'utf8')).resolves.toContain(
        sessionIds[4],
      );
      const service = new SessionService(workspaceDir);
      const pathExists = (filePath: string) =>
        fsp
          .access(filePath)
          .then(() => true)
          .catch(() => false);
      const archivedPath = path.join(
        service.getChatsDirForArchiveState('archived'),
        `${sessionIds[4]}.jsonl`,
      );
      expect(await pathExists(archivedPath)).toBe(false);
      for (const sessionId of sessionIds.slice(0, 4)) {
        expect(
          await pathExists(
            path.join(
              service.getChatsDirForArchiveState('active'),
              `${sessionId}.jsonl`,
            ),
          ),
        ).toBe(false);
      }
    },
  );
});
