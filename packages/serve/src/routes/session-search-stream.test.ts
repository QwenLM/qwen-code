/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import * as workspaceRuntime from '../workspace-route-runtime.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  registerSessionSearchStreamRoutes,
  sessionMatchesMetadata,
} from './session-search-stream.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

const listWorkspaceSessionsForResponse = vi.fn();
const searchWorkspaceSessionsForResponse = vi.fn();
const retirementFenced = vi.hoisted(() => vi.fn(() => false));

vi.mock('../server/session-list.js', () => ({
  listWorkspaceSessionsForResponse: (...args: unknown[]) =>
    listWorkspaceSessionsForResponse(...args),
  // Mirrors the production contract: results are streamed through onHit, one
  // per enriched row, so the route sees them exactly as the real function
  // would deliver them.
  searchWorkspaceSessionsForResponse: async (...args: unknown[]) => {
    const result = await searchWorkspaceSessionsForResponse(...args);
    const options = args[2] as
      | {
          onHit?: (row: unknown) => void | Promise<void>;
          onProgress?: (progress: {
            scannedFiles: number;
            totalFiles: number;
          }) => void;
        }
      | undefined;
    const progressFrames = (
      result as {
        progressFrames?: Array<{ scannedFiles: number; totalFiles: number }>;
      }
    ).progressFrames;
    if (options?.onProgress && progressFrames) {
      for (const progress of progressFrames) {
        options.onProgress(progress);
      }
    }
    if (options?.onHit) {
      for (const row of (result as { results: unknown[] }).results ?? []) {
        await options.onHit(row);
      }
    }
    return result;
  },
  isBridgeSessionRetirementFenced: retirementFenced,
}));
vi.mock('../server/worktree-root.js', () => ({
  resolveRuntimeWorktreeRootSetting: () => undefined,
}));
vi.mock('../sse-occupancy.js', () => ({
  checkSseAdmission: () => true,
  countSseStream: () => () => {},
}));

function makeRuntime(
  cwd: string,
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  return {
    workspaceId: `id-${cwd}`,
    workspaceCwd: cwd,
    sessionRuntimeBaseDir: `/base${cwd}`,
    primary: false,
    trusted: true,
    crossWorkspaceSessionReferences: true,
    routeFileSystemFactory: {} as WorkspaceRuntime['routeFileSystemFactory'],
    bridge: {} as WorkspaceRuntime['bridge'],
    ...overrides,
  } as WorkspaceRuntime;
}

function makeEntry(
  cwd: string,
  overrides: Partial<WorkspaceEntry> = {},
): WorkspaceEntry {
  const runtime = makeRuntime(cwd);
  return {
    workspaceId: runtime.workspaceId,
    workspaceCwd: cwd,
    primary: false,
    removable: true,
    internal: false,
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active',
    current: {
      generationId: 1,
      policyRevision: 'r1',
      runtime,
      guard: { id: 'g1', assertOpen: () => {}, close: () => {} },
    },
    configuredRevision: 'r1',
    appliedRevision: 'r1',
    ...overrides,
  } as WorkspaceEntry;
}

function makePrimaryEntry(cwd: string): WorkspaceEntry {
  const runtime = makeRuntime(cwd, { primary: true });
  return makeEntry(cwd, {
    primary: true,
    current: {
      generationId: 1,
      policyRevision: 'r1',
      runtime,
      guard: { id: 'g1', closed: false, assertOpen: () => {}, close: () => {} },
    },
  });
}

function makeRegistry(entries: WorkspaceEntry[]): WorkspaceRegistry {
  return {
    listEntries: () => entries.filter((entry) => !entry.internal),
    listAllEntries: () => entries,
    getPrimaryEntry: () => entries.find((entry) => entry.primary),
    getEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
  } as unknown as WorkspaceRegistry;
}

function makeApp(entries: WorkspaceEntry[]) {
  const app = express();
  app.use(express.json());
  registerSessionSearchStreamRoutes(app, {
    workspaceRegistry: makeRegistry(entries),
  });
  return app;
}

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(body: string): Frame[] {
  const frames: Frame[] = [];
  for (const block of body.split('\n\n')) {
    const event = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (!event || !data) continue;
    frames.push({ event, data: JSON.parse(data) as Record<string, unknown> });
  }
  return frames;
}

const session = (
  sessionId: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary =>
  ({ sessionId, workspaceCwd: '/a', ...extra }) as DaemonSessionSummary;

beforeEach(() => {
  listWorkspaceSessionsForResponse.mockReset().mockResolvedValue({
    sessions: [],
  });
  searchWorkspaceSessionsForResponse
    .mockReset()
    .mockResolvedValue({ results: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('sessionMatchesMetadata', () => {
  it('matches title, id, branch, worktree branch/slug, stacked PR numbers, and closing issue numbers', () => {
    const row = session('Abc-1', {
      displayName: 'Fix the Parser',
      branch: { name: 'Feat/Parser' },
      worktree: { slug: 'bold-pine', branch: 'wt/fix-ci' },
      prs: [
        { number: 9500, url: 'https://github.com/o/r/pull/9500' },
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          issues: [{ number: 7, url: 'https://github.com/o/r/issues/7' }],
        },
      ],
    } as Partial<DaemonSessionSummary>);
    expect(sessionMatchesMetadata(row, 'parser')).toBe(true);
    expect(sessionMatchesMetadata(row, 'abc-1')).toBe(true);
    expect(sessionMatchesMetadata(row, 'feat/parser')).toBe(true);
    expect(sessionMatchesMetadata(row, 'wt/fix-ci')).toBe(true);
    expect(sessionMatchesMetadata(row, 'bold-pine')).toBe(true);
    expect(sessionMatchesMetadata(row, '9500')).toBe(true);
    expect(sessionMatchesMetadata(row, '#9500')).toBe(true);
    expect(sessionMatchesMetadata(row, '9517')).toBe(true);
    expect(sessionMatchesMetadata(row, '#9517')).toBe(true);
    expect(sessionMatchesMetadata(row, '7')).toBe(true);
    expect(sessionMatchesMetadata(row, '#7')).toBe(true);
    // Partial PR/issue numbers must not match (mirrors sessionMatchesGitQuery).
    expect(sessionMatchesMetadata(row, '951')).toBe(false);
    expect(sessionMatchesMetadata(row, '70')).toBe(false);
    expect(sessionMatchesMetadata(row, 'nothing')).toBe(false);
    expect(sessionMatchesMetadata(session('plain'), 'anything')).toBe(false);
  });
});

describe('POST /sessions/search/stream', () => {
  it.each([
    [{}, 'invalid_search_query'],
    [{ q: '   ' }, 'invalid_search_query'],
    [{ q: 'a'.repeat(201) }, 'invalid_search_query'],
    [{ q: '', referencesOnly: false }, 'invalid_search_query'],
    [{ referencesOnly: true }, 'invalid_search_query'],
    [{ q: 1, referencesOnly: true }, 'invalid_search_query'],
    [{ q: 'x', referencesOnly: 'true' }, 'invalid_search_references_only'],
    [{ q: 'x', workspaces: [] }, 'invalid_search_workspaces'],
    [{ q: 'x', workspaces: [''] }, 'invalid_search_workspaces'],
    [
      { q: 'x', workspaces: ['/' + 'a'.repeat(4097)] },
      'invalid_search_workspaces',
    ],
    [{ q: 'x', workspaces: [1] }, 'invalid_search_workspaces'],
    [
      {
        q: 'x',
        workspaces: Array.from({ length: 257 }, (_, i) => `/w/${i}`),
      },
      'invalid_search_workspaces',
    ],
    [{ q: 'x', maxResults: 0 }, 'invalid_search_max_results'],
    [{ q: 'x', maxResults: 51 }, 'invalid_search_max_results'],
  ])('rejects %j with %s', async (body, code) => {
    const res = await request(makeApp([makeEntry('/a')]))
      .post('/sessions/search/stream')
      .send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(code);
  });

  it('pages past ineligible rows and spends the reference quota only on titles and IDs', async () => {
    const id = 'acdc4321-ffb0-433b-8952-000000000001';
    const row = session(id, {
      lastUserPromptAt: '2026-12-01T00:00:00Z',
      displayName: 'needle',
    });
    retirementFenced.mockReturnValueOnce(true);
    listWorkspaceSessionsForResponse
      .mockResolvedValueOnce({
        sessions: [
          { ...row, lastUserPromptAt: undefined },
          { ...row, isArchived: true },
          { ...row, sourceType: 'agent' },
          { ...row, sourceType: 'standalone' },
          { ...row, sourceType: 'default', sourceId: 'realtime_voice:1' },
          { ...row, sessionId: 'invalid' },
          { ...row, displayName: 'other', branch: { name: 'needle' } },
          { ...row, sessionId: id.replace('1-', '2-') },
        ],
        nextCursor: 'second',
      })
      .mockResolvedValueOnce({
        sessions: [row, { ...row, sessionId: id.replace('1-', '3-') }],
        nextCursor: 'third',
      });
    const res = await request(makeApp([makeEntry('/a')]))
      .post('/sessions/search/stream')
      .send({ q: 'Needle', referencesOnly: true, maxResults: 1 })
      .expect(200);
    const frames = parseSse(res.text);
    expect(listWorkspaceSessionsForResponse).toHaveBeenCalledTimes(2);
    expect(
      frames
        .filter((f) => f.event === 'metadata_hits')
        .map((f) => f.data['session']),
    ).toEqual([row]);
    expect(frames.filter((f) => f.event === 'workspace_done')).toHaveLength(1);
    expect(frames.at(-1)?.event).toBe('done');
    expect(frames.some((f) => f.data['stage'] === 'content')).toBe(false);
    expect(searchWorkspaceSessionsForResponse).not.toHaveBeenCalled();
  });

  it('excludes ineligible runtimes and discards a page on trust loss', async () => {
    const active = makeEntry('/a');
    const entries = [active];
    for (const [name, attributes] of Object.entries({
      unbound: { crossWorkspaceSessionReferences: false },
      untrusted: { trusted: false },
      ssh: { routeFileSystemFactory: { sshWorkspace: {} } },
      scratch: { provenance: 'managed-scratch' },
      live: { provenance: 'live-conversation' },
    })) {
      const entry = makeEntry('/' + name);
      Object.assign(entry.current!.runtime, attributes);
      entries.push(entry);
    }
    listWorkspaceSessionsForResponse.mockImplementationOnce(async () => {
      Object.assign(active.current!.runtime, { trusted: false });
      return {
        sessions: [
          session('acdc4321-ffb0-433b-8952-000000000001', {
            lastUserPromptAt: '2026-12-01T00:00:00Z',
          }),
        ],
      };
    });
    const res = await request(makeApp(entries))
      .post('/sessions/search/stream')
      .send({ q: '', referencesOnly: true })
      .expect(200);
    const frames = parseSse(res.text);
    expect(frames[0]!.data['workspaces']).toEqual([{ workspaceCwd: '/a' }]);
    expect(listWorkspaceSessionsForResponse).toHaveBeenCalledOnce();
    expect(frames.filter((f) => f.event === 'metadata_hits')).toHaveLength(0);
    expect(
      frames.filter((f) => f.event === 'workspace_done' && f.data['error']),
    ).toHaveLength(entries.length);
    expect(searchWorkspaceSessionsForResponse).not.toHaveBeenCalled();
  });

  it('streams metadata hits before content hits and reports per-workspace progress, timedOut, and truncated, including both flags on one workspace', async () => {
    const entries = [makeEntry('/a'), makeEntry('/b'), makeEntry('/c')];
    listWorkspaceSessionsForResponse.mockImplementation(
      async (_bridge: unknown, cwd: string) => ({
        sessions: [
          session(`${cwd}-title`, { displayName: 'needle title' }),
          session(`${cwd}-other`, { displayName: 'unrelated' }),
        ],
      }),
    );
    searchWorkspaceSessionsForResponse.mockImplementation(
      async (cwd: string) => ({
        results: [
          {
            session: session(`${cwd}-content`),
            snippet: 'a needle excerpt',
          },
        ],
        ...(cwd === '/b' ? { timedOut: true } : {}),
        ...(cwd === '/a' ? { truncated: true } : {}),
        ...(cwd === '/c' ? { timedOut: true, truncated: true } : {}),
      }),
    );
    const res = await request(makeApp(entries))
      .post('/sessions/search/stream')
      .send({ q: 'needle', workspaces: ['/a', '/b', '/c'] });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const frames = parseSse(res.text);
    const start = frames.find((frame) => frame.event === 'start');
    expect(start?.data['totalWorkspaces']).toBe(3);
    expect(start?.data['workspaces']).toEqual([
      { workspaceCwd: '/a' },
      { workspaceCwd: '/b' },
      { workspaceCwd: '/c' },
    ]);
    const metadata = frames.filter((frame) => frame.event === 'metadata_hits');
    expect(metadata.map((frame) => frame.data['workspaceCwd'])).toEqual([
      '/a',
      '/b',
      '/c',
    ]);
    const content = frames.filter((frame) => frame.event === 'content_hit');
    expect(content).toHaveLength(3);
    // Every metadata hit precedes every content hit: phase A completes first.
    const lastMetadata = frames.lastIndexOf(metadata[metadata.length - 1]!);
    const firstContent = frames.indexOf(content[0]!);
    expect(lastMetadata).toBeLessThan(firstContent);
    const done = frames.filter((frame) => frame.event === 'workspace_done');
    expect(done).toHaveLength(3);
    // Both flags are independent: one workspace can be partial AND capped.
    const both = done.find((f) => f.data['workspaceCwd'] === '/c');
    expect(both?.data['timedOut']).toBe(true);
    expect(both?.data['truncated']).toBe(true);
    expect(
      done.find((f) => f.data['workspaceCwd'] === '/b')?.data['timedOut'],
    ).toBe(true);
    expect(
      done.find((f) => f.data['workspaceCwd'] === '/a')?.data['timedOut'],
    ).toBe(undefined);
    expect(
      done.find((f) => f.data['workspaceCwd'] === '/a')?.data['truncated'],
    ).toBe(true);
    expect(
      done.find((f) => f.data['workspaceCwd'] === '/b')?.data['truncated'],
    ).toBe(undefined);
    expect(frames.at(-1)?.event).toBe('done');
    const progress = frames.filter((frame) => frame.event === 'progress');
    expect(progress.at(-1)?.data['completedWorkspaces']).toBe(3);
    expect(progress.at(-1)?.data['stage']).toBe('content');
  });

  it('stops metadata paging once a matching page reaches maxResults', async () => {
    listWorkspaceSessionsForResponse.mockImplementation(
      async (_bridge: unknown, _cwd: string, options: { cursor?: string }) => ({
        sessions: Array.from({ length: options.cursor ? 1 : 5 }, (_, index) =>
          session(`match-${options.cursor ?? 'first'}-${index}`, {
            displayName: 'needle in the title',
          }),
        ),
        nextCursor: 'unexpected-next-page',
      }),
    );
    const res = await request(makeApp([makeEntry('/a')]))
      .post('/sessions/search/stream')
      .send({ q: 'needle', maxResults: 1 });
    expect(res.status).toBe(200);
    const frames = parseSse(res.text);
    expect(
      frames.filter((frame) => frame.event === 'metadata_hits'),
    ).toHaveLength(1);
    expect(listWorkspaceSessionsForResponse).toHaveBeenCalledOnce();
  });

  it('forwards bounded helper threads and never exceeds three concurrent workspaces', async () => {
    const entries = ['/a', '/b', '/c', '/d'].map((cwd) => makeEntry(cwd));
    let active = 0;
    let peak = 0;
    const threads: number[] = [];
    searchWorkspaceSessionsForResponse.mockImplementation(
      async (_cwd: string, _q: string, options: { threads?: number }) => {
        threads.push(options.threads ?? 0);
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return { results: [] };
      },
    );
    await request(makeApp(entries))
      .post('/sessions/search/stream')
      .send({ q: 'needle' });
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    expect(threads).toEqual([6, 6, 6, 6]);
  });

  it.each([
    ['unknown', makePrimaryEntry('/a'), '/missing', 'workspace_not_found'],
    [
      'untrusted secondary',
      makePrimaryEntry('/a'),
      '/b',
      'untrusted_workspace',
    ],
    ['draining', makePrimaryEntry('/a'), '/b', 'workspace_unavailable'],
  ])(
    'reports %s per workspace without falling back to primary',
    async (_label, primaryEntry, selector, code) => {
      const secondary =
        code === 'untrusted_workspace'
          ? makeEntry('/b', {
              current: {
                generationId: 1,
                policyRevision: 'r1',
                runtime: makeRuntime('/b', { trusted: false }),
                guard: { id: 'g', assertOpen: () => {}, close: () => {} },
              },
            } as Partial<WorkspaceEntry>)
          : makeEntry('/b', {
              state: code === 'workspace_unavailable' ? 'draining' : 'active',
            });
      const entries = [primaryEntry, secondary];
      const res = await request(makeApp(entries))
        .post('/sessions/search/stream')
        .send({ q: 'needle', workspaces: [selector] });
      const frames = parseSse(res.text);
      const start = frames.find((frame) => frame.event === 'start');
      expect(start?.data['totalWorkspaces']).toBe(0);
      const done = frames.find((frame) => frame.event === 'workspace_done');
      expect(done?.data['workspaceCwd']).toBe(selector);
      expect((done?.data['error'] as Record<string, unknown>)['code']).toBe(
        code,
      );
      expect(listWorkspaceSessionsForResponse).not.toHaveBeenCalled();
      expect(searchWorkspaceSessionsForResponse).not.toHaveBeenCalled();
    },
  );

  it('refuses an untrusted primary workspace instead of searching it', async () => {
    const primary = makeEntry('/a', {
      primary: true,
      current: {
        generationId: 1,
        policyRevision: 'r1',
        runtime: makeRuntime('/a', { primary: true, trusted: false }),
        guard: { id: 'g', assertOpen: () => {}, close: () => {} },
      },
    } as Partial<WorkspaceEntry>);
    const res = await request(makeApp([primary]))
      .post('/sessions/search/stream')
      .send({ q: 'needle', workspaces: ['/a'] });
    const frames = parseSse(res.text);
    expect(
      frames.find((f) => f.event === 'start')?.data['totalWorkspaces'],
    ).toBe(0);
    const done = frames.find((f) => f.event === 'workspace_done');
    expect((done?.data['error'] as Record<string, unknown>)['code']).toBe(
      'untrusted_workspace',
    );
    expect(searchWorkspaceSessionsForResponse).not.toHaveBeenCalled();
  });

  it('reports a removed workspace as unavailable', async () => {
    const entries = [makeEntry('/a'), makeEntry('/b', { state: 'removed' })];
    const res = await request(makeApp(entries))
      .post('/sessions/search/stream')
      .send({ q: 'needle', workspaces: ['/b'] });
    const frames = parseSse(res.text);
    const done = frames.find((frame) => frame.event === 'workspace_done');
    expect((done?.data['error'] as Record<string, unknown>)['code']).toBe(
      'workspace_unavailable',
    );
  });

  it('stops resolving selectors when the socket closes during lookup', async () => {
    const app = express();
    let disconnect!: () => void;
    app.use(express.json(), (_req, res, next) => {
      disconnect = () => res.destroy();
      next();
    });
    registerSessionSearchStreamRoutes(app, {
      workspaceRegistry: makeRegistry([]),
    });
    const resolve = vi
      .spyOn(workspaceRuntime, 'resolveWorkspaceEntryBySelectorAsync')
      .mockImplementation(async () => {
        disconnect();
        return undefined;
      });
    await expect(
      request(app)
        .post('/sessions/search/stream')
        .send({ q: 'needle', workspaces: ['/a', '/b'] }),
    ).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(resolve).toHaveBeenCalledOnce();
    expect(listWorkspaceSessionsForResponse).not.toHaveBeenCalled();
  });

  it('aborts the scan signal when the client closes the stream', async () => {
    let captured: AbortSignal | undefined;
    let started!: () => void;
    const scanStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    searchWorkspaceSessionsForResponse.mockImplementation(
      async (
        _cwd: string,
        _q: string,
        _options: unknown,
        readOptions: { signal?: AbortSignal },
      ) => {
        captured = readOptions.signal;
        started();
        await new Promise<void>((resolve) => {
          readOptions.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        return { results: [] };
      },
    );
    const app = makeApp([makeEntry('/a')]);
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const controller = new AbortController();
      const pending = fetch(`http://127.0.0.1:${port}/sessions/search/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: 'needle' }),
        signal: controller.signal,
      }).catch(() => undefined);
      await scanStarted;
      const aborted = new Promise<void>((resolve) => {
        if (captured?.aborted) resolve();
        else
          captured?.addEventListener('abort', () => resolve(), { once: true });
      });
      controller.abort();
      await pending;
      // The server observes the socket close asynchronously after the client
      // abort resolves; wait for the route's own teardown rather than racing it.
      await aborted;
      expect(captured?.aborted).toBe(true);
    } finally {
      server.close();
    }
  });

  it('surfaces a per-workspace search failure without aborting the others', async () => {
    const entries = [makeEntry('/a'), makeEntry('/b')];
    searchWorkspaceSessionsForResponse.mockImplementation(
      async (cwd: string) => {
        if (cwd === '/a') throw new Error('disk on fire');
        return { results: [] };
      },
    );
    const res = await request(makeApp(entries))
      .post('/sessions/search/stream')
      .send({ q: 'needle' });
    const frames = parseSse(res.text);
    const done = frames.filter((frame) => frame.event === 'workspace_done');
    expect(done).toHaveLength(2);
    expect(
      (
        done.find((f) => f.data['workspaceCwd'] === '/a')?.data[
          'error'
        ] as Record<string, unknown>
      )['code'],
    ).toBe('session_search_failed');
    expect(frames.at(-1)?.event).toBe('done');
  });

  it('emits strictly one workspace_done frame when metadata paging fails before content search', async () => {
    const entries = [makeEntry('/a'), makeEntry('/b')];
    listWorkspaceSessionsForResponse.mockImplementation(
      async (_bridge: unknown, cwd: string) => {
        if (cwd === '/a') throw new Error('catalog locked');
        return { sessions: [] };
      },
    );
    searchWorkspaceSessionsForResponse.mockImplementation(
      async (cwd: string) => ({
        results:
          cwd === '/a'
            ? [{ session: session('a-hit'), snippet: 'needle in a' }]
            : [],
      }),
    );
    const res = await request(makeApp(entries))
      .post('/sessions/search/stream')
      .send({ q: 'needle' });
    const frames = parseSse(res.text);
    const doneA = frames.filter(
      (frame) =>
        frame.event === 'workspace_done' && frame.data['workspaceCwd'] === '/a',
    );
    expect(doneA).toHaveLength(1);
    expect((doneA[0]!.data['error'] as Record<string, unknown>)['code']).toBe(
      'session_search_failed',
    );
    expect(
      frames.filter(
        (frame) =>
          frame.event === 'content_hit' && frame.data['workspaceCwd'] === '/a',
      ),
    ).toHaveLength(1);
    const progress = frames.filter((frame) => frame.event === 'progress');
    expect(progress.at(-1)?.data['completedWorkspaces']).toBe(2);
  });

  it('deduplicates selectors that resolve to the same workspace', async () => {
    const entries = [makeEntry('/a')];
    const res = await request(makeApp(entries))
      .post('/sessions/search/stream')
      .send({ q: 'needle', workspaces: ['/a', 'id-/a', '/a/'] });
    const frames = parseSse(res.text);
    expect(
      frames.find((f) => f.event === 'start')?.data['totalWorkspaces'],
    ).toBe(1);
    expect(frames.filter((f) => f.event === 'workspace_done')).toHaveLength(1);
    expect(searchWorkspaceSessionsForResponse).toHaveBeenCalledTimes(1);
  });

  it('validates and forwards sourceType to Phase A metadata listing', async () => {
    const bad = await request(makeApp([makeEntry('/a')]))
      .post('/sessions/search/stream')
      .send({ q: 'needle', sourceType: 'INVALID!' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('invalid_session_source');

    const ok = await request(makeApp([makeEntry('/a')]))
      .post('/sessions/search/stream')
      .send({ q: 'needle', sourceType: 'default' });
    expect(ok.status).toBe(200);
    expect(listWorkspaceSessionsForResponse).toHaveBeenCalledWith(
      expect.anything(),
      '/a',
      expect.objectContaining({
        archiveState: 'active',
        sortBy: 'recencyAt',
        sourceType: 'default',
      }),
      expect.anything(),
    );
  });

  it('forwards scanner scanned/total file progress frames over SSE', async () => {
    searchWorkspaceSessionsForResponse.mockResolvedValueOnce({
      results: [],
      progressFrames: [
        { scannedFiles: 12, totalFiles: 200 },
        { scannedFiles: 64, totalFiles: 200 },
      ],
    });
    const res = await request(makeApp([makeEntry('/a')]))
      .post('/sessions/search/stream')
      .send({ q: 'needle' });
    expect(res.status).toBe(200);
    const fileFrames = parseSse(res.text).filter(
      (frame) =>
        frame.event === 'progress' &&
        frame.data['stage'] === 'content' &&
        frame.data['totalFiles'] === 200,
    );
    expect(
      fileFrames.map((frame) => ({
        workspace: frame.data['activeWorkspace'],
        scanned: frame.data['scannedFiles'],
        total: frame.data['totalFiles'],
      })),
    ).toEqual([
      { workspace: '/a', scanned: 12, total: 200 },
      { workspace: '/a', scanned: 64, total: 200 },
    ]);
  });

  it.each([
    ['liveMergeFailed', { liveMergeFailed: true }],
    ['truncated', { truncated: true }],
  ])(
    'surfaces Phase A catalog %s as a workspace_done error without interrupting hits',
    async (_label, flag) => {
      listWorkspaceSessionsForResponse.mockResolvedValueOnce({
        sessions: [session('title-hit', { displayName: 'needle title' })],
        ...flag,
      });
      const res = await request(makeApp([makeEntry('/a')]))
        .post('/sessions/search/stream')
        .send({ q: 'needle' });
      const frames = parseSse(res.text);
      expect(
        frames.filter((frame) => frame.event === 'metadata_hits'),
      ).toHaveLength(1);
      const done = frames.filter((frame) => frame.event === 'workspace_done');
      expect(done).toHaveLength(1);
      expect((done[0]!.data['error'] as Record<string, unknown>)['code']).toBe(
        'session_search_incomplete',
      );
    },
  );

  it('fails closed when a workspace leaves active state mid-search', async () => {
    const entryA = makeEntry('/a');
    searchWorkspaceSessionsForResponse.mockImplementation(async () => {
      entryA.state = 'draining';
      return {
        results: [{ session: session('stale-hit'), snippet: 'must not leak' }],
      };
    });
    const res = await request(makeApp([entryA]))
      .post('/sessions/search/stream')
      .send({ q: 'needle', workspaces: ['/a'] });
    const frames = parseSse(res.text);
    expect(frames.filter((f) => f.event === 'content_hit')).toHaveLength(0);
    const done = frames.filter((f) => f.event === 'workspace_done');
    expect(done).toHaveLength(1);
    expect((done[0]!.data['error'] as Record<string, unknown>)['code']).toBe(
      'workspace_unavailable',
    );
  });
});
