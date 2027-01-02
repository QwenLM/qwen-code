/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tagListener } from '../local-control/listener-identity.js';
import {
  registerSessionSupervisorRoutes,
  SUPERVISOR_ROUTE_TIMEOUT_MS,
} from './session-supervisor.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { collectActivePrWatches } from './session-pr-watches.js';
import type { SupervisorSnapshot } from '../supervisor/snapshot.js';

vi.mock('./session-pr-watches.js', () => ({ collectActivePrWatches: vi.fn() }));

const selection = {
  modelServiceId: 'chosen',
  registryRouteKey: 'openai/chosen#endpoint',
  sessionIds: ['s'],
};
const evidence = { workspaceId: 'secondary', sessionId: 's', version: '1' };
const snapshot: SupervisorSnapshot = {
  ...evidence,
  state: 'idle',
  incomplete: false,
  prSignals: [],
};
const item = { ...evidence, category: 'waiting', reason: 'CI' };
const servers: Array<ReturnType<express.Application['listen']>> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function start(remote = false) {
  const app = express();
  app.use(express.json());
  const followUp = vi.fn(async () => ({ stopReason: 'end_turn' }));
  const cursor = vi.fn(() => 1);
  const watches = vi
    .mocked(collectActivePrWatches)
    .mockResolvedValue(new Map());
  const scope = {
    runtime: {
      workspaceId: 'secondary',
      trusted: true,
      bridge: {
        sendPrompt: followUp,
        getSessionEventEpoch: () => 'epoch',
        getSessionLastEventId: cursor,
        getSessionSummary: () => ({
          sessionId: 's',
          activeWorkState: 'idle',
          hasActivePrompt: false,
          pendingPromptCount: 0,
          pendingInteractionCount: 0,
        }),
      },
    } as unknown as WorkspaceRuntime,
    registryRouteKey: selection.registryRouteKey,
    modelRevision: 'chosen-v1',
    sessions: [{ ...snapshot }],
  };
  const read = vi
    .fn<() => Promise<typeof scope | undefined>>()
    .mockResolvedValue(scope);
  const triage = vi
    .fn<
      (_: typeof scope, signal: AbortSignal) => Promise<{ items: unknown[] }>
    >()
    .mockResolvedValue({ items: [item] });
  const lookup = vi
    .fn<() => WorkspaceRuntime | undefined>()
    .mockReturnValue(scope.runtime);
  const warn = vi.fn();
  const daemonLog = {
    info: vi.fn(),
    warn,
    error: vi.fn(),
    raw: vi.fn(),
    setPort: vi.fn(),
    getLogPath: () => '',
    getDaemonId: () => '',
    getStatus: vi.fn(),
    flush: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  registerSessionSupervisorRoutes(app, {
    archiveCoordinator: new SessionArchiveCoordinator(),
    isLiveSessionActive: () => false,
    workspaceRegistry: {
      getByWorkspaceId: lookup,
      resolveLiveSessionOwner: () => ({
        kind: 'found',
        runtime: scope.runtime,
      }),
    },
    daemonLog: daemonLog as never,
    runtimeToken: 'test',
    strictGate: (req, res, next) => {
      if (req.headers['x-deny']) res.sendStatus(401);
      else next();
    },
    readAuthorizedScope: read,
    triage,
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  tagListener(server, { kind: remote ? 'remote-access' : 'primary' });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/workspaces/secondary/session-supervisor/triage`;
  const post = (
    body: unknown = selection,
    headers = {},
    signal?: AbortSignal,
  ) =>
    fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
      signal,
    });
  const confirm = (body: unknown, headers = {}) =>
    fetch(url.replace('/triage', '/follow-up'), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  return {
    url,
    post,
    scope,
    read,
    triage,
    lookup,
    followUp,
    confirm,
    watches,
    cursor,
    warn,
  };
}

describe('Session Supervisor HTTP', () => {
  it('never reads on GET, strict denial, wrong token or remote listener', async () => {
    const { url, post, read, confirm, followUp } = await start();
    expect((await fetch(url)).status).toBe(404);
    expect((await post(selection, { 'x-deny': 'true' })).status).toBe(401);
    expect(
      (await post(selection, { Authorization: 'Bearer other' })).status,
    ).toBe(403);
    const body = {
      sessionId: 's',
      version: 'v',
      prompt: 'progress',
      confirmed: true,
    };
    expect((await confirm(body, { 'x-deny': 'true' })).status).toBe(401);
    expect(
      (await confirm(body, { Authorization: 'Bearer other' })).status,
    ).toBe(403);
    expect(followUp).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const remote = await start(true);
    expect((await remote.post()).status).toBe(403);
    expect((await remote.confirm(body)).status).toBe(403);
    expect(remote.followUp).not.toHaveBeenCalled();
    expect(remote.read).not.toHaveBeenCalled();
  });
  it('rejects extra data, duplicates, missing model and invalid sizes before lookup', async () => {
    const { post, read } = await start();
    for (const body of [
      { ...selection, messages: [] },
      { ...selection, workspaceId: 'primary' },
      { sessionIds: ['s'] },
      { ...selection, modelServiceId: ' ' },
      ...[
        [],
        ['s', 's'],
        [''],
        [1],
        Array.from({ length: 25 }, (_, i) => String(i)),
      ].map((sessionIds) => ({ ...selection, sessionIds })),
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(read).not.toHaveBeenCalled();
  });
  it('passes only explicit selection, checks twice and projects public fields at 24', async () => {
    const { post, scope, read, triage } = await start();
    const sessionIds = Array.from({ length: 24 }, (_, i) => String(i));
    scope.sessions = sessionIds.map((sessionId) => ({
      ...snapshot,
      sessionId,
    }));
    const items = sessionIds.map((sessionId) => ({ ...item, sessionId }));
    triage.mockResolvedValue({
      items: items.map((entry) => ({ ...entry, internal: 'private' })),
    });
    const body = { ...selection, sessionIds };
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ items });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledWith(
      scope.runtime,
      { ...body, workspaceId: 'secondary' },
      expect.any(AbortSignal),
    );
    expect(triage).toHaveBeenCalledExactlyOnceWith(
      scope,
      expect.any(AbortSignal),
    );
  });
  it('rejects missing, untrusted and replaced runtimes without primary fallback', async () => {
    const { post, lookup, scope, read, triage } = await start();
    lookup
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({ ...scope.runtime, trusted: false })
      .mockReturnValueOnce({ ...scope.runtime, workspaceId: 'primary' });
    for (let i = 0; i < 3; i++) expect((await post()).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledWith('secondary');
    triage.mockImplementationOnce(async () => {
      lookup.mockReturnValue({ ...scope.runtime });
      return { items: [item] };
    });
    expect((await post()).status).toBe(409);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('rejects an unpinned or replaced endpoint before inference', async () => {
    const { post, triage } = await start();
    expect(
      (await post({ ...selection, registryRouteKey: undefined })).status,
    ).toBe(400);
    expect(
      (await post({ ...selection, registryRouteKey: 'openai/chosen#old' }))
        .status,
    ).toBe(409);
    expect(triage).not.toHaveBeenCalled();
  });
  it('refuses unavailable or foreign evidence before inference', async () => {
    const { post, scope, read, triage } = await start();
    read.mockResolvedValueOnce(undefined);
    expect((await post()).status).toBe(403);
    read.mockResolvedValueOnce({
      ...scope,
      sessions: [{ ...snapshot, workspaceId: 'primary' }],
    });
    expect((await post()).status).toBe(403);
    expect(triage).not.toHaveBeenCalled();
  });
  it('discards results across revocation, runtime replacement, model and evidence changes', async () => {
    const { post, scope, read, triage } = await start();
    for (const latest of [
      undefined,
      { ...scope, runtime: { ...scope.runtime } },
      { ...scope, modelRevision: 'other' },
      { ...scope, sessions: [{ ...snapshot, version: '2' }] },
    ]) {
      read.mockResolvedValueOnce(scope).mockResolvedValueOnce(latest);
      const response = await post();
      expect(response.status).toBe(409);
      expect(await response.text()).not.toContain(item.reason);
    }
    expect(triage).toHaveBeenCalledTimes(4);
  });
  it('rejects wrong output identity, invalid category and private errors', async () => {
    const { post, triage } = await start();
    triage
      .mockResolvedValueOnce({ items: [{ ...item, sessionId: 'other' }] })
      .mockResolvedValueOnce({ items: [{ ...item, category: 'send' }] })
      .mockRejectedValueOnce(new Error('private'));
    expect((await post()).status).toBe(409);
    expect((await post()).status).toBe(502);
    const response = await post();
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain('private');
  });
  it('rejects unsupported or misplaced follow-up intents', async () => {
    const { post, triage } = await start();
    for (const patch of [
      { category: 'followup', followUpIntent: 'push' },
      { category: 'waiting', followUpIntent: 'clarify_blocker' },
    ]) {
      triage.mockResolvedValueOnce({ items: [{ ...item, ...patch }] });
      expect((await post()).status).toBe(502);
    }
  });
  it('neither issues nor redeems a token for analysis-only evidence', async () => {
    const { post, triage, confirm, followUp, scope } = await start();
    triage.mockResolvedValue({ items: [{ ...item, category: 'followup' }] });
    const [eligible] = (await (await post()).json()).items;
    expect(eligible.canFollowUp).toBe(true);
    scope.sessions[0].analysisOnly = true;
    expect(
      (
        await confirm({
          sessionId: 's',
          version: eligible.version,
          confirmed: true,
          prompt: 'progress',
        })
      ).status,
    ).toBe(409);
    const [readonly] = (await (await post()).json()).items;
    expect(readonly).toEqual({
      ...item,
      category: 'followup',
      excerpted: true,
    });
    triage.mockResolvedValueOnce({
      items: [{ ...item, category: 'completed', reason: 'Delivered' }],
    });
    const [completed] = (await (await post()).json()).items;
    expect(completed).toEqual({
      ...item,
      category: 'completed',
      reason: 'Delivered',
      excerpted: true,
    });
    expect(completed.canFollowUp).toBeUndefined();
    expect(
      (
        await confirm({
          sessionId: 's',
          version: completed.version,
          confirmed: true,
          prompt: 'progress',
        })
      ).status,
    ).toBe(409);
    expect(followUp).not.toHaveBeenCalled();
  });
  it('requires a current followup verdict and separate confirmation', async () => {
    const { post, triage, confirm, followUp } = await start();
    const body = {
      sessionId: 's',
      version: '1',
      prompt: 'progress',
      confirmed: true,
    };
    expect((await confirm(body)).status).toBe(409);
    triage.mockResolvedValueOnce({
      items: [
        { ...item, category: 'followup', followUpIntent: 'check_delivery' },
      ],
    });
    const { items } = await (await post()).json();
    expect(items[0].followUpIntent).toBe('check_delivery');
    expect(items[0].canFollowUp).toBe(true);
    expect((await confirm(body)).status).toBe(409);
    body.version = items[0].version;
    expect((await confirm({ ...body, confirmed: false })).status).toBe(400);
    expect(followUp).not.toHaveBeenCalled();
    const responses = await Promise.all([confirm(body), confirm(body)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await responses.find((r) => r.ok)?.json()).toEqual({
      status: 'sent',
    });
    expect((await confirm(body)).status).toBe(409);
    expect(followUp).toHaveBeenCalledExactlyOnceWith(
      's',
      { sessionId: 's', prompt: [{ type: 'text', text: 'progress' }] },
      undefined,
      expect.objectContaining({ userPrompt: true }),
    );
  });
  it('invalidates equal evidence on reanalysis and rejects model, watch and event changes', async () => {
    const { post, triage, confirm, followUp, scope, cursor, watches } =
      await start();
    triage.mockResolvedValue({ items: [{ ...item, category: 'followup' }] });
    const prepare = async () => ({
      sessionId: 's',
      confirmed: true,
      prompt: 'progress',
      version: (await (await post()).json()).items[0].version,
    });
    const first = await prepare();
    const second = await prepare();
    expect((await confirm(first)).status).toBe(409);
    scope.modelRevision = 'new';
    expect((await confirm(second)).status).toBe(409);
    const third = await prepare();
    cursor.mockReturnValue(2);
    expect((await confirm(third)).status).toBe(409);
    const fourth = await prepare();
    watches.mockResolvedValue(new Map([['s', new Set(['repo#1'])]]));
    expect((await confirm(fourth)).status).toBe(409);
    expect((await (await post()).json()).items[0].canFollowUp).toBeUndefined();
    expect(followUp).not.toHaveBeenCalled();
  });
  it('retains first-batch credentials through 100 sessions, without reissuing consumed tokens', async () => {
    const { post, scope, triage, confirm, followUp, warn } = await start();
    const ids = Array.from({ length: 100 }, (_, i) => (i ? `s${i}` : 's'));
    const evidenceVersion = 'hundred-session-round';
    let roundId = 'new';
    let version = '';
    for (let offset = 0; offset < 100; offset += 24) {
      const sessionIds = ids.slice(offset, offset + 24);
      scope.sessions = sessionIds.map((sessionId) => ({
        ...snapshot,
        version: evidenceVersion,
        sessionId,
      }));
      triage.mockResolvedValue({
        items: sessionIds.map((sessionId) => ({
          ...item,
          version: evidenceVersion,
          sessionId,
          category: 'followup',
        })),
      });
      const request = { ...selection, sessionIds, roundId };
      if (offset === 24) {
        triage.mockRejectedValueOnce(new Error('temporary'));
        expect((await post(request)).status).toBe(502);
        expect(warn).toHaveBeenCalledWith('session supervisor triage failed', {
          workspaceId: 'secondary',
          errorName: 'Error',
        });
      }
      const response = await post(request);
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.items).toHaveLength(sessionIds.length);
      if (!offset) {
        roundId = data.roundId;
        version = data.items[0].version;
        expect(roundId).toBeTruthy();
      } else expect(data.roundId).toBe(roundId);
    }
    expect(
      (await post({ ...selection, roundId, sessionIds: ['extra'] })).status,
    ).toBe(409);
    scope.sessions = [{ ...snapshot, version: evidenceVersion }];
    const body = { sessionId: 's', version, confirmed: true, prompt: 'check' };
    expect((await confirm(body)).status).toBe(200);
    expect((await confirm(body)).status).toBe(409);
    expect((await post({ ...selection, roundId })).status).toBe(409);
    expect(followUp).toHaveBeenCalledOnce();
    expect(triage).toHaveBeenCalledTimes(6);
  });
  it('retains the stop signal but rejects stale results after a rate limit', async () => {
    const { post, scope, triage, read } = await start();
    read.mockResolvedValueOnce(scope).mockResolvedValueOnce({
      ...scope,
      sessions: [{ ...snapshot, version: 'changed' }],
    });
    triage.mockResolvedValueOnce({
      items: [{ ...item, category: 'unknown', diagnostic: 'rateLimited' }],
    });
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Supervisor selection changed',
      diagnostic: 'rateLimited',
    });
  });
  it('reopens only model failures without replacing issued or consumed credentials', async () => {
    const { post, scope, triage, confirm } = await start();
    const version = 'partial-retry';
    const sessionIds = ['s', 'failed', 'uncertain', 'insufficient'];
    scope.sessions = sessionIds.map((sessionId) => ({
      ...snapshot,
      sessionId,
      version: sessionId === 's' ? version : snapshot.version,
    }));
    triage.mockResolvedValueOnce({
      items: [
        { ...item, version, category: 'followup' },
        ...sessionIds.slice(1).map((sessionId) => ({
          ...item,
          sessionId,
          category: 'unknown',
          diagnostic: sessionId === 'failed' ? 'rateLimited' : sessionId,
        })),
      ],
    });
    const { items, roundId } = await (
      await post({ ...selection, sessionIds })
    ).json();
    expect(roundId).toBeTruthy();
    expect(items[1].diagnostic).toBe('rateLimited');
    const send = (sessionIds: string[]) =>
      post({ ...selection, sessionIds, roundId });
    for (const key of ['s', 'uncertain', 'insufficient'])
      expect((await send(['failed', key])).status).toBe(409);
    scope.sessions = [{ ...snapshot, sessionId: 'failed' }];
    triage.mockResolvedValueOnce({ items: [{ ...item, sessionId: 'failed' }] });
    expect(await (await send(['failed'])).json()).toMatchObject({
      roundId,
      items: [{ category: 'waiting' }],
    });
    expect((await send(['failed'])).status).toBe(409);
    scope.sessions = [{ ...snapshot, version }];
    const body = {
      sessionId: 's',
      version: items[0].version,
      prompt: 'progress',
      confirmed: true,
    };
    expect((await confirm(body)).status).toBe(200);
    expect((await send(['s'])).status).toBe(409);
    expect((await confirm(body)).status).toBe(409);
    expect(triage).toHaveBeenCalledTimes(2);
  });
  it('rejects cross-model, duplicate, superseded and expired round use', async () => {
    const { post, scope, triage, confirm, followUp, read } = await start();
    const version = 'replacement-and-expiry';
    scope.sessions = [{ ...snapshot, version }];
    triage.mockResolvedValue({
      items: [{ ...item, version, category: 'followup' }],
    });
    const begin = async () => {
      const { roundId, items } = await (
        await post({ ...selection, roundId: 'new' })
      ).json();
      return {
        next: { ...selection, roundId, sessionIds: ['next'] },
        body: {
          sessionId: 's',
          version: items[0].version,
          confirmed: true,
          prompt: 'check',
        },
      };
    };
    const first = await begin();
    for (const patch of [
      { modelServiceId: 'other' },
      { registryRouteKey: 'other' },
      { sessionIds: ['s'] },
    ])
      expect((await post({ ...first.next, ...patch })).status).toBe(409);
    scope.sessions = [{ ...snapshot, sessionId: 'next' }];
    scope.modelRevision = 'changed';
    expect((await post(first.next)).status).toBe(409);
    scope.sessions = [{ ...snapshot, version }];
    scope.modelRevision = 'chosen-v1';
    const second = await begin();
    expect(second.next.roundId).not.toBe(first.next.roundId);
    expect(second.body.version).not.toBe(version);
    read.mockClear();
    expect((await post(first.next)).status).toBe(409);
    expect((await confirm(first.body)).status).toBe(409);
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 15 * 60_000);
    try {
      expect((await post(second.next)).status).toBe(409);
      expect((await confirm(second.body)).status).toBe(409);
    } finally {
      clock.mockRestore();
    }
    expect(read).not.toHaveBeenCalled();
    expect(triage).toHaveBeenCalledTimes(2);
    expect(followUp).not.toHaveBeenCalled();
  });
  it('allows a confirmed target to finish rechecking during a disjoint continuation', async () => {
    const { post, scope, read, triage, confirm, followUp } = await start();
    const version = 'concurrent-recheck';
    scope.sessions = [{ ...snapshot, version }];
    triage.mockResolvedValueOnce({
      items: [{ ...item, version, category: 'followup' }],
    });
    const { roundId, items } = await (
      await post({ ...selection, roundId: 'new' })
    ).json();
    const body = {
      sessionId: 's',
      version: items[0].version,
      confirmed: true,
      prompt: 'check',
    };
    let finishCheck!: () => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = () => resolve(scope);
        }),
    );
    const delivery = confirm(body);
    await vi.waitFor(() => expect(finishCheck).toBeDefined());
    const next = { ...scope, sessions: [{ ...snapshot, sessionId: 'next' }] };
    read.mockResolvedValue(next);
    let finishBatch!: () => void;
    triage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishBatch = () =>
            resolve({ items: [{ ...item, sessionId: 'next' }] });
        }),
    );
    const batch = post({ ...selection, roundId, sessionIds: ['next'] });
    await vi.waitFor(() => expect(finishBatch).toBeDefined());
    finishCheck();
    const response = await delivery;
    finishBatch();
    expect((await batch).status).toBe(200);
    expect(response.status).toBe(200);
    expect((await confirm(body)).status).toBe(409);
    expect(followUp).toHaveBeenCalledOnce();
  });
  it('blocks overlapping inference and aborts on disconnect', async () => {
    const { post, triage } = await start();
    const controller = new AbortController();
    triage.mockImplementationOnce(async (_, signal) => {
      await once(signal, 'abort');
      return { items: [item] };
    });
    const pending = post(selection, {}, controller.signal);
    await vi.waitFor(() => expect(triage).toHaveBeenCalledOnce());
    const stopped = once(triage.mock.calls[0][1], 'abort');
    expect((await post()).status).toBe(429);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await stopped;
    expect((await post()).status).toBe(200);
  });
  it('enforces the route-level total timeout boundary for multi-wave batches', async () => {
    expect(SUPERVISOR_ROUTE_TIMEOUT_MS).toBe(75_000);
    const { post, triage } = await start();
    let triageSignal!: AbortSignal;
    triage.mockImplementationOnce(async (_, signal) => {
      triageSignal = signal;
      await once(signal, 'abort');
      return { items: [item] };
    });
    const realSetTimeout = globalThis.setTimeout;
    let routeCallback: (() => void) | undefined;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === SUPERVISOR_ROUTE_TIMEOUT_MS) {
          routeCallback = () => fn(...args);
          return realSetTimeout(() => {}, 60_000);
        }
        return realSetTimeout(fn, ms, ...args);
      }) as typeof globalThis.setTimeout);
    try {
      const pending = post();
      await vi.waitFor(() => {
        expect(triageSignal).toBeDefined();
        expect(routeCallback).toBeDefined();
      });
      expect(triageSignal.aborted).toBe(false);
      routeCallback!();
      expect(triageSignal.aborted).toBe(true);
      const response = await pending;
      expect(response.status).toBe(504);
      expect(await response.json()).toEqual({ error: 'Supervisor timeout' });
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});
