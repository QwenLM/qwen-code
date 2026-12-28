/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { resetSessionScannerCacheForTesting } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  setSessionSearchTextBuildForTesting,
} from '@qwen-code/qwen-code-core/services/session-search-scanner.js';
import { resetSessionSearchTextCacheForTesting } from '@qwen-code/qwen-code-core/services/session-search-text-cache.js';
import { resetSessionTranscriptIndexCacheForTest } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { clearPersistedSessionListCacheForTest } from '../server/session-list.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';
import { registerSessionSearchStreamRoutes } from './session-search-stream.js';

function makeBridge(): AcpSessionBridge {
  return {
    listSessions: vi.fn(() => []),
    listWorkspaceSessions: vi.fn(() => []),
    getSessionSummary: vi.fn((sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    }),
    getSessionTranscriptPage: vi.fn(async () => ({ records: [] })),
    getSessionTurnIndexPage: vi.fn(async () => ({ turns: [] })),
    flushSessionTranscript: vi.fn(async () => {}),
  } as unknown as AcpSessionBridge;
}

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  runtimeBaseDir: string;
}): WorkspaceRuntime {
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    primary: true,
    trusted: true,
    crossWorkspaceSessionReferences: true,
    bridge: makeBridge(),
    sessionRuntimeBaseDir: opts.runtimeBaseDir,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
}

function parseSse(body: string): Array<{
  event: string;
  data: Record<string, unknown>;
}> {
  const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of body.split('\n\n')) {
    const event = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (!event || !data) continue;
    frames.push({ event, data: JSON.parse(data) as Record<string, unknown> });
  }
  return frames;
}

describe('session search routes integration', () => {
  let tmpRoot: string;
  let runtimeDir: string;
  let workspaceCwd: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'search-route-int-'));
    runtimeDir = path.join(tmpRoot, 'runtime');
    workspaceCwd = path.join(tmpRoot, 'workspace');
    await fs.mkdir(runtimeDir, { recursive: true });
    await fs.mkdir(workspaceCwd, { recursive: true });
    Storage.setRuntimeBaseDir(runtimeDir);
    setSessionSearchTextBuildForTesting(false);
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '1');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Storage.setRuntimeBaseDir(null);
    clearPersistedSessionListCacheForTest();
    resetSessionTranscriptIndexCacheForTest();
    resetSessionScannerCacheForTesting();
    resetSessionSearchScannerForTesting();
    resetSessionSearchTextCacheForTesting();
    resetSessionSearchTextBuildForTesting();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function writeSession(
    index: number,
    opts: {
      title: string;
      sourceType?: string;
      mtimeMs: number;
      reply?: string;
    },
    cwd = workspaceCwd,
  ): Promise<string> {
    const sessionId = `770e8400-e29b-41d4-a716-${String(index).padStart(12, '0')}`;
    const chatsDir = path.join(
      new Storage(cwd, runtimeDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const record = {
      uuid: `u-${index}`,
      parentUuid: null,
      sessionId,
      timestamp: new Date(opts.mtimeMs).toISOString(),
      type: 'user',
      cwd,
      ...(opts.sourceType
        ? {
            systemPayload: undefined,
          }
        : {}),
      message: { role: 'user', parts: [{ text: opts.title }] },
    };
    const lines = [JSON.stringify(record)];
    if (opts.reply) {
      lines.push(
        JSON.stringify({
          ...record,
          uuid: `a-${index}`,
          parentUuid: record.uuid,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: opts.reply }] },
        }),
      );
    }
    if (opts.sourceType) {
      lines.unshift(
        JSON.stringify({
          uuid: `meta-${index}`,
          parentUuid: null,
          sessionId,
          timestamp: new Date(opts.mtimeMs).toISOString(),
          type: 'system',
          subtype: 'session_source',
          cwd,
          systemPayload: { sourceType: opts.sourceType },
        }),
      );
    }
    await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
    const time = new Date(opts.mtimeMs);
    await fs.utimes(filePath, time, time);
    return sessionId;
  }

  function makeApp(otherWorkspaces: string[] = []) {
    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([
      makeRuntime({
        workspaceId: 'primary-id',
        workspaceCwd,
        runtimeBaseDir: runtimeDir,
      }),
      ...otherWorkspaces.map((cwd, i) => ({
        ...makeRuntime({
          workspaceId: `other-${i}`,
          workspaceCwd: cwd,
          runtimeBaseDir: runtimeDir,
        }),
        primary: false,
      })),
    ]);
    registerSessionSearchStreamRoutes(app, { workspaceRegistry: registry });
    registerSessionRoutes(app, {
      boundWorkspace: workspaceCwd,
      bridge: registry.primary.bridge,
      workspaceRegistry: registry,
      archiveCoordinator: {
        runSharedMany: async (_sessionIds, fn) => await fn(),
      } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError: (res: Response, err: unknown) => {
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err),
        });
      },
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });
    return app;
  }

  it('lists recent references and searches older titles and IDs without scanning content', async () => {
    const base = Date.parse('2026-12-10T00:00:00Z');
    const older = await writeSession(123, {
      title: 'Parser review',
      reply: 'transcript-only-token',
      mtimeMs: base,
    });
    const newest = await writeSession(456, {
      title: 'Recent work',
      mtimeMs: base + 1000,
    });
    const scan = vi.spyOn(SessionService.prototype, 'searchSessionContent');
    const app = makeApp();
    for (const [q, expected] of [
      ['', newest],
      ['parSER', older],
      ['0000123', older],
      ['transcript-only-token', undefined],
    ]) {
      const res = await request(app)
        .post('/sessions/search/stream')
        .send({
          q,
          referencesOnly: true,
          workspaces: ['primary-id'],
          maxResults: 1,
        })
        .expect(200);
      const frames = parseSse(res.text);
      const hits = frames.filter((f) => f.event === 'metadata_hits');
      expect(
        hits.map((f) => (f.data['session'] as { sessionId: string }).sessionId),
      ).toEqual(expected ? [expected] : []);
      expect(frames.find((f) => f.event === 'workspace_done')?.data).toEqual({
        v: 1,
        workspaceCwd,
      });
      expect(frames.some((f) => f.event === 'content_hit')).toBe(false);
      expect(res.text).not.toContain('transcript-only-token');
    }
    expect(scan).not.toHaveBeenCalled();
  });

  it('checks ownership before title filtering and the per-workspace limit', async () => {
    const b = path.join(tmpRoot, 'b');
    const c = path.join(tmpRoot, 'c');
    await Promise.all([fs.mkdir(b), fs.mkdir(c)]);
    const mtimeMs = Date.now();
    await writeSession(1, { title: 'Local', mtimeMs });
    await writeSession(1, { title: 'Shadowed', mtimeMs }, b);
    await writeSession(2, { title: 'Duplicate', mtimeMs }, b);
    await writeSession(2, { title: 'Other title', mtimeMs }, c);
    await writeSession(3, { title: 'Shared old', mtimeMs }, b);
    await writeSession(3, { title: 'Shared hidden', mtimeMs });
    await writeSession(4, { title: 'Shared new', mtimeMs: mtimeMs + 1000 });
    await writeSession(5, { title: 'Unique B', mtimeMs }, b);
    await writeSession(6, { title: 'Unique C', mtimeMs }, c);
    const app = makeApp([b, c]);
    for (const [q, expected] of [
      ['Local', ['Local']],
      ['Unique B', ['Unique B']],
      ['Unique C', ['Unique C']],
      ['Shadowed', []],
      ['Duplicate', []],
      ['Shared', ['Shared new']],
    ] as const) {
      const res = await request(app)
        .post('/sessions/search/stream')
        .send({
          q,
          referencesOnly: true,
          workspaces: ['primary-id', 'other-0', 'other-1'],
          maxResults: 1,
        })
        .expect(200);
      const titles = parseSse(res.text)
        .filter((frame) => frame.event === 'metadata_hits')
        .map(
          (frame) =>
            (frame.data['session'] as { displayName: string }).displayName,
        );
      expect(titles).toEqual(expected);
    }
  });

  it('spends the Phase A metadata quota only on matching sourceType rows', async () => {
    const base = Date.parse('2026-12-10T00:00:00Z');
    // 3 older default sessions followed by 25 newer channel sessions, all
    // matching the query in their title. Under the default 20-hit cap, an
    // unfiltered Phase A exhausts the quota on the 25 channel rows and emits
    // zero default rows; with sourceType: 'default', all 3 default rows arrive.
    const defaultIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      defaultIds.push(
        await writeSession(i, {
          title: `shared-needle default ${i}`,
          mtimeMs: base + i * 1000,
        }),
      );
    }
    for (let i = 0; i < 25; i++) {
      await writeSession(100 + i, {
        title: `shared-needle channel ${i}`,
        sourceType: 'channel',
        mtimeMs: base + (100 + i) * 1000,
      });
    }

    const app = makeApp();
    const filtered = await request(app)
      .post('/sessions/search/stream')
      .send({ q: 'shared-needle', sourceType: 'default' });
    expect(filtered.status).toBe(200);
    const filteredHits = parseSse(filtered.text)
      .filter((frame) => frame.event === 'metadata_hits')
      .map(
        (frame) => (frame.data['session'] as { sessionId: string }).sessionId,
      );
    expect(filteredHits.sort()).toEqual([...defaultIds].sort());

    // Control without sourceType: the 25 newer channel rows fill the 20-hit cap.
    const unfiltered = await request(app)
      .post('/sessions/search/stream')
      .send({ q: 'shared-needle' });
    expect(unfiltered.status).toBe(200);
    const unfilteredHits = parseSse(unfiltered.text)
      .filter((frame) => frame.event === 'metadata_hits')
      .map(
        (frame) => (frame.data['session'] as { sessionId: string }).sessionId,
      );
    expect(unfilteredHits).toHaveLength(20);
    expect(unfilteredHits.filter((id) => defaultIds.includes(id))).toEqual([]);
  });

  it('surfaces timedOut and truncated flags on the legacy JSON search route only when set', async () => {
    const id = await writeSession(1, {
      title: 'legacy-flag-needle',
      mtimeMs: Date.parse('2026-12-10T01:00:00Z'),
    });
    const app = makeApp();

    const searchSpy = vi
      .spyOn(SessionService.prototype, 'searchSessionContent')
      .mockResolvedValueOnce({
        hits: [{ sessionId: id, snippet: 'legacy-flag-needle' }],
        timedOut: true,
        truncated: true,
      })
      .mockResolvedValueOnce({
        hits: [{ sessionId: id, snippet: 'legacy-flag-needle' }],
        timedOut: false,
      });

    const partial = await request(app).get(
      '/workspace/primary-id/sessions/search?q=legacy-flag-needle',
    );
    expect(partial.status).toBe(200);
    expect(partial.body.results).toHaveLength(1);
    expect(partial.body.timedOut).toBe(true);
    expect(partial.body.truncated).toBe(true);

    const complete = await request(app).get(
      '/workspace/primary-id/sessions/search?q=legacy-flag-needle',
    );
    expect(complete.status).toBe(200);
    expect(complete.body.results).toHaveLength(1);
    expect('timedOut' in complete.body).toBe(false);
    expect('truncated' in complete.body).toBe(false);
    expect(searchSpy).toHaveBeenCalledTimes(2);
  });
});
