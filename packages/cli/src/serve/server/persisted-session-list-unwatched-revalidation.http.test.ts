/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import { PersistedSessionListCache } from './persisted-session-list-cache.js';
import { clearPersistedSessionListCacheForTest } from './session-list.js';
import { clearSessionListEtagCache } from './session-list-etag.js';

function withDarwinPlatform<T>(fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: 'darwin',
    configurable: true,
  });
  return fn().finally(() => {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  clearPersistedSessionListCacheForTest();
  clearSessionListEtagCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HTTP fast-304 ETag past 2s and 30s on darwin unwatched mode', () => {
  it('serves pre-scan fast 304 across 2.5s, 10s, and 35s for GET /sessions and POST /sessions/catalog, and immediately invalidates on external create or sidecar write', async () => {
    await withDarwinPlatform(async () => {
      const tmpRoot = await fsPromises.mkdtemp(
        path.join(tmpdir(), 'qwen-unwatched-http-'),
      );
      const workspaceCwd = path.join(tmpRoot, 'workspace');
      const runtimeBaseDir = path.join(tmpRoot, 'runtime');
      await fsPromises.mkdir(workspaceCwd, { recursive: true });
      const prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDir;

      const chatsDir = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      await fsPromises.mkdir(chatsDir, { recursive: true });
      const sessionA = '550e8400-e29b-41d4-a716-446655440901';
      const sessionB = '550e8400-e29b-41d4-a716-446655440902';
      const writeJsonl = async (id: string, text: string) => {
        await fsPromises.writeFile(
          path.join(chatsDir, `${id}.jsonl`),
          `${JSON.stringify({
            uuid: `${id}-u1`,
            parentUuid: null,
            sessionId: id,
            timestamp: '2026-06-01T00:00:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text }] },
            cwd: workspaceCwd,
          })}\n`,
        );
      };
      await writeJsonl(sessionA, 'alpha');
      await writeJsonl(sessionB, 'beta');
      const ledgerPath = path.join(chatsDir, `${sessionA}.ledger.jsonl`);
      await fsPromises.writeFile(
        ledgerPath,
        `${JSON.stringify({ v: 1, promptId: 'p1', terminal: 'completed', at: 1 })}\n`,
      );
      await sleepMs(75);

      const bridge = {
        listWorkspaceSessions: vi.fn(() => []),
        getSessionCatalogVersion: vi.fn(() => ({ generation: 1, revision: 0 })),
        getSessionSummary: vi.fn((id: string) => {
          throw new SessionNotFoundError(id);
        }),
      } as unknown as AcpSessionBridge;

      const port = 43219;
      const token = 'unwatched-http-token';
      const app = createServeApp(
        {
          port,
          hostname: '127.0.0.1',
          workspace: workspaceCwd,
          token,
          mode: 'http-bridge',
        },
        undefined,
        {
          bridge,
          boundWorkspace: workspaceCwd,
          primaryWorkspaceTrusted: true,
        },
      );
      const auth = (req: request.Test) =>
        req
          .set('Host', `127.0.0.1:${port}`)
          .set('Authorization', `Bearer ${token}`);

      const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
      const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
      const getUrl = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;

      try {
        const initial = await auth(request(app).get(getUrl)).expect(200);
        const etag = initial.headers['etag'] as string;
        expect(etag).toBeTruthy();
        expect(listSpy).toHaveBeenCalledTimes(1);

        await sleepMs(75);
        await auth(request(app).get(getUrl))
          .set('If-None-Match', etag)
          .expect(304);

        const initialCatalog = await auth(
          request(app).post('/sessions/catalog'),
        )
          .send({
            workspaces: [{ workspace: workspaceCwd }],
            options: { view: 'organized', size: 20 },
          })
          .expect(200);
        const catalogEtag = initialCatalog.body.workspaces[0]?.etag as string;
        expect(catalogEtag).toBeTruthy();

        const baseNow = Date.now();
        let fakeNow = baseNow;
        vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

        listSpy.mockClear();
        lookupSpy.mockClear();

        for (const offsetMs of [2_700, 12_700, 36_000]) {
          fakeNow = baseNow + offsetMs;
          await auth(request(app).get(getUrl))
            .set('If-None-Match', etag)
            .expect(304);

          const batch = await auth(request(app).post('/sessions/catalog'))
            .send({
              workspaces: [{ workspace: workspaceCwd, etag: catalogEtag }],
              options: { view: 'organized', size: 20 },
            })
            .expect(200);
          expect(batch.body.workspaces[0]).toMatchObject({
            workspace: workspaceCwd,
            ok: true,
            status: 304,
            notModified: true,
            etag: catalogEtag,
          });
        }
        expect(lookupSpy).not.toHaveBeenCalled();
        expect(listSpy).not.toHaveBeenCalled();

        const dirBefore = fs.statSync(chatsDir);
        await fsPromises.appendFile(
          ledgerPath,
          `${JSON.stringify({ v: 1, promptId: 'p2', state: 'in_flight', at: 2 })}\n`,
        );
        expect(fs.statSync(chatsDir).mtimeMs).toBe(dirBefore.mtimeMs);

        fakeNow = baseNow + 36_500;
        const afterLedger = await auth(request(app).get(getUrl))
          .set('If-None-Match', etag)
          .expect(200);
        expect(afterLedger.headers['etag']).not.toBe(etag);
        expect(
          afterLedger.body.sessions.find(
            (s: BridgeSessionSummary) => s.sessionId === sessionA,
          )?.needsContinuation,
        ).toBe(true);
        expect(listSpy).not.toHaveBeenCalled();

        const etag2 = afterLedger.headers['etag'] as string;
        const artifactSidecar = sessionArtifactSummarySidecarPath(
          chatsDir,
          sessionB,
        );
        expect(writeSessionArtifactSummarySidecar(artifactSidecar, 7)).toBe(
          true,
        );
        const afterArtifact = await auth(request(app).get(getUrl))
          .set('If-None-Match', etag2)
          .expect(200);
        expect(
          afterArtifact.body.sessions.find(
            (s: BridgeSessionSummary) => s.sessionId === sessionB,
          )?.artifactCount,
        ).toBe(7);
        expect(listSpy).not.toHaveBeenCalled();

        const etag3 = afterArtifact.headers['etag'] as string;
        const sessionC = '550e8400-e29b-41d4-a716-446655440903';
        await writeJsonl(sessionC, 'gamma');
        const afterCreate = await auth(request(app).get(getUrl))
          .set('If-None-Match', etag3)
          .expect(200);
        expect(
          afterCreate.body.sessions.some(
            (s: BridgeSessionSummary) => s.sessionId === sessionC,
          ),
        ).toBe(true);
        expect(listSpy).not.toHaveBeenCalled();
      } finally {
        if (prevRuntimeDir === undefined) {
          delete process.env['QWEN_RUNTIME_DIR'];
        } else {
          process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
        }
        await fsPromises.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
