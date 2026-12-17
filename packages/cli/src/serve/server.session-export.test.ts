/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { realpathSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { SessionService, Storage } from '@qwen-code/qwen-code-core';

describe('createServeApp', () => {
  describe('GET /session/:id/export', () => {
    let previousRuntimeDir: string | undefined;
    let runtimeDir: string;
    let wsDir: string;

    beforeEach(async () => {
      previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-session-export-'),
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

    async function writeExportSession(
      sessionId: string,
      state: 'active' | 'archived' = 'active',
    ): Promise<void> {
      const chatsDir = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        ...(state === 'archived' ? ['archive'] : []),
      );
      await fsp.mkdir(chatsDir, { recursive: true });
      const records = [
        {
          uuid: `${sessionId}-user-1`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-05-28T12:00:00.000Z',
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'hello export' }],
          },
          cwd: wsDir,
        },
        {
          uuid: `${sessionId}-assistant-1`,
          parentUuid: `${sessionId}-user-1`,
          sessionId,
          timestamp: '2026-05-28T12:00:01.000Z',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ text: 'export response' }],
          },
          cwd: wsDir,
          model: 'qwen-test',
        },
      ];
      const body = records.map((record) => JSON.stringify(record)).join('\n');
      await fsp.writeFile(path.join(chatsDir, `${sessionId}.jsonl`), body);
    }

    function createExportApp() {
      return createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: wsDir,
      });
    }

    it('exports HTML by default as an attachment', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeExportSession(sid);
      const app = createExportApp();

      const res = await request(app)
        .get(`/session/${sid}/export`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-disposition']).toMatch(
        /^attachment; filename="qwen-code-export-.+\.html"$/,
      );
      expect(res.text).toContain('id="transcript-document"');
      expect(res.text).toContain('hello export');
      expect(res.text).toContain('export response');
    });

    it.each([
      ['md', 'text/markdown', '# Chat Session Export'],
      ['json', 'application/json', '"sessionId":'],
      ['jsonl', 'application/jsonl', '"type":"session_metadata"'],
    ])('exports %s format', async (format, mimeType, marker) => {
      const sid = `55555555-bbbb-cccc-dddd-${format.padEnd(12, '0')}`;
      await writeExportSession(sid);
      // The export label is resolved from the launch environment frozen at
      // createServeApp entry, so the marker-free ambient must be pinned
      // BEFORE the app is built, not after.
      const attributionKeys = [
        'QWEN_CODE_MANAGED_RUNTIME',
        'QWEN_CODE_DESKTOP',
        'QWEN_CODE_SERVE',
      ];
      const saved: Record<string, string | undefined> = {};
      for (const key of attributionKeys) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
      try {
        const app = createExportApp();
        const res = await request(app)
          .get(`/session/${sid}/export?format=${format}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain(mimeType);
        expect(res.headers['content-disposition']).toContain(`.${format}"`);
        expect(res.text).toContain(marker);
        expect(res.text).toContain('hello export');
        if (format === 'json') {
          expect(res.body.metadata.channel).toBe('daemon');
        }
      } finally {
        for (const key of attributionKeys) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    });

    it.each([
      ['desktop', { QWEN_CODE_DESKTOP: '1' }],
      ['daemon', {}],
    ])(
      'labels the export channel %s from the daemon launch markers',
      async (channel, markers) => {
        const sid = `55555555-bbbb-cccc-dddd-${channel.padEnd(12, '0')}`;
        await writeExportSession(sid);
        const keys = [
          'QWEN_CODE_MANAGED_RUNTIME',
          'QWEN_CODE_DESKTOP',
          'QWEN_CODE_SERVE',
        ];
        const saved: Record<string, string | undefined> = {};
        for (const key of keys) {
          saved[key] = process.env[key];
          delete process.env[key];
        }
        Object.assign(process.env, markers);
        try {
          // The export label is resolved once per daemon at boot (desktop
          // launcher marker → desktop, else daemon); the hosted-harness
          // label is pinned by the resolveDaemonExportChannel unit cases
          // because its public API is gated by the private managed contract.
          const app = createExportApp();
          const res = await request(app)
            .get(`/session/${sid}/export?format=json`)
            .set('Host', `127.0.0.1:${baseOpts.port}`);
          expect(res.status).toBe(200);
          expect(res.body.metadata.channel).toBe(channel);
        } finally {
          for (const key of keys) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
          }
        }
      },
    );

    it('rejects invalid export format', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeExportSession(sid);
      const app = createExportApp();

      const res = await request(app)
        .get(`/session/${sid}/export?format=pdf`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_export_format',
        format: 'pdf',
      });
    });

    it('returns 404 for missing sessions', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      const app = createExportApp();

      const res = await request(app)
        .get(`/session/${sid}/export`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        sessionId: sid,
      });
    });

    it('returns session_archived for archived sessions', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeExportSession(sid, 'archived');
      const app = createExportApp();

      const res = await request(app)
        .get(`/session/${sid}/export`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'session_archived',
        sessionId: sid,
      });
    });

    it('reports an archive conflict while a legacy export is in flight', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeef';
      await writeExportSession(sid);
      let loadStarted!: () => void;
      let releaseLoad!: () => void;
      const loadStartedPromise = new Promise<void>((resolve) => {
        loadStarted = resolve;
      });
      const loadReleasedPromise = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      const originalLoadSession = SessionService.prototype.loadSession;
      const loadSpy = vi
        .spyOn(SessionService.prototype, 'loadSession')
        .mockImplementation(async function (this: SessionService, id) {
          const result = await originalLoadSession.call(this, id);
          if (id === sid) {
            loadStarted();
            await loadReleasedPromise;
          }
          return result;
        });
      const app = createExportApp();
      const exportPromise = request(app)
        .get(`/session/${sid}/export`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);

      try {
        await loadStartedPromise;
        const archive = await request(app)
          .post('/sessions/archive')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds: [sid] });
        expect(archive.status).toBe(200);
        expect(archive.body).toMatchObject({
          archived: [],
          errors: [
            {
              sessionId: sid,
              error: expect.stringContaining('is being archived or unarchived'),
            },
          ],
        });

        releaseLoad();
        const exported = await exportPromise;
        expect(exported.status).toBe(200);
        expect(exported.text).toContain('hello export');
      } finally {
        releaseLoad();
        loadSpy.mockRestore();
        await Promise.allSettled([exportPromise]);
      }
    });
  });
});
