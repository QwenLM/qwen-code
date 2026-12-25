/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectFixtureIntervalsReleased,
  fakeBridge,
  mockWt,
  mockBranchOps,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { realpathSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  InvalidClientIdError,
  SessionBusyError,
  SessionNotFoundError,
} from './acp-session-bridge.js';

describe('createServeApp', () => {
  describe('DELETE /session/:id', () => {
    it('204 on successful close', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .delete('/session/session-A')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(204);
      expect(bridge.closeCalls).toHaveLength(1);
      expect(bridge.closeCalls[0]?.sessionId).toBe('session-A');
      expect(bridge.closeCalls[0]?.closeOpts).toEqual({ cancelReason: 'user' });
    });

    it('forwards requireIdle=true to bridge.closeSession', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .delete('/session/session-A?requireIdle=true')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(204);
      expect(bridge.closeCalls[0]?.closeOpts).toEqual({
        cancelReason: 'user',
        requireIdle: true,
      });
    });

    it('returns 409 session_busy when requireIdle rejects busy work', async () => {
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionBusyError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .delete('/session/session-A?requireIdle=true')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('session_busy');
    });

    it('passes client identity context', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .delete('/session/session-A')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send();
      expect(res.status).toBe(204);
      expect(bridge.closeCalls[0]?.context).toEqual({
        clientId: 'client-1',
      });
    });

    it.each([
      'requireIdle=true&requireIdle=true',
      'requireIdle=yes',
      'requireIdle=',
    ])('rejects malformed requireIdle (%s) without closing', async (query) => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .delete(`/session/session-A?${query}`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_request');
      expect(bridge.closeCalls).toEqual([]);
    });

    it('404 on unknown session', async () => {
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .delete('/session/missing')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('400 invalid_client_id when bridge rejects client', async () => {
      const bridge = fakeBridge({
        closeImpl: async () => {
          throw new InvalidClientIdError('session-A', 'bad-client');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .delete('/session/session-A')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'bad-client')
        .send();
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });

    it('clears the branch session entry on delete so a new branch session can be created', async () => {
      const bridge = fakeBridge({
        summaryImpl: (sessionId: string) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          attached: true,
          clientId: 'client-0',
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        // Create a branch session.
        const first = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/first' } });
        expect(first.status).toBe(200);
        const sessionId = first.body.sessionId as string;

        // Delete the session — should clear the branch session entry.
        const del = await request(app)
          .delete(`/session/${sessionId}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send();
        expect(del.status).toBe(204);

        // Creating another branch session for the same workspace succeeds.
        const second = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/second' } });
        expect(second.status).toBe(200);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });
  });

  describe('POST /sessions/delete', () => {
    let previousRuntimeDir: string | undefined;
    let runtimeDir: string;
    let wsDir: string;

    beforeEach(async () => {
      previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-batch-delete-'),
      );
      process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
      wsDir = realpathSync(runtimeDir);
    });

    afterEach(async () => {
      if (previousRuntimeDir === undefined) {
        delete process.env['QWEN_RUNTIME_DIR'];
      } else {
        process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
      }
      await fsp.rm(runtimeDir, { recursive: true, force: true });
    });

    async function writeSession(
      sessionId: string,
      state: 'active' | 'archived' = 'active',
    ): Promise<void> {
      const chatsDir = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        ...(state === 'archived' ? ['archive'] : []),
      );
      await fsp.mkdir(chatsDir, { recursive: true });
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      const record = {
        uuid: `${sessionId}-user-1`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-05-28T12:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: wsDir,
      };
      await fsp.writeFile(filePath, `${JSON.stringify(record)}\n`, 'utf8');
    }

    function sessionFilePath(
      sessionId: string,
      state: 'active' | 'archived' = 'active',
    ): string {
      return path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        ...(state === 'archived' ? ['archive'] : []),
        `${sessionId}.jsonl`,
      );
    }

    it('400 on missing sessionIds', async () => {
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_request');
    });

    it('400 on empty sessionIds array', async () => {
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_request');
    });

    it('deletes active session and its transcript when bridge succeeds', async () => {
      const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual([sid]);
      expect(res.body.notFound).toEqual([]);
      expect(res.body.errors).toEqual([]);
      const chatsDir = path.join(new Storage(wsDir).getProjectDir(), 'chats');
      const filePath = path.join(chatsDir, `${sid}.jsonl`);
      await expect(fsp.access(filePath)).rejects.toThrow();
    });

    it('deletes inactive session transcript when bridge throws SessionNotFoundError', async () => {
      const sid = 'deadbeef-dead-beef-dead-beefdeaddead';
      await writeSession(sid);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual([sid]);
      expect(res.body.errors).toEqual([]);
      const chatsDir = path.join(new Storage(wsDir).getProjectDir(), 'chats');
      const filePath = path.join(chatsDir, `${sid}.jsonl`);
      await expect(fsp.access(filePath)).rejects.toThrow();
    });

    it('deletes archived session transcript when bridge throws SessionNotFoundError', async () => {
      const sid = 'feedbeef-dead-beef-dead-beefdeaddead';
      await writeSession(sid, 'archived');
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual([sid]);
      await expect(
        fsp.access(sessionFilePath(sid, 'archived')),
      ).rejects.toThrow();
    });

    it('does not delete when bridge.closeSession throws InvalidClientIdError', async () => {
      const sid = 'aaaabbbb-cccc-dddd-eeee-ffffaaaabbbb';
      await writeSession(sid);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new InvalidClientIdError(sessionId, 'bad-client');
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'bad-client')
        .send({ sessionIds: [sid] });
      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual([]);
      expect(res.body.errors).toHaveLength(1);
      expect(res.body.errors[0].sessionId).toBe(sid);
    });

    it('returns notFound for sessions without persisted data', async () => {
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: ['nonexistent'] });
      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual([]);
      expect(res.body.notFound).toEqual(['nonexistent']);
    });

    it('errors array contains string messages, not Error objects', async () => {
      const bridge = fakeBridge({
        closeImpl: async () => {
          throw new Error('bridge exploded');
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: ['s-1'] });
      expect(res.status).toBe(200);
      expect(res.body.errors[0].error).toBe('bridge exploded');
      expect(typeof res.body.errors[0].error).toBe('string');
    });

    it('handles multi-session batch with mixed outcomes', async () => {
      const sidOk = 'aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee';
      const sidNotFound = 'aaaa2222-bbbb-cccc-dddd-eeeeeeeeeeee';
      const sidFail = 'aaaa3333-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sidOk);
      await writeSession(sidNotFound);
      await writeSession(sidFail);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          if (sessionId === sidNotFound) {
            throw new SessionNotFoundError(sessionId);
          }
          if (sessionId === sidFail) {
            throw new Error('agent busy');
          }
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sidOk, sidNotFound, sidFail] });
      expect(res.status).toBe(200);
      expect(res.body.removed.sort()).toEqual([sidNotFound, sidOk].sort());
      expect(res.body.errors).toHaveLength(1);
      expect(res.body.errors[0].sessionId).toBe(sidFail);
      expect(res.body.errors[0].error).toBe('agent busy');
      const chatsDir = path.join(new Storage(wsDir).getProjectDir(), 'chats');
      await expect(
        fsp.access(path.join(chatsDir, `${sidOk}.jsonl`)),
      ).rejects.toThrow();
      await expect(
        fsp.access(path.join(chatsDir, `${sidNotFound}.jsonl`)),
      ).rejects.toThrow();
      await expect(
        fsp.access(path.join(chatsDir, `${sidFail}.jsonl`)),
      ).resolves.toBeUndefined();
    });

    it('deletes available sessions when another id is being loaded', async () => {
      const sidOk = 'aaaa4444-bbbb-cccc-dddd-eeeeeeeeeeee';
      const sidBusy = 'aaaa5555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sidOk);
      await writeSession(sidBusy);
      let loadStarted!: () => void;
      let releaseLoad!: () => void;
      const loadStartedPromise = new Promise<void>((resolve) => {
        loadStarted = resolve;
      });
      const loadReleasedPromise = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      const bridge = fakeBridge({
        loadImpl: async (req) => {
          if (req.sessionId === sidBusy) {
            loadStarted();
            await loadReleasedPromise;
          }
          return {
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'client-load',
            state: {},
            hasActivePrompt: false,
          };
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const loadPromise = request(app)
        .post(`/session/${sidBusy}/load`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({})
        .then((res) => res);
      await loadStartedPromise;

      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sidOk, sidBusy] });

      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual([sidOk]);
      expect(res.body.notFound).toEqual([]);
      expect(
        res.body.errors.map((e: { sessionId: string }) => e.sessionId),
      ).toEqual([sidBusy]);
      await expect(fsp.access(sessionFilePath(sidOk))).rejects.toThrow();
      await expect(
        fsp.access(sessionFilePath(sidBusy)),
      ).resolves.toBeUndefined();

      releaseLoad();
      await expect(loadPromise).resolves.toMatchObject({ status: 200 });
    });

    it('400 when sessionIds exceeds max 100', async () => {
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const ids = Array.from({ length: 101 }, (_, i) => `s-${i}`);
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: ids });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_request');
    });

    it('400 when sessionIds contains non-string elements', async () => {
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [123, true] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_request');
    });

    it('deduplicates sessionIds and calls closeSession once per unique id', async () => {
      const sid = 'ddddd111-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid, sid] });
      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual([sid]);
      expect(bridge.closeCalls).toHaveLength(1);
    });

    it('preserves transcript file when bridge.closeSession throws non-SessionNotFoundError', async () => {
      const sid = 'eeee1111-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new InvalidClientIdError(sessionId, 'bad-client');
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual([]);
      expect(res.body.errors).toHaveLength(1);
      const chatsDir = path.join(new Storage(wsDir).getProjectDir(), 'chats');
      await expect(
        fsp.access(path.join(chatsDir, `${sid}.jsonl`)),
      ).resolves.toBeUndefined();
    });

    it('keeps archive blocked while batch delete is closing the same session', async () => {
      const sid = 'eeee2222-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      let firstCloseStarted!: () => void;
      let releaseFirstClose!: () => void;
      const firstCloseStartedPromise = new Promise<void>((resolve) => {
        firstCloseStarted = resolve;
      });
      const firstCloseReleasedPromise = new Promise<void>((resolve) => {
        releaseFirstClose = resolve;
      });
      let closeCount = 0;
      const bridge = fakeBridge({
        closeImpl: async () => {
          closeCount++;
          if (closeCount === 1) {
            firstCloseStarted();
            await firstCloseReleasedPromise;
          }
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const deletePromise = request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] })
        .then((res) => res);
      await firstCloseStartedPromise;

      const archivePromise = request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] })
        .then((res) => res);

      const archiveRes = await archivePromise;

      releaseFirstClose();
      try {
        expect(closeCount).toBe(1);
        expect(archiveRes.status).toBe(409);
        expect(archiveRes.body).toMatchObject({
          code: 'session_archiving',
          sessionId: sid,
        });
        const deleteRes = await deletePromise;
        expect(deleteRes.status).toBe(200);
        expect(deleteRes.body.removed).toEqual([sid]);
      } finally {
        await Promise.allSettled([deletePromise, archivePromise]);
      }
    });

    it('returns session_archiving when batch delete races an archive gate', async () => {
      const sid = 'eeee3333-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      let closeStarted!: () => void;
      let releaseClose!: () => void;
      const closeStartedPromise = new Promise<void>((resolve) => {
        closeStarted = resolve;
      });
      const closeReleasedPromise = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const bridge = fakeBridge({
        closeImpl: async () => {
          closeStarted();
          await closeReleasedPromise;
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });

      const archivePromise = request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] })
        .then((res) => res);
      await closeStartedPromise;

      const deleteRes = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });

      releaseClose();
      try {
        expect(deleteRes.status).toBe(409);
        expect(deleteRes.headers['retry-after']).toBe('5');
        expect(deleteRes.body).toMatchObject({
          code: 'session_archiving',
          sessionId: sid,
        });
        await expect(archivePromise).resolves.toMatchObject({ status: 200 });
      } finally {
        await Promise.allSettled([archivePromise]);
      }
    });

    it('returns per-id errors when removeSession throws unexpectedly', async () => {
      const sessionId = 'aaaa0000-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sessionId);
      const spy = vi
        .spyOn(SessionService.prototype, 'removeSession')
        .mockRejectedValueOnce(new Error('disk on fire'));
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
      const res = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sessionId] });
      expect(res.status).toBe(200);
      expect(res.body.errors).toEqual([
        {
          sessionId,
          error: 'disk on fire',
        },
      ]);
      spy.mockRestore();
    });
  });

  describe('POST /sessions/archive and /sessions/unarchive', () => {
    let previousRuntimeDir: string | undefined;
    let runtimeDir: string;
    let wsDir: string;

    beforeEach(async () => {
      previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-session-archive-'),
      );
      process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
      wsDir = realpathSync(runtimeDir);
    });

    afterEach(async () => {
      if (previousRuntimeDir === undefined) {
        delete process.env['QWEN_RUNTIME_DIR'];
      } else {
        process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
      }
      await fsp.rm(runtimeDir, { recursive: true, force: true });
    });

    function sessionFilePath(
      sessionId: string,
      state: 'active' | 'archived' = 'active',
    ): string {
      return path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        ...(state === 'archived' ? ['archive'] : []),
        `${sessionId}.jsonl`,
      );
    }

    async function writeSession(
      sessionId: string,
      state: 'active' | 'archived' = 'active',
    ): Promise<void> {
      const filePath = sessionFilePath(sessionId, state);
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      const record = {
        uuid: `${sessionId}-user-1`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-05-28T12:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: wsDir,
      };
      await fsp.writeFile(filePath, `${JSON.stringify(record)}\n`, 'utf8');
    }

    function createArchiveApp(bridge = fakeBridge()) {
      return createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        boundWorkspace: wsDir,
      });
    }

    it('archives an inactive session by moving JSONL into chats/archive', async () => {
      const sid = '11111111-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createArchiveApp(bridge);
      const res = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        archived: [sid],
        alreadyArchived: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      });
      expect(bridge.closeCalls[0]?.closeOpts).toMatchObject({
        requireAgentClose: true,
      });
      await expect(fsp.access(sessionFilePath(sid))).rejects.toThrow();
      await expect(
        fsp.access(sessionFilePath(sid, 'archived')),
      ).resolves.toBeUndefined();
    });

    it('validates and forwards the idle-only archive guard', async () => {
      const sid = '11111111-bbbb-cccc-dddd-eeeeeeeeeeed';
      await writeSession(sid);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createArchiveApp(bridge);

      const invalid = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid], requireIdle: 'yes' });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_request');

      const archived = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid], requireIdle: true });
      expect(archived.status).toBe(200);
      expect(bridge.closeCalls[0]?.closeOpts).toMatchObject({
        requireAgentClose: true,
        requireIdle: true,
      });
    });

    it('validates and forwards the idle-only delete guard', async () => {
      const sid = '11111111-bbbb-cccc-dddd-eeeeeeeeeeec';
      await writeSession(sid);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createArchiveApp(bridge);

      const invalid = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid], requireIdle: 'yes' });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_request');
      await expect(fsp.access(sessionFilePath(sid))).resolves.toBeUndefined();

      const deleted = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid], requireIdle: true });
      expect(deleted.status).toBe(200);
      expect(deleted.body).toEqual({
        removed: [sid],
        notFound: [],
        errors: [],
      });
      expect(bridge.closeCalls[0]?.closeOpts).toEqual({
        forDeletion: true,
        requireIdle: true,
      });
      await expect(fsp.access(sessionFilePath(sid))).rejects.toThrow();
    });

    it('requires an explicit boolean to repair active/archive conflicts', async () => {
      const sid = '11111111-bbbb-cccc-dddd-eeeeeeeeeeea';
      await writeSession(sid);
      await writeSession(sid, 'archived');
      const app = createArchiveApp();

      const invalid = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid], resolveConflicts: 'yes' });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_request');

      const archived = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid], resolveConflicts: true });
      expect(archived.status).toBe(200);
      expect(archived.body).toMatchObject({
        archived: [sid],
        resolvedConflicts: [sid],
        errors: [],
      });
      await expect(fsp.access(sessionFilePath(sid))).rejects.toThrow();
      await expect(
        fsp.access(sessionFilePath(sid, 'archived')),
      ).resolves.toBeUndefined();

      await writeSession(sid);
      const unarchived = await request(app)
        .post('/sessions/unarchive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid], resolveConflicts: true });
      expect(unarchived.status).toBe(200);
      expect(unarchived.body).toMatchObject({
        unarchived: [sid],
        resolvedConflicts: [sid],
        errors: [],
      });
      await expect(fsp.access(sessionFilePath(sid))).resolves.toBeUndefined();
      await expect(
        fsp.access(sessionFilePath(sid, 'archived')),
      ).rejects.toThrow();
    });

    it('invalidates active and archived catalogs across archive, unarchive, and delete', async () => {
      const sid = '11111111-bbbb-cccc-dddd-eeeeeeeeeeef';
      await writeSession(sid);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createArchiveApp(bridge);
      const list = (archiveState: 'active' | 'archived') =>
        request(app)
          .get(
            `/workspace/${encodeURIComponent(wsDir)}/sessions?view=organized&archiveState=${archiveState}`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect((await list('active')).body.sessions).toHaveLength(1);
      expect((await list('archived')).body.sessions).toHaveLength(0);
      const archived = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(archived.status).toBe(200);
      expect((await list('active')).body.sessions).toHaveLength(0);
      expect((await list('archived')).body.sessions).toEqual([
        expect.objectContaining({ sessionId: sid, isArchived: true }),
      ]);

      const unarchived = await request(app)
        .post('/sessions/unarchive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(unarchived.status).toBe(200);
      expect((await list('active')).body.sessions).toEqual([
        expect.objectContaining({ sessionId: sid, isArchived: false }),
      ]);
      expect((await list('archived')).body.sessions).toHaveLength(0);

      const reArchived = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(reArchived.status).toBe(200);
      expect((await list('active')).body.sessions).toHaveLength(0);
      expect((await list('archived')).body.sessions).toEqual([
        expect.objectContaining({ sessionId: sid, isArchived: true }),
      ]);

      const deleted = await request(app)
        .post('/sessions/delete')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(deleted.status).toBe(200);
      expect((await list('active')).body.sessions).toHaveLength(0);
      expect((await list('archived')).body.sessions).toHaveLength(0);
    });

    it('invalidates catalogs only after an archive mutation settles', async () => {
      expectFixtureIntervalsReleased();
      const sid = '11111111-bbbb-cccc-dddd-eeeeeeeeeeed';
      await writeSession(sid);
      let closeStarted!: () => void;
      let releaseClose!: () => void;
      const closeStartedPromise = new Promise<void>((resolve) => {
        closeStarted = resolve;
      });
      const closeReleasedPromise = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          closeStarted();
          await closeReleasedPromise;
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createArchiveApp(bridge);
      const list = (archiveState: 'active' | 'archived') =>
        request(app)
          .get(
            `/workspace/${encodeURIComponent(wsDir)}/sessions?view=organized&archiveState=${archiveState}`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);

      await list('active');
      await list('archived');
      const archivePromise = request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] })
        .then((response) => response);
      try {
        await closeStartedPromise;
        expect((await list('active')).body.sessions).toHaveLength(1);
        expect((await list('archived')).body.sessions).toHaveLength(0);

        releaseClose();
        await expect(archivePromise).resolves.toMatchObject({ status: 200 });
        expect((await list('active')).body.sessions).toHaveLength(0);
        expect((await list('archived')).body.sessions).toEqual([
          expect.objectContaining({ sessionId: sid, isArchived: true }),
        ]);
      } finally {
        releaseClose();
        await Promise.allSettled([archivePromise]);
      }
    });

    it('invalidates both catalogs after a partial archive result', async () => {
      const app = createArchiveApp();
      const listSessionsSpy = vi.spyOn(
        SessionService.prototype,
        'listSessions',
      );
      const list = (archiveState: 'active' | 'archived') =>
        request(app)
          .get(
            `/workspace/${encodeURIComponent(wsDir)}/sessions?view=organized&archiveState=${archiveState}`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
      try {
        await list('active');
        await list('archived');
        listSessionsSpy.mockClear();

        const result = await request(app)
          .post('/sessions/archive')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds: ['missing-session'] });
        expect(result.status).toBe(200);
        expect(result.body.notFound).toEqual(['missing-session']);

        await list('active');
        await list('archived');
        expect(listSessionsSpy).toHaveBeenCalledTimes(2);
      } finally {
        listSessionsSpy.mockRestore();
      }
    });

    it('logs archive result counts and session ids to stderr', async () => {
      const archivedId = '11111111-bbbb-cccc-dddd-eeeeeeeeeeee';
      const notFoundId = '22222222-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(archivedId);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createArchiveApp(bridge);
      try {
        const res = await request(app)
          .post('/sessions/archive')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds: [archivedId, notFoundId] });

        expect(res.status).toBe(200);
        const logLine = stderrSpy.mock.calls
          .map((call) => String(call[0]))
          .find((line) => line.includes('sessions archive result'));
        expect(logLine).toContain('requested=2');
        expect(logLine).toContain(
          `requestedIds=["${archivedId}","${notFoundId}"]`,
        );
        expect(logLine).toContain('archived=1');
        expect(logLine).toContain(`archivedIds=["${archivedId}"]`);
        expect(logLine).toContain('notFound=1');
        expect(logLine).toContain(`notFoundIds=["${notFoundId}"]`);
        expect(logLine).toContain('errors=0');
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('does not move JSONL when live strict close fails', async () => {
      const sid = '22222222-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      const bridge = fakeBridge({
        closeImpl: async () => {
          throw new Error('flush failed');
        },
      });
      const app = createArchiveApp(bridge);
      const res = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(res.status).toBe(200);
      expect(res.body.archived).toEqual([]);
      expect(res.body.errors).toEqual([
        { sessionId: sid, error: 'flush failed' },
      ]);
      await expect(fsp.access(sessionFilePath(sid))).resolves.toBeUndefined();
      await expect(
        fsp.access(sessionFilePath(sid, 'archived')),
      ).rejects.toThrow();
    });

    it('does not move JSONL when live strict close reports channel unavailable', async () => {
      const sid = '22222222-bbbb-cccc-dddd-eeeeeeeeeeef';
      await writeSession(sid);
      const closeError = Object.assign(
        new Error(`ACP session close channel unavailable for ${sid}`),
        { data: { errorKind: 'acp_channel_unavailable' } },
      );
      const bridge = fakeBridge({
        closeImpl: async () => {
          throw closeError;
        },
      });
      const app = createArchiveApp(bridge);

      const res = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });

      expect(res.status).toBe(200);
      expect(res.body.archived).toEqual([]);
      expect(res.body.errors).toEqual([
        { sessionId: sid, error: closeError.message },
      ]);
      await expect(fsp.access(sessionFilePath(sid))).resolves.toBeUndefined();
      await expect(
        fsp.access(sessionFilePath(sid, 'archived')),
      ).rejects.toThrow();
    });

    it('returns notFound after closing a live session with no active JSONL', async () => {
      const sid = '22222222-bbbb-cccc-dddd-eeeeeeeeeeee';
      const bridge = fakeBridge();
      const app = createArchiveApp(bridge);

      const res = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        archived: [],
        alreadyArchived: [],
        notFound: [sid],
        errors: [],
      });
      expect(bridge.closeCalls).toEqual([
        {
          sessionId: sid,
          clientId: undefined,
          closeOpts: { requireAgentClose: true, requireIdle: false },
        },
      ]);
    });

    it('unarchives by moving JSONL back into active chats', async () => {
      const sid = '33333333-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid, 'archived');
      const app = createArchiveApp();
      const res = await request(app)
        .post('/sessions/unarchive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        unarchived: [sid],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      });
      await expect(fsp.access(sessionFilePath(sid))).resolves.toBeUndefined();
      await expect(
        fsp.access(sessionFilePath(sid, 'archived')),
      ).rejects.toThrow();
    });

    it('logs unarchive result counts and session ids to stderr', async () => {
      const unarchivedId = '33333333-bbbb-cccc-dddd-eeeeeeeeeeee';
      const alreadyActiveId = '44444444-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(unarchivedId, 'archived');
      await writeSession(alreadyActiveId);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const app = createArchiveApp();
      try {
        const res = await request(app)
          .post('/sessions/unarchive')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds: [unarchivedId, alreadyActiveId] });

        expect(res.status).toBe(200);
        const logLine = stderrSpy.mock.calls
          .map((call) => String(call[0]))
          .find((line) => line.includes('sessions unarchive result'));
        expect(logLine).toContain('requested=2');
        expect(logLine).toContain(
          `requestedIds=["${unarchivedId}","${alreadyActiveId}"]`,
        );
        expect(logLine).toContain('unarchived=1');
        expect(logLine).toContain(`unarchivedIds=["${unarchivedId}"]`);
        expect(logLine).toContain('alreadyActive=1');
        expect(logLine).toContain(`alreadyActiveIds=["${alreadyActiveId}"]`);
        expect(logLine).toContain('errors=0');
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('rejects load and resume for archived sessions with session_archived', async () => {
      const sid = '44444444-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid, 'archived');
      const bridge = fakeBridge();
      const app = createArchiveApp(bridge);

      const loadRes = await request(app)
        .post(`/session/${sid}/load`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: wsDir });
      expect(loadRes.status).toBe(409);
      expect(loadRes.body).toMatchObject({
        code: 'session_archived',
        sessionId: sid,
      });

      const resumeRes = await request(app)
        .post(`/session/${sid}/resume`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: wsDir });
      expect(resumeRes.status).toBe(409);
      expect(resumeRes.body).toMatchObject({
        code: 'session_archived',
        sessionId: sid,
      });
      expect(bridge.loadCalls).toHaveLength(0);
      expect(bridge.resumeCalls).toHaveLength(0);
    });

    it.each(['load', 'resume'] as const)(
      '%s restores active/archive conflicted sessions from the active copy',
      async (action) => {
        const sid = '44444444-bbbb-cccc-dddd-eeeeeeeeeeef';
        await writeSession(sid);
        await writeSession(sid, 'archived');
        const bridge = fakeBridge();
        const app = createArchiveApp(bridge);

        const response = await request(app)
          .post(`/session/${sid}/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: wsDir });
        // Loads read the active copy (CLI resume parity): a session left in
        // both states by a crashed archive stays loadable.
        expect(response.status).toBe(200);
        expect(
          action === 'load' ? bridge.loadCalls : bridge.resumeCalls,
        ).toHaveLength(1);
      },
    );

    it('returns session_archiving for prompt while archive is in flight', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      let closeStarted!: () => void;
      let releaseClose!: () => void;
      const closeStartedPromise = new Promise<void>((resolve) => {
        closeStarted = resolve;
      });
      const closeReleasedPromise = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const bridge = fakeBridge({
        closeImpl: async () => {
          closeStarted();
          await closeReleasedPromise;
        },
      });
      const app = createArchiveApp(bridge);
      const archivePromise = request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] })
        .then((res) => res);
      await closeStartedPromise;

      const promptRes = await request(app)
        .post(`/session/${sid}/prompt`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(promptRes.status).toBe(409);
      expect(promptRes.body).toMatchObject({
        code: 'session_archiving',
        sessionId: sid,
      });
      expect(promptRes.headers['retry-after']).toBe('5');
      expect(bridge.promptCalls).toHaveLength(0);

      releaseClose();
      const archiveRes = await archivePromise;
      expect(archiveRes.status).toBe(200);
      expect(archiveRes.body.archived).toEqual([sid]);
    });

    it('returns session_archiving for pending prompt removal while archive is in flight', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeef';
      await writeSession(sid);
      let closeStarted!: () => void;
      let releaseClose!: () => void;
      const closeStartedPromise = new Promise<void>((resolve) => {
        closeStarted = resolve;
      });
      const closeReleasedPromise = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const bridge = fakeBridge({
        closeImpl: async () => {
          closeStarted();
          await closeReleasedPromise;
        },
        removePendingPromptImpl: () => {
          throw new Error('removePendingPrompt should not be called');
        },
      });
      const app = createArchiveApp(bridge);
      const archivePromise = request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] })
        .then((res) => res);
      await closeStartedPromise;

      const removeRes = await request(app)
        .delete(`/session/${sid}/pending-prompts/p-1`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(removeRes.status).toBe(409);
      expect(removeRes.body).toMatchObject({
        code: 'session_archiving',
        sessionId: sid,
      });

      releaseClose();
      const archiveRes = await archivePromise;
      expect(archiveRes.status).toBe(200);
      expect(archiveRes.body.archived).toEqual([sid]);
    });

    it('reports an archive conflict while load is in flight', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      let loadStarted!: () => void;
      let releaseLoad!: () => void;
      const loadStartedPromise = new Promise<void>((resolve) => {
        loadStarted = resolve;
      });
      const loadReleasedPromise = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      const bridge = fakeBridge({
        loadImpl: async (req) => {
          loadStarted();
          await loadReleasedPromise;
          return {
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: req.clientId ?? 'client-load',
            state: {},
            hasActivePrompt: false,
          };
        },
      });
      const app = createArchiveApp(bridge);

      const loadPromise = request(app)
        .post(`/session/${sid}/load`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: wsDir })
        .then((res) => res);
      await loadStartedPromise;

      const archiveRes = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      expect(archiveRes.status).toBe(200);
      expect(archiveRes.body).toMatchObject({
        archived: [],
        errors: [
          {
            sessionId: sid,
            error: expect.stringContaining('is being archived or unarchived'),
          },
        ],
      });

      releaseLoad();
      const loadRes = await loadPromise;
      expect(loadRes.status).toBe(200);
      expect(loadRes.body.sessionId).toBe(sid);
      expect(bridge.closeCalls).toHaveLength(0);
    });

    it('allows concurrent loads for the same session while restore is in flight', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeef';
      await writeSession(sid);
      let loadStarted!: () => void;
      let releaseLoad!: () => void;
      const loadStartedPromise = new Promise<void>((resolve) => {
        loadStarted = resolve;
      });
      const loadReleasedPromise = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      let loadCount = 0;
      const bridge = fakeBridge({
        loadImpl: async (req) => {
          loadCount++;
          if (loadCount === 1) {
            loadStarted();
          }
          await loadReleasedPromise;
          return {
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: true,
            clientId: req.clientId ?? `client-load-${loadCount}`,
            state: {},
            hasActivePrompt: false,
          };
        },
      });
      const app = createArchiveApp(bridge);

      const firstLoad = request(app)
        .post(`/session/${sid}/load`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: wsDir })
        .then((res) => res);
      await loadStartedPromise;
      const secondLoad = request(app)
        .post(`/session/${sid}/load`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: wsDir })
        .then((res) => res);

      releaseLoad();
      const [firstRes, secondRes] = await Promise.all([firstLoad, secondLoad]);
      expect(firstRes.status).toBe(200);
      expect(secondRes.status).toBe(200);
      expect(bridge.loadCalls).toHaveLength(2);
    });

    it('returns session_archiving for archive while single close is in flight', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sid);
      let closeStarted!: () => void;
      let releaseClose!: () => void;
      let secondCloseStarted!: () => void;
      const closeStartedPromise = new Promise<void>((resolve) => {
        closeStarted = resolve;
      });
      const closeReleasedPromise = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const secondCloseStartedPromise = new Promise<void>((resolve) => {
        secondCloseStarted = resolve;
      });
      let closeCount = 0;
      const bridge = fakeBridge({
        closeImpl: async () => {
          closeCount++;
          if (closeCount === 1) {
            closeStarted();
            await closeReleasedPromise;
          } else {
            secondCloseStarted();
          }
        },
      });
      const app = createArchiveApp(bridge);

      const closePromise = request(app)
        .delete(`/session/${sid}`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((res) => res);
      await closeStartedPromise;

      const archiveRes = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sid] });
      const raceResult = await Promise.race([
        secondCloseStartedPromise.then(() => 'second-close-started'),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 25)),
      ]);
      expect(archiveRes.status).toBe(409);
      expect(archiveRes.body).toMatchObject({
        code: 'session_archiving',
        sessionId: sid,
      });
      expect(raceResult).toBe('blocked');

      releaseClose();
      const closeRes = await closePromise;
      expect(closeRes.status).toBe(204);
      expect(bridge.closeCalls).toHaveLength(1);
    });

    it('returns session_archiving for overlapping archive batches', async () => {
      const sidA = '66666666-bbbb-cccc-dddd-eeeeeeeeeeee';
      const sidB = '77777777-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeSession(sidA);
      await writeSession(sidB);

      let closeAStarted!: () => void;
      let releaseCloseA!: () => void;
      let closeBStarted!: () => void;
      const closeAStartedPromise = new Promise<void>((resolve) => {
        closeAStarted = resolve;
      });
      const closeAReleasedPromise = new Promise<void>((resolve) => {
        releaseCloseA = resolve;
      });
      const closeBStartedPromise = new Promise<void>((resolve) => {
        closeBStarted = resolve;
      });

      const bridge = fakeBridge({
        closeImpl: async (sessionId) => {
          if (sessionId === sidA) {
            closeAStarted();
            await closeAReleasedPromise;
          } else if (sessionId === sidB) {
            closeBStarted();
          }
        },
      });
      const app = createArchiveApp(bridge);

      const firstArchive = request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sidA, sidB] })
        .then((res) => res);
      await closeAStartedPromise;
      await closeBStartedPromise;

      const secondRes = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sidB, sidA] });
      expect(secondRes.status).toBe(409);
      expect(secondRes.body).toMatchObject({
        code: 'session_archiving',
        sessionId: sidB,
      });
      expect(bridge.closeCalls.map((call) => call.sessionId)).toEqual([
        sidA,
        sidB,
      ]);

      releaseCloseA();
      const firstRes = await firstArchive;
      expect(firstRes.status).toBe(200);
      expect(firstRes.body.archived).toEqual([sidA, sidB]);
    });
  });
});
