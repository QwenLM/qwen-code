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
import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
  type BridgeSessionSummary,
} from '../../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../../fs/index.js';
import { gzipJsonResponses } from '../../gzip-response.js';
import type { DaemonLogger } from '../../daemon-logger.js';
import { sendBridgeError } from '../../server/error-response.js';
import { registerSessionRoutes } from '../session.js';
import { DEFAULT_MAX_ENTRIES } from './transcript-response-cache.js';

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

function makeApp(
  runtimes: WorkspaceRuntime[],
  options: { gzip?: boolean; daemonLog?: DaemonLogger } = {},
) {
  const app = express();
  app.use(express.json());
  if (options.gzip) app.use(gzipJsonResponses());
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
    sendBridgeError: options.daemonLog
      ? (res, err, ctx) => sendBridgeError(res, err, ctx, options.daemonLog)
      : sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return app;
}

function liveSummary(
  sessionId: string,
  workspaceCwd: string,
  hasActivePrompt: boolean,
): BridgeSessionSummary {
  return {
    sessionId,
    workspaceCwd,
    createdAt: '2026-12-07T00:00:00.000Z',
    clientCount: 1,
    hasActivePrompt,
  };
}

async function writeSessionTranscript(
  workspaceCwd: string,
  sessionId: string,
): Promise<string> {
  const reader = new SessionTranscriptReader(workspaceCwd);
  const filePath = reader.getSessionFilePath(sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lines = [
    {
      uuid: 'u1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-07T00:00:00.000Z',
      type: 'user',
      cwd: workspaceCwd,
      version: '0.29.5',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    },
    {
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId,
      timestamp: '2026-12-07T00:00:01.000Z',
      type: 'assistant',
      cwd: workspaceCwd,
      version: '0.29.5',
      message: { role: 'model', parts: [{ text: 'reply' }] },
    },
  ];
  await fs.writeFile(
    filePath,
    `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    'utf8',
  );
  return filePath;
}

describe('transcript routes ETag, cache, single-flight, and flush coalescing', () => {
  let tmpDir: string;
  let runtimeDir: string;
  let workspaceCwd: string;
  let prevRuntimeDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'serve-transcript-cache-'),
    );
    runtimeDir = path.join(tmpDir, 'runtime');
    workspaceCwd = path.join(tmpDir, 'workspace');
    await fs.mkdir(runtimeDir, { recursive: true });
    await fs.mkdir(workspaceCwd, { recursive: true });
    prevRuntimeDir = Storage.getRuntimeBaseDir();
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    Storage.setRuntimeBaseDir(prevRuntimeDir);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function setup(
    opts: {
      live?: boolean;
      active?: boolean;
      gzip?: boolean;
      daemonLog?: DaemonLogger;
    } = {},
  ) {
    const sessionId = '33333333-3333-4333-8333-333333333331';
    const runtime = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    });
    if (opts.live) {
      vi.mocked(runtime.bridge.getSessionSummary).mockImplementation(
        (id: string) => liveSummary(id, workspaceCwd, opts.active === true),
      );
    }
    return {
      sessionId,
      runtime,
      app: makeApp([runtime], {
        gzip: opts.gzip === true,
        daemonLog: opts.daemonLog,
      }),
    };
  }

  it('checks ownership before reusing a page or cursor after a move in a shared directory', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333331';
    const from = path.join(tmpDir, '星河');
    const to = path.join(tmpDir, '月海');
    const app = makeApp(
      [from, to].map((cwd, index) =>
        makeRuntime({
          workspaceId: index === 0 ? 'source' : 'target',
          workspaceCwd: cwd,
          primary: index === 0,
          trusted: true,
          runtimeBaseDir: runtimeDir,
        }),
      ),
    );
    const source = `/workspaces/source/session/${sessionId}`;
    const target = `/workspaces/target/session/${sessionId}`;
    await writeSessionTranscript(from, sessionId);
    const first = await request(app)
      .get(`${source}/transcript?limit=1`)
      .expect(200);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const turns = await request(app).get(`${source}/turn-index`).expect(200);
    expect(turns.body.snapshot).toEqual(expect.any(String));
    await request(app).get(`${target}/transcript`).expect(404);

    await new SessionService(from).moveSessionToProject(
      sessionId,
      new SessionService(to),
    );

    await request(app)
      .get(`${source}/transcript?limit=1`)
      .set('If-None-Match', first.headers['etag'])
      .expect(404);
    await request(app)
      .get(`${source}/transcript`)
      .query({ cursor: first.body.nextCursor })
      .expect(409);
    await request(app)
      .get(`${source}/turn-index`)
      .query({ snapshot: turns.body.snapshot })
      .expect(409);
    await request(app)
      .get(`${source}/transcript`)
      .query({ atRecordId: 'u1', snapshot: turns.body.snapshot })
      .expect(409);
    await request(app).get(`${source}/turns/u1/hooks`).expect(404);
    await request(app).get(`${source}/tool-calls?turnId=u1`).expect(404);
    const moved = await request(app).get(`${target}/transcript`).expect(200);
    expect(moved.text).toContain('hello');
    expect(moved.text).toContain('reply');
  });

  it('returns a weak ETag for turn-index and serves 304 without reading the transcript', async () => {
    const { sessionId, app } = setup();
    await writeSessionTranscript(workspaceCwd, sessionId);

    const first = await request(app).get(`/session/${sessionId}/turn-index`);
    expect(first.status).toBe(200);
    const etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.totalTurns).toBe(1);

    const readSpy = vi.spyOn(
      SessionTranscriptReader.prototype,
      'readTurnIndexPage',
    );
    const notModified = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .set('If-None-Match', etag);
    expect(notModified.status).toBe(304);
    expect(notModified.headers['etag']).toBe(etag);
    expect(notModified.headers['cache-control']).toBe('no-store');
    expect(notModified.text).toBe('');
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('returns a weak ETag for transcript and serves 304 without reading the transcript', async () => {
    const { sessionId, app } = setup();
    await writeSessionTranscript(workspaceCwd, sessionId);

    const first = await request(app).get(
      `/session/${sessionId}/transcript?direction=backward`,
    );
    expect(first.status).toBe(200);
    const etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    expect(first.headers['cache-control']).toBe('no-store');

    const readSpy = vi.spyOn(SessionTranscriptReader.prototype, 'readPage');
    const notModified = await request(app)
      .get(`/session/${sessionId}/transcript?direction=backward`)
      .set('If-None-Match', etag);
    expect(notModified.status).toBe(304);
    expect(notModified.headers['etag']).toBe(etag);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('invalidates transcript responses on sidecar-only changes', async () => {
    const { sessionId, app } = setup();
    const file = await writeSessionTranscript(workspaceCwd, sessionId);
    const sidecar = path.join(
      path.dirname(file),
      `${sessionId}.telemetry.json`,
    );
    const url = `/session/${sessionId}/transcript`;
    const first = await request(app).get(url).expect(200);
    const read = vi.spyOn(SessionTranscriptReader.prototype, 'readPage');
    await fs.writeFile(sidecar, '\n');
    const second = await request(app)
      .get(url)
      .set('If-None-Match', first.headers['etag'])
      .expect(200);
    expect(second.headers['etag']).not.toBe(first.headers['etag']);
    await fs.appendFile(sidecar, '\n');
    const third = await request(app).get(url).expect(200);
    expect(third.headers['etag']).not.toBe(second.headers['etag']);
    expect(read).toHaveBeenCalledTimes(2);
    await fs.unlink(sidecar);
    await request(app)
      .get(url)
      .set('If-None-Match', third.headers['etag'])
      .expect(200);
  });

  it('invalidates the ETag when the transcript changes and varies by query', async () => {
    const { sessionId, app } = setup();
    const filePath = await writeSessionTranscript(workspaceCwd, sessionId);

    const first = await request(app).get(`/session/${sessionId}/turn-index`);
    expect(first.status).toBe(200);
    const firstEtag = first.headers['etag'] as string;

    const limited = await request(app).get(
      `/session/${sessionId}/turn-index?limit=1`,
    );
    expect(limited.status).toBe(200);
    expect(limited.headers['etag']).not.toBe(firstEtag);

    await fs.appendFile(
      filePath,
      `${JSON.stringify({
        uuid: 'u2',
        parentUuid: 'a1',
        sessionId,
        timestamp: '2026-12-07T00:01:00.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.29.5',
        message: { role: 'user', parts: [{ text: 'second turn' }] },
      })}\n`,
      'utf8',
    );
    const changed = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .set('If-None-Match', firstEtag);
    expect(changed.status).toBe(200);
    expect(changed.body.totalTurns).toBe(2);
    expect(changed.headers['etag']).not.toBe(firstEtag);
  });

  it('serves repeated identical requests from the bounded response cache', async () => {
    const { sessionId, app } = setup();
    await writeSessionTranscript(workspaceCwd, sessionId);

    const first = await request(app).get(`/session/${sessionId}/turn-index`);
    expect(first.status).toBe(200);

    const readSpy = vi.spyOn(
      SessionTranscriptReader.prototype,
      'readTurnIndexPage',
    );
    const second = await request(app).get(`/session/${sessionId}/turn-index`);
    expect(second.status).toBe(200);
    expect(second.headers['etag']).toBe(first.headers['etag']);
    expect(second.body).toEqual(first.body);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('coalesces concurrent turn-index reads and flushes into one bridge call', async () => {
    const { sessionId, runtime, app } = setup({ live: true });
    await writeSessionTranscript(workspaceCwd, sessionId);
    const flushMock = vi.fn(async (_sessionId: string) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    runtime.bridge.flushSessionTranscript = flushMock;
    const readSpy = vi.spyOn(
      SessionTranscriptReader.prototype,
      'readTurnIndexPage',
    );

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app).get(`/session/${sessionId}/turn-index`),
      ),
    );
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers['etag']).toBe(responses[0]!.headers['etag']);
    }
    expect(flushMock).toHaveBeenCalledTimes(1);
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it('serves weak ETags and 304 on workspace-qualified routes', async () => {
    const { sessionId, app } = setup();
    await writeSessionTranscript(workspaceCwd, sessionId);

    for (const [suffix, methodName] of [
      ['turn-index', 'readTurnIndexPage'],
      ['transcript?direction=backward', 'readPage'],
    ] as const) {
      const url = `/workspaces/primary/session/${sessionId}/${suffix}`;
      const first = await request(app).get(url);
      expect(first.status).toBe(200);
      const etag = first.headers['etag'] as string;
      expect(etag).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
      const spy = vi.spyOn(SessionTranscriptReader.prototype, methodName);
      const notModified = await request(app)
        .get(url)
        .set('If-None-Match', etag);
      expect(notModified.status).toBe(304);
      expect(notModified.headers['etag']).toBe(etag);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('reuses a fresh idle live flush but always flushes while a prompt is active', async () => {
    const idle = setup({ live: true, active: false });
    await writeSessionTranscript(workspaceCwd, idle.sessionId);
    const idleFlush = vi.fn(async () => {});
    idle.runtime.bridge.flushSessionTranscript = idleFlush;
    expect(
      (await request(idle.app).get(`/session/${idle.sessionId}/turn-index`))
        .status,
    ).toBe(200);
    expect(
      (await request(idle.app).get(`/session/${idle.sessionId}/turn-index`))
        .status,
    ).toBe(200);
    expect(idleFlush).toHaveBeenCalledTimes(1);

    const active = setup({ live: true, active: true });
    await writeSessionTranscript(workspaceCwd, active.sessionId);
    const activeFlush = vi.fn(async () => {});
    active.runtime.bridge.flushSessionTranscript = activeFlush;
    expect(
      (await request(active.app).get(`/session/${active.sessionId}/turn-index`))
        .status,
    ).toBe(200);
    expect(
      (await request(active.app).get(`/session/${active.sessionId}/turn-index`))
        .status,
    ).toBe(200);
    expect(activeFlush).toHaveBeenCalledTimes(2);
  });

  it('does not allow wildcard If-None-Match: * to bypass cold transcript validation', async () => {
    const { sessionId, app } = setup();
    await writeSessionTranscript(workspaceCwd, sessionId);
    const readSpy = vi.spyOn(SessionTranscriptReader.prototype, 'readPage');
    await request(app)
      .get(`/session/${sessionId}/transcript`)
      .set('If-None-Match', '*');
    // Cold wildcard must still read & validate the transcript instead of
    // short-circuiting from stat() alone.
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Once validated and cached, wildcard conditional requests can short-circuit.
    const second = await request(app)
      .get(`/session/${sessionId}/transcript`)
      .set('If-None-Match', '*');
    expect(second.status).toBe(304);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // A corrupt/foreign cold file must still fail validation under `*`.
    const foreign = setup();
    const foreignFile = await writeSessionTranscript(
      workspaceCwd,
      foreign.sessionId,
    );
    await fs.writeFile(
      foreignFile,
      `${JSON.stringify({
        uuid: 'u-foreign',
        parentUuid: null,
        sessionId: '550e8400-e29b-41d4-a716-446655449999',
        timestamp: '2026-12-16T00:00:00.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.30.3',
        message: { role: 'user', parts: [{ text: 'foreign' }] },
      })}\n`,
    );
    const rejected = await request(foreign.app)
      .get(`/session/${foreign.sessionId}/transcript`)
      .set('If-None-Match', '*');
    expect(rejected.status).not.toBe(304);
  });

  it('omits the transcript ETag and skips caching when the transcript mutates mid-read', async () => {
    const { sessionId, app } = setup();
    const file = await writeSessionTranscript(workspaceCwd, sessionId);
    const origReadPage = SessionTranscriptReader.prototype.readPage;
    let mutated = false;
    const spy = vi
      .spyOn(SessionTranscriptReader.prototype, 'readPage')
      .mockImplementation(async function (
        this: SessionTranscriptReader,
        ...args
      ) {
        const result = await origReadPage.apply(this, args);
        if (!mutated) {
          mutated = true;
          await fs.appendFile(file, '\n');
        }
        return result;
      });

    const midRace = await request(app).get(`/session/${sessionId}/transcript`);
    expect(midRace.status).toBe(200);
    expect(String(midRace.headers['etag'] ?? '')).not.toMatch(
      /tr-[A-Za-z0-9_-]{27}/,
    );

    const settled = await request(app).get(`/session/${sessionId}/transcript`);
    expect(settled.status).toBe(200);
    expect(settled.headers['etag']).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('omits the transcript ETag when only the telemetry sidecar mutates mid-read', async () => {
    const { sessionId, app } = setup();
    const file = await writeSessionTranscript(workspaceCwd, sessionId);
    const sidecar = path.join(
      path.dirname(file),
      `${sessionId}.telemetry.json`,
    );
    await fs.writeFile(sidecar, '\n');
    const origReadPage = SessionTranscriptReader.prototype.readPage;
    let mutated = false;
    const spy = vi
      .spyOn(SessionTranscriptReader.prototype, 'readPage')
      .mockImplementation(async function (
        this: SessionTranscriptReader,
        ...args
      ) {
        const result = await origReadPage.apply(this, args);
        if (!mutated) {
          mutated = true;
          await fs.appendFile(sidecar, '\n');
        }
        return result;
      });

    const midRace = await request(app).get(`/session/${sessionId}/transcript`);
    expect(midRace.status).toBe(200);
    expect(String(midRace.headers['etag'] ?? '')).not.toMatch(
      /tr-[A-Za-z0-9_-]{27}/,
    );

    const settled = await request(app).get(`/session/${sessionId}/transcript`);
    expect(settled.status).toBe(200);
    expect(settled.headers['etag']).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('calls getSessionSummary at most twice per transcript read and skips caching when activePrompt flips during flush', async () => {
    const { sessionId, app, runtime } = setup({ live: true, active: false });
    await writeSessionTranscript(workspaceCwd, sessionId);
    const summarySpy = vi.spyOn(runtime.bridge, 'getSessionSummary');

    const res = await request(app).get(
      `/workspaces/primary/session/${sessionId}/transcript`,
    );
    expect(res.status).toBe(200);
    expect(summarySpy).toHaveBeenCalledTimes(2);

    // Now test activePrompt flipping from true -> false during backward flush:
    // the response must omit the transcript ETag and must not be cached.
    const flipping = setup({ live: true, active: true });
    await writeSessionTranscript(workspaceCwd, flipping.sessionId);
    let activeNow = true;
    flipping.runtime.bridge.getSessionSummary = vi.fn(() =>
      liveSummary(flipping.sessionId, workspaceCwd, activeNow),
    );
    flipping.runtime.bridge.flushSessionTranscript = vi.fn(async () => {
      activeNow = false;
    });
    const flipped = await request(flipping.app).get(
      `/session/${flipping.sessionId}/transcript?direction=backward`,
    );
    expect(flipped.status).toBe(200);
    expect(String(flipped.headers['etag'] ?? '')).not.toMatch(
      /tr-[A-Za-z0-9_-]{27}/,
    );
  });

  it('keeps the weak ETag across gzip and serves 304 without re-reading', async () => {
    const { sessionId, app } = setup({ gzip: true });
    const file = await writeSessionTranscript(workspaceCwd, sessionId);
    const lines = await fs.readFile(file, 'utf8');
    await fs.writeFile(
      file,
      lines.replace('reply', `reply ${'long transcript body '.repeat(200)}`),
      'utf8',
    );

    const first = await request(app)
      .get(`/session/${sessionId}/transcript`)
      .set('Accept-Encoding', 'gzip');
    expect(first.status).toBe(200);
    expect(first.headers['content-encoding']).toBe('gzip');
    const etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);

    const readSpy = vi.spyOn(SessionTranscriptReader.prototype, 'readPage');
    const notModified = await request(app)
      .get(`/session/${sessionId}/transcript`)
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag);
    expect(notModified.status).toBe(304);
    expect(notModified.headers['etag']).toBe(etag);
    expect(readSpy).not.toHaveBeenCalled();

    const sidecar = path.join(
      path.dirname(file),
      `${sessionId}.telemetry.json`,
    );
    await fs.writeFile(sidecar, '\n');
    const changed = await request(app)
      .get(`/session/${sessionId}/transcript`)
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag);
    expect(changed.status).toBe(200);
    expect(changed.headers['content-encoding']).toBe('gzip');
    expect(changed.headers['etag']).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    expect(changed.headers['etag']).not.toBe(etag);
  });

  it('keeps GET /session/:id/transcript and workspace variant ETags stable across cold/live-idle transitions and volatile summary metadata churn', async () => {
    const { sessionId, runtime, app } = setup();
    await writeSessionTranscript(workspaceCwd, sessionId);
    const readSpy = vi.spyOn(SessionTranscriptReader.prototype, 'readPage');

    const cold = await request(app).get(`/session/${sessionId}/transcript`);
    expect(cold.status).toBe(200);
    const coldEtag = cold.headers['etag'];
    expect(coldEtag).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Transition cold -> live-idle and churn volatile summary metadata that
    // transcript responses never read or return.
    let tick = 1;
    vi.mocked(runtime.bridge.getSessionSummary).mockImplementation((id) => ({
      ...liveSummary(id, workspaceCwd, false),
      updatedAt: `2026-12-21T00:00:0${tick}.000Z`,
      recencyAt: `2026-12-21T00:00:0${tick}.000Z`,
      displayName: `Title ${tick}`,
      pendingPromptCount: tick,
      hasRunningBackgroundTasks: tick % 2 === 0,
    }));

    const liveIdle304 = await request(app)
      .get(`/session/${sessionId}/transcript`)
      .set('If-None-Match', coldEtag);
    expect(liveIdle304.status).toBe(304);
    expect(liveIdle304.headers['etag']).toBe(coldEtag);
    expect(readSpy).toHaveBeenCalledTimes(1);

    tick = 2;
    const churn304 = await request(app)
      .get(`/session/${sessionId}/transcript`)
      .set('If-None-Match', coldEtag);
    expect(churn304.status).toBe(304);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Workspace-scoped variant also serves 304 across summary metadata churn.
    const wsFirst = await request(app).get(
      `/workspaces/primary/session/${sessionId}/transcript`,
    );
    expect(wsFirst.status).toBe(200);
    const wsEtag = wsFirst.headers['etag'];
    expect(wsEtag).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    tick = 3;
    const wsSecond = await request(app)
      .get(`/workspaces/primary/session/${sessionId}/transcript`)
      .set('If-None-Match', wsEtag);
    expect(wsSecond.status).toBe(304);
    expect(readSpy).toHaveBeenCalledTimes(2);

    // Flipping activePrompt changes finalizeDangling and must invalidate ETag.
    vi.mocked(runtime.bridge.getSessionSummary).mockImplementation((id) =>
      liveSummary(id, workspaceCwd, true),
    );
    const active200 = await request(app)
      .get(`/session/${sessionId}/transcript`)
      .set('If-None-Match', coldEtag);
    expect(active200.status).toBe(200);
    expect(active200.headers['etag']).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    expect(active200.headers['etag']).not.toBe(coldEtag);
    expect(readSpy).toHaveBeenCalledTimes(3);
  });

  it('serves 304 without reading disk for validated content-dependent beforeRecordId queries even after body cache eviction', async () => {
    const { sessionId, app } = setup();
    await writeSessionTranscript(workspaceCwd, sessionId);
    const readSpy = vi.spyOn(SessionTranscriptReader.prototype, 'readPage');

    const initial = await request(app).get(
      `/session/${sessionId}/transcript?beforeRecordId=a1&limit=10`,
    );
    expect(initial.status).toBe(200);
    const etag = initial.headers['etag'];
    expect(etag).toMatch(/^W\/"tr-[A-Za-z0-9_-]{27}"$/);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Evict the original body entry by inserting one more distinct key than
    // TranscriptResponseCache holds; deriving the count from the cache
    // capacity keeps the premise true if the capacity is tuned later.
    for (let i = 1; i <= DEFAULT_MAX_ENTRIES + 1; i += 1) {
      const fill = await request(app).get(
        `/session/${sessionId}/transcript?limit=${10 + i}`,
      );
      expect(fill.status).toBe(200);
    }
    const readsBeforeConditional = readSpy.mock.calls.length;

    const revalidated = await request(app)
      .get(`/session/${sessionId}/transcript?beforeRecordId=a1&limit=10`)
      .set('If-None-Match', etag);
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers['etag']).toBe(etag);
    expect(readSpy).toHaveBeenCalledTimes(readsBeforeConditional);

    // Confirm the original body entry really is gone: an unconditional refetch
    // must read from disk again instead of being served by the body cache.
    const refetched = await request(app).get(
      `/session/${sessionId}/transcript?beforeRecordId=a1&limit=10`,
    );
    expect(refetched.status).toBe(200);
    expect(readSpy).toHaveBeenCalledTimes(readsBeforeConditional + 1);
  });

  it('logs structured warn diagnostics when /transcript rejects an unknown beforeRecordId with 400', async () => {
    const daemonLog = {
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as DaemonLogger;
    const { sessionId, app } = setup({ daemonLog });
    await writeSessionTranscript(workspaceCwd, sessionId);

    const res = await request(app).get(
      `/session/${sessionId}/transcript?beforeRecordId=nonexistent-record-anchor`,
    );

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: 'Invalid transcript cursor',
      code: 'invalid_transcript_cursor',
      sessionId,
    });
    expect(daemonLog.warn).toHaveBeenCalledWith('Invalid transcript cursor', {
      route: 'GET /session/:id/transcript',
      sessionId,
      errorType: 'InvalidSessionTranscriptCursorError',
      errorCode: 'invalid_transcript_cursor',
      anchorMode: 'before_record_id',
      hasSnapshot: false,
    });
    expect(daemonLog.error).not.toHaveBeenCalled();
  });
});
