/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionTranscriptReader,
  clearSessionTranscriptIndexCacheEntriesForTest,
  getSessionTranscriptIndexCacheStatsForTest,
  getSessionTranscriptPersistedIndexCacheDirForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  getSessionTranscriptTurnProjectionCachePathForTest,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { sendBridgeError } from '../server/error-response.js';
import { registerSessionRoutes } from './session.js';

function makeBridge(): AcpSessionBridge {
  return {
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
  primary: boolean;
  trusted: boolean;
  runtimeBaseDir: string;
}): WorkspaceRuntime {
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    primary: opts.primary,
    trusted: opts.trusted,
    bridge: makeBridge(),
    sessionRuntimeBaseDir: opts.runtimeBaseDir,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
}

function makeApp(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const primary = registry.primary;
  registerSessionRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    bridge: primary.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return app;
}

async function writeSessionTranscript(
  workspaceCwd: string,
  sessionId: string,
): Promise<string> {
  const reader = new SessionTranscriptReader(workspaceCwd);
  const filePath = reader.getSessionFilePath(sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-07T00:00:00.000Z',
      type: 'user',
      cwd: workspaceCwd,
      version: '0.29.5',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }),
    JSON.stringify({
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId,
      timestamp: '2026-12-07T00:00:01.000Z',
      type: 'assistant',
      cwd: workspaceCwd,
      version: '0.29.5',
      message: { role: 'model', parts: [{ text: 'reply' }] },
    }),
  ];
  await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

describe('daemon-local transcript routes persisted index cache trust boundary (R1-3)', () => {
  let tmpDir: string;
  let runtimeDir: string;
  let prevRuntimeDir: string;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serve-idx-trust-'));
    runtimeDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(runtimeDir, { recursive: true });
    prevRuntimeDir = Storage.getRuntimeBaseDir();
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    Storage.setRuntimeBaseDir(prevRuntimeDir);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe.each(['', '/workspaces/owner'])(
    'GET %s/session/:id/turn-index on a cold session',
    (prefix) => {
      async function setupColdSession() {
        const sessionId = '22222222-2222-4222-8222-222222222224';
        const primary = makeRuntime({
          workspaceId: 'primary',
          workspaceCwd: path.join(tmpDir, 'primary'),
          primary: true,
          trusted: true,
          runtimeBaseDir: runtimeDir,
        });
        const owner = makeRuntime({
          workspaceId: 'owner',
          workspaceCwd: path.join(tmpDir, 'owner'),
          primary: false,
          trusted: true,
          runtimeBaseDir: runtimeDir,
        });
        await fs.mkdir(primary.workspaceCwd);
        await fs.mkdir(owner.workspaceCwd);
        const file = await writeSessionTranscript(
          owner.workspaceCwd,
          sessionId,
        );
        const app = makeApp([primary, owner]);
        const url = `${prefix}/session/${sessionId}/turn-index`;
        return { sessionId, primary, owner, file, app, url };
      }

      it('reports permission errors during resolution before reading the index', async () => {
        const { app, url } = await setupColdSession();
        const location = vi
          .spyOn(SessionService.prototype, 'getSessionLocation')
          .mockRejectedValue(
            Object.assign(new Error('permission denied'), { code: 'EACCES' }),
          );
        const read = vi.spyOn(
          SessionTranscriptReader.prototype,
          'readTurnIndexPage',
        );
        try {
          const res = await request(app).get(url).expect(500);
          expect(location).toHaveBeenCalled();
          expect(read).not.toHaveBeenCalled();
          if (prefix === '') {
            expect(res.body.error).toBe(
              'Transcript session resolution failed across 2 workspace(s)',
            );
            expect(res.body).not.toHaveProperty('code');
          } else {
            expect(res.body.code).toBe('EACCES');
          }
        } finally {
          read.mockRestore();
          location.mockRestore();
        }
      });

      it.each([
        ['archived', 409, 'session_archived'],
        ['conflict', 409, 'session_conflict'],
        ['missing', 404, 'session_not_found'],
        ['snapshot', 409, 'transcript_snapshot_unavailable'],
        ['denied', 500, 'EACCES'],
      ] as const)(
        'maps reader errors after admission for %s',
        async (state, status, code) => {
          const { sessionId, primary, owner, file, app, url } =
            await setupColdSession();
          const service = createWorkspaceRuntimeSessionService(owner);
          const query: { snapshot?: string } = {};
          if (state === 'snapshot') {
            const first = await request(app).get(url).expect(200);
            expect(first.body.snapshot).toEqual(expect.any(String));
            query.snapshot = first.body.snapshot;
          }

          const original = SessionTranscriptReader.prototype.readTurnIndexPage;
          const read = vi
            .spyOn(SessionTranscriptReader.prototype, 'readTurnIndexPage')
            .mockImplementationOnce(async function (
              this: SessionTranscriptReader,
              ...args
            ) {
              if (state === 'denied') {
                throw Object.assign(new Error('permission denied'), {
                  code: 'EACCES',
                });
              }
              // Move the file after route admission so the real reader hits ENOENT.
              const archivedDir =
                service.getChatsDirForArchiveState('archived');
              const archived = path.join(archivedDir, path.basename(file));
              if (state === 'missing') {
                await fs.unlink(file);
              } else {
                await fs.mkdir(archivedDir, { recursive: true });
                await fs.rename(file, archived);
              }
              try {
                return await original.apply(this, args);
              } finally {
                // Both copies must exist when the route rechecks the exact ID.
                if (state === 'conflict') await fs.copyFile(archived, file);
              }
            });

          try {
            const res = await request(app).get(url).query(query).expect(status);
            expect(res.body).toMatchObject(
              state === 'denied' ? { code } : { code, sessionId },
            );
            expect(read).toHaveBeenCalledTimes(1);
            await expect(read.mock.results[0].value).rejects.toMatchObject(
              state === 'denied'
                ? { code: 'EACCES' }
                : { code: 'ENOENT', path: file },
            );
            for (const { bridge } of [primary, owner]) {
              expect(bridge.flushSessionTranscript).not.toHaveBeenCalled();
              expect(bridge.getSessionTurnIndexPage).not.toHaveBeenCalled();
              expect(bridge.getSessionTranscriptPage).not.toHaveBeenCalled();
            }
          } finally {
            read.mockRestore();
          }
        },
      );
    },
  );

  it('titles an exact closed chapter only in its live owner and tolerates an unknown zone on reads', async () => {
    const sessionId = '22222222-2222-4222-8222-222222222223';
    const primaryCwd = path.join(tmpDir, 'title-primary');
    const ownerCwd = path.join(tmpDir, 'title-owner');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(ownerCwd, { recursive: true });
    const filePath = await writeSessionTranscript(ownerCwd, sessionId);
    await fs.appendFile(
      filePath,
      [
        { uuid: 'u2', parentUuid: 'a1', timestamp: '2026-12-07T01:00:00.000Z' },
        { uuid: 'u3', parentUuid: 'u2', timestamp: '2026-12-08T00:00:00.000Z' },
      ]
        .map(
          (turn) =>
            JSON.stringify({
              ...turn,
              sessionId,
              type: 'user',
              message: { role: 'user', parts: [{ text: turn.uuid }] },
            }) + '\n',
        )
        .join(''),
    );
    const primary = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    });
    const owner = makeRuntime({
      workspaceId: 'owner',
      workspaceCwd: ownerCwd,
      primary: false,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    });
    vi.mocked(owner.bridge.getSessionSummary).mockReturnValue({
      sessionId,
      workspaceCwd: ownerCwd,
      createdAt: '2026-12-07T00:00:00.000Z',
      clientCount: 1,
      hasActivePrompt: false,
    });
    const generateTitle = vi.fn(async () => 'Earlier work');
    owner.bridge.generateSessionChapterTitle = generateTitle;
    const app = makeApp([primary, owner]);
    for (const prefix of ['', '/workspaces/owner']) {
      const index = await request(app)
        .get(`${prefix}/session/${sessionId}/turn-index`)
        .query({ chapterTimeZone: 'Unknown/Zone' })
        .expect(200);
      expect(index.body).toMatchObject({ totalTurns: 3 });
      expect(index.body).not.toHaveProperty('chapters');
    }

    const titlePath = `/session/${sessionId}/turn-chapter-title`;
    await request(app)
      .post(titlePath)
      .send({
        firstTurnId: 'u1',
        lastTurnId: 'u2',
        chapterTimeZone: 'Unknown/Zone',
      })
      .expect(400);
    for (const [firstTurnId, lastTurnId] of [
      ['u1', 'u1'],
      ['u2', 'u2'],
      ['u3', 'u3'],
    ]) {
      await request(app)
        .post(titlePath)
        .send({ firstTurnId, lastTurnId, chapterTimeZone: 'UTC' })
        .expect(200, { title: null });
    }
    expect(generateTitle).not.toHaveBeenCalled();
    await request(app)
      .post(titlePath)
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ firstTurnId: 'u1', lastTurnId: 'u2', chapterTimeZone: 'UTC' })
      .expect(200, { title: 'Earlier work' });
    expect(generateTitle).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      {
        cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/),
        dialogue: JSON.stringify([
          { user: 'hello', reply: 'reply' },
          { user: 'u2' },
        ]),
      },
      { clientId: 'client-1' },
    );
  });

  it('never creates or populates the persisted index cache on untrusted secondary workspace routes', async () => {
    const primaryCwd = path.join(tmpDir, 'primary');
    const secondaryCwd = path.join(tmpDir, 'secondary-untrusted');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });
    const sessionId = '11111111-1111-4111-8111-111111111111';
    await writeSessionTranscript(secondaryCwd, sessionId);

    const app = makeApp([
      makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: true,
        runtimeBaseDir: runtimeDir,
      }),
      makeRuntime({
        workspaceId: 'sec-untrusted',
        workspaceCwd: secondaryCwd,
        primary: false,
        trusted: false,
        runtimeBaseDir: runtimeDir,
      }),
    ]);

    const cacheDir =
      getSessionTranscriptPersistedIndexCacheDirForTest(runtimeDir);

    const transcriptRes = await request(app).get(
      `/workspaces/sec-untrusted/session/${sessionId}/transcript`,
    );
    expect(transcriptRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    clearSessionTranscriptIndexCacheEntriesForTest();
    const turnIndexRes = await request(app).get(
      `/workspaces/sec-untrusted/session/${sessionId}/turn-index`,
    );
    expect(turnIndexRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    clearSessionTranscriptIndexCacheEntriesForTest();
    const hooksRes = await request(app).get(
      `/workspaces/sec-untrusted/session/${sessionId}/turns/legacy-record:u1/hooks`,
    );
    expect(hooksRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    clearSessionTranscriptIndexCacheEntriesForTest();
    const toolCallsRes = await request(app).get(
      `/workspaces/sec-untrusted/session/${sessionId}/tool-calls?turnId=u1`,
    );
    expect(toolCallsRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    // Also exercise the singular primary `/session/:id/turn-index` route when
    // the primary runtime itself is untrusted (D8).
    const untrustedPrimarySid = '33333333-3333-4333-8333-333333333333';
    await writeSessionTranscript(primaryCwd, untrustedPrimarySid);
    const untrustedPrimaryApp = makeApp([
      makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: false,
        runtimeBaseDir: runtimeDir,
      }),
    ]);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const singularTurnIndexRes = await request(untrustedPrimaryApp).get(
      `/session/${untrustedPrimarySid}/turn-index`,
    );
    expect(singularTurnIndexRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();
  });

  it('populates the persisted index cache on trusted workspace routes', async () => {
    const primaryCwd = path.join(tmpDir, 'primary');
    const secondaryCwd = path.join(tmpDir, 'secondary-trusted');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });
    const primarySid = '22222222-2222-4222-8222-222222222221';
    const secondarySid = '22222222-2222-4222-8222-222222222222';
    const primaryFile = await writeSessionTranscript(primaryCwd, primarySid);
    const secondaryFile = await writeSessionTranscript(
      secondaryCwd,
      secondarySid,
    );

    const app = makeApp([
      makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: true,
        runtimeBaseDir: runtimeDir,
      }),
      makeRuntime({
        workspaceId: 'sec-trusted',
        workspaceCwd: secondaryCwd,
        primary: false,
        trusted: true,
        runtimeBaseDir: runtimeDir,
      }),
    ]);

    const primaryRes = await request(app).get(
      `/session/${primarySid}/turn-index`,
    );
    expect(primaryRes.status).toBe(200);
    const secondaryRes = await request(app).get(
      `/workspaces/sec-trusted/session/${secondarySid}/transcript`,
    );
    expect(secondaryRes.status).toBe(200);

    expect(
      (
        await fs.stat(
          getSessionTranscriptPersistedIndexCachePathForTest(
            runtimeDir,
            primaryFile,
          ),
        )
      ).isFile(),
    ).toBe(true);
    expect(
      (
        await fs.stat(
          getSessionTranscriptPersistedIndexCachePathForTest(
            runtimeDir,
            secondaryFile,
          ),
        )
      ).isFile(),
    ).toBe(true);
  });

  it('propagates runtime.trusted into createWorkspaceRuntimeSessionService so untrusted services fail closed', async () => {
    const untrustedCwd = path.join(tmpDir, 'svc-untrusted');
    const trustedCwd = path.join(tmpDir, 'svc-trusted');
    await fs.mkdir(untrustedCwd, { recursive: true });
    await fs.mkdir(trustedCwd, { recursive: true });
    const untrustedSid = '44444444-4444-4444-8444-444444444441';
    const trustedSid = '44444444-4444-4444-8444-444444444442';
    await writeSessionTranscript(untrustedCwd, untrustedSid);
    const trustedFile = await writeSessionTranscript(trustedCwd, trustedSid);

    const untrustedRuntime = makeRuntime({
      workspaceId: 'svc-untrusted',
      workspaceCwd: untrustedCwd,
      primary: false,
      trusted: false,
      runtimeBaseDir: runtimeDir,
    });
    const trustedRuntime = makeRuntime({
      workspaceId: 'svc-trusted',
      workspaceCwd: trustedCwd,
      primary: false,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    });
    const cacheDir =
      getSessionTranscriptPersistedIndexCacheDirForTest(runtimeDir);

    const restoreOpts = {
      replay: { kind: 'none' as const },
      includeApiHistory: false,
      includeMetadata: false,
    };

    // An untrusted runtime must fail closed and never create or populate the cache dir.
    const untrustedService =
      createWorkspaceRuntimeSessionService(untrustedRuntime);
    const untrustedProjection = await untrustedService.readRestoreProjection(
      untrustedSid,
      restoreOpts,
    );
    expect(untrustedProjection).toBeDefined();
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    // Positive control: a trusted runtime populates the persisted cache.
    const trustedService = createWorkspaceRuntimeSessionService(trustedRuntime);
    const trustedProjection = await trustedService.readRestoreProjection(
      trustedSid,
      restoreOpts,
    );
    expect(trustedProjection).toBeDefined();
    expect(
      (
        await fs.stat(
          getSessionTranscriptPersistedIndexCachePathForTest(
            runtimeDir,
            trustedFile,
          ),
        )
      ).isFile(),
    ).toBe(true);
  });

  it('serves trusted HTTP turn-index and turn-hooks via compact projection disk_hit and incremental append without hydrating full indexCache', async () => {
    const primaryCwd = path.join(tmpDir, 'compact-primary');
    await fs.mkdir(primaryCwd, { recursive: true });
    const sid = '55555555-5555-4555-8555-555555555551';
    const filePath = await writeSessionTranscript(primaryCwd, sid);

    const app = makeApp([
      makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: true,
        runtimeBaseDir: runtimeDir,
      }),
    ]);

    // Cold HTTP turn-index populates both .v4.json and .v4.proj.json.
    const coldRes = await request(app).get(`/session/${sid}/turn-index`);
    expect(coldRes.status).toBe(200);
    expect(coldRes.body.totalTurns).toBe(1);
    expect(
      (
        await fs.stat(
          getSessionTranscriptTurnProjectionCachePathForTest(
            runtimeDir,
            filePath,
          ),
        )
      ).isFile(),
    ).toBe(true);

    // Cold memory -> HTTP turn-index hits .v4.proj.json with 0 indexCache entries.
    clearSessionTranscriptIndexCacheEntriesForTest();
    const modes: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => modes.push(e));

    // Distinct query material avoids the route response cache so this still
    // exercises the core projection disk-hit path.
    const diskRes = await request(app).get(
      `/session/${sid}/turn-index?limit=50`,
    );
    expect(diskRes.status).toBe(200);
    expect(diskRes.body.totalTurns).toBe(1);
    expect(modes.map((e) => e.mode)).toEqual(['disk_hit']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // Append a second turn + hook_lifecycle event, clear memory, and query HTTP
    // turn-index + turn-hooks -> incremental compact append with 0 indexCache entries!
    const prompt2Id = `${sid}########2`;
    const appendedLines = [
      JSON.stringify({
        uuid: 'u2',
        parentUuid: 'a1',
        sessionId: sid,
        timestamp: '2026-12-09T10:01:00.000Z',
        type: 'user',
        promptId: prompt2Id,
        daemonPromptId: 'dp-http-2',
        message: { role: 'user', parts: [{ text: 'second http turn' }] },
      }),
      JSON.stringify({
        uuid: 'hk2',
        parentUuid: 'u2',
        sessionId: sid,
        timestamp: '2026-12-09T10:01:01.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'hook_lifecycle',
            v: 1,
            kind: 'hook',
            sessionId: sid,
            promptId: prompt2Id,
            runtimeId: 'runtime',
            agentId: null,
            executionId: 'exec-http-2',
            eventName: 'MessageDisplay',
            hookType: 'command',
            name: 'post-hook',
            source: 'project',
            startedAt: 2000,
            phase: 'ended',
            endedAt: 2010,
            durationMs: 10,
            outcome: 'success',
          },
        },
      }),
    ];
    await fs.appendFile(filePath, `${appendedLines.join('\n')}\n`, 'utf8');

    clearSessionTranscriptIndexCacheEntriesForTest();
    modes.length = 0;

    const incTurnRes = await request(app).get(
      `/workspaces/primary/session/${sid}/turn-index`,
    );
    expect(incTurnRes.status).toBe(200);
    expect(incTurnRes.body.totalTurns).toBe(2);
    expect(incTurnRes.body.turns[1].label).toBe('second http turn');
    expect(modes.map((e) => e.mode)).toEqual(['incremental']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    modes.length = 0;
    const incHooksRes = await request(app).get(
      `/workspaces/primary/session/${sid}/turns/${encodeURIComponent(prompt2Id)}/hooks`,
    );
    expect(incHooksRes.status).toBe(200);
    expect(incHooksRes.body.totalExecutions).toBe(1);
    expect(incHooksRes.body.coverage).toBe('recorded');
    expect(modes.map((e) => e.mode)).toEqual(['memory_hit']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // The incremental branch discards writePersistedTurnHookProjection's boolean,
    // so only a cold re-read proves the appended projection reached disk.
    clearSessionTranscriptIndexCacheEntriesForTest();
    modes.length = 0;
    const coldTurnRes = await request(app).get(
      `/workspaces/primary/session/${sid}/turn-index?limit=50`,
    );
    expect(coldTurnRes.status).toBe(200);
    expect(coldTurnRes.body.totalTurns).toBe(2);
    expect(modes.map((e) => e.mode)).toEqual(['disk_hit']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // The hooks route builds its own reader per request; querying it first after
    // a cache clear pins its projection wiring instead of reusing the memory
    // entry the turn-index request above put there.
    clearSessionTranscriptIndexCacheEntriesForTest();
    modes.length = 0;
    const coldHooksRes = await request(app).get(
      `/workspaces/primary/session/${sid}/turns/${encodeURIComponent(prompt2Id)}/hooks`,
    );
    expect(coldHooksRes.status).toBe(200);
    expect(coldHooksRes.body.totalExecutions).toBe(1);
    expect(coldHooksRes.body.coverage).toBe('recorded');
    expect(modes.map((e) => e.mode)).toEqual(['disk_hit']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
  });
});
