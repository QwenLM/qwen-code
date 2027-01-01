/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS as defaults,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { InboxPrSnapshot } from './case-result.js';
import {
  startDaemonInboxAgent,
  type InboxAgentAdapters,
} from './daemon-agent.js';
import {
  createInboxEpisodeStore,
  resolveInboxEpisodesFilePath,
} from './episode-store.js';
import type { InboxEvent } from './events.js';
import type { InboxAgentExecutor } from './executor.js';
import { listenForInboxTest } from './inbox-fixtures.test-helper.js';

const restrictedCapture = vi.hoisted(() => ({
  readAgentSettings: undefined as
    | (() => { mode: string; modelServiceId?: string })
    | undefined,
}));
vi.mock('./restricted-runtime.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./restricted-runtime.js')>();
  return {
    ...actual,
    createInboxRestrictedRuntime(
      deps: Parameters<typeof actual.createInboxRestrictedRuntime>[0],
    ) {
      restrictedCapture.readAgentSettings = deps.readAgentSettings;
      return actual.createInboxRestrictedRuntime(deps);
    },
  };
});

const auth = { Authorization: 'Bearer test' };
const base = '/daemon/inbox/agent';
let home: string;
let stop: () => Promise<void>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inbox-daemon-'));
  vi.stubEnv('QWEN_HOME', home);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  await stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
function event(id: string, workspaceId = 'a'): InboxEvent {
  return {
    id,
    version: `v-${id}`,
    workspaceId,
    sessionId: 's',
    summary: 'Signal',
    kind: 'permission_requested',
    occurredAt: 1,
  };
}
async function start(
  adapters?: InboxAgentAdapters,
  initialEvents: InboxEvent[] = [],
  capabilities?: {
    durable?: () => boolean;
    fingerprint?: (id: string) => string | undefined;
    refs?: () => ReadonlyArray<Pick<InboxEvent, 'id' | 'version'>>;
    closedIds?: () => readonly string[];
    resolvedPrAttention?: () => ReadonlyMap<string, string>;
    restored?: boolean;
  },
) {
  const app = express();
  app.use(express.json());
  const runtimes = ['a', 'b', 'hidden', 'internal'].map((workspaceId) => ({
    workspaceId,
    provenance: workspaceId === 'internal' ? 'live-conversation' : undefined,
    trusted: workspaceId !== 'hidden',
    generationGuard: { closed: false },
  }));
  const registry = {
    list: () => runtimes,
    getByWorkspaceId: (id: string) =>
      runtimes.find((r) => r.workspaceId === id),
  } as unknown as WorkspaceRegistry;
  const provider = {
    id: 'm',
    baseUrl: 'https://example.invalid/v1',
    envKey: 'LOCAL',
  };
  let events: InboxEvent[] = [...initialEvents];
  let notify: (() => void) | undefined;
  const agent = startDaemonInboxAgent(app, {
    registry,
    adapters,
    executor: {} as InboxAgentExecutor,
    runtimeToken: 'test',
    config: () => ({
      modelProviders: { openai: [provider] },
      env: { LOCAL: 'fixture' },
    }),
    auditFilePath: join(home, 'audit'),
    isClosing: () => false,
    strictGate(req, res, next) {
      if (req.header('Origin')) res.sendStatus(401);
      else next();
    },
    inbox: {
      current: () => events,
      prBinding: () => undefined,
      lookup: () => undefined,
      subscribe(fn) {
        notify = fn;
        return () => {
          notify = undefined;
        };
      },
      ...(capabilities
        ? {
            durable: capabilities.durable ?? (() => true),
            fingerprint: capabilities.fingerprint ?? (() => undefined),
            refs: capabilities.refs ?? (() => events),
            closedIds: capabilities.closedIds ?? (() => []),
            ...(capabilities.resolvedPrAttention
              ? { resolvedPrAttention: capabilities.resolvedPrAttention }
              : {}),
            restored: capabilities.restored ?? false,
          }
        : {}),
    },
  });
  stop = agent.stop;
  const api = request(await listenForInboxTest(app));
  const get = (path: string) =>
    api
      .get(base + path)
      .set(auth)
      .expect('Cache-Control', 'no-store');
  const patch = (revision: number, settings: object) =>
    api
      .patch(base + '/settings')
      .set(auth)
      .send({ revision, settings });
  return {
    api,
    get,
    patch,
    provider,
    runtimes,
    async enable() {
      const { body } = await get('/settings').expect(200);
      expect(body.workspaceIds).toEqual(['a', 'b']);
      const settings = {
        ...defaults,
        mode: 'automatic',
        modelServiceId: body.modelServiceIds[0],
        workspaceIds: ['a'],
      };
      return (await patch(body.revision, settings).expect(200)).body;
    },
    emit(...next: InboxEvent[]) {
      events = next;
      notify?.();
    },
    subscribed: () => !!notify,
  };
}

const makePrNotice = (): InboxEvent => ({
  id: 'pr',
  version: 'v1',
  workspaceId: 'a',
  sessionId: 's',
  summary: 'PR ready',
  kind: 'pr_ready_to_merge',
  occurredAt: 1,
});

it('gates status, refreshes operator settings without events and invalidates model replacements', async () => {
  const f = await start();
  await f.api
    .get(base + '/status')
    .set('Authorization', 'Bearer other')
    .expect(403);
  await f.get('/status').set('Origin', 'https://example.invalid').expect(401);
  expect((await f.get('/status')).body.mode).toBe('off');
  const view = await f.enable();
  f.provider.baseUrl = 'https://changed.invalid';
  await f.patch(view.revision, defaults).expect(409);
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent: defaults } }),
  );
  await vi.advanceTimersByTimeAsync(5000);
  f.emit(event('ignored'));
  expect((await f.get('/status')).body.mode).toBe('off');
  expect((await f.get('/cases')).body.items).toEqual([]);
  await stop();
  expect(f.subscribed()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('baselines each workspace and hides cases after trust loss', async () => {
  const f = await start();
  const view = await f.enable();
  const b = event('backlog', 'b');
  f.emit(event('fresh'), b, event('private', 'hidden'));
  await f.api
    .post(base + '/preview')
    .set(auth)
    .send({
      settings: { ...view.settings, workspaceIds: ['b'] },
      eventRefs: [{ id: b.id, version: b.version }],
    })
    .expect(403);
  await f
    .patch(view.revision, { ...view.settings, workspaceIds: ['a', 'b'] })
    .expect(200);
  const items = (await f.get('/cases')).body.items;
  expect(items).toMatchObject([{ workspaceId: 'a', state: 'awaiting_user' }]);
  f.runtimes[0]!.generationGuard.closed = true;
  await f.get(`/cases/${items[0].id}`).expect(404);
  expect((await f.get('/cases')).body.items).toEqual([]);
  const denied = await f.get('/settings').expect(403);
  expect(denied.body.settings).toBeUndefined();
  await f.patch(denied.body.revision, defaults).expect(200);
  expect(readFileSync(join(home, 'audit.runner'), 'utf8')).not.toContain(
    'private',
  );
});

it('forwards collector durability to the runner', async () => {
  let durable = true;
  const f = await start(undefined, [], { durable: () => durable });
  await f.enable();
  durable = false;
  const held = event('held');
  f.emit(held);
  expect((await f.get('/cases')).body.items).toEqual([]);
  expect((await f.get('/status')).body.queued).toBe(0);
  durable = true;
  f.emit(held);
  expect((await f.get('/cases')).body.items).toMatchObject([
    { state: 'awaiting_user' },
  ]);
});

it('forwards collector fingerprints across restart so cancelled notices do not re-open', async () => {
  const adapters = {
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
  };
  const fingerprint = (id: string) => (id === 'pr' ? 'fp-1' : undefined);
  const notice = makePrNotice();
  const first = await start(adapters, [], { fingerprint, restored: false });
  await first.enable();
  first.emit(notice);
  const item = (await first.get('/cases')).body.items[0];
  expect(item).toMatchObject({
    state: 'awaiting_user',
    eventRefs: [{ id: 'pr', version: 'v1' }],
  });
  await first.api
    .post(`${base}/cases/${item.id}/decision`)
    .set(auth)
    .send({ revision: item.revision, choice: 'cancel' })
    .expect(200);
  await stop();
  const second = await start(adapters, [{ ...notice, version: 'v2' }], {
    fingerprint,
    restored: false,
  });
  const items = (await second.get('/cases')).body.items;
  expect(items).toMatchObject([{ id: item.id, state: 'cancelled' }]);
  expect(items).toHaveLength(1);
});

it('realigns open case refs with recovered seen versions through daemon wiring', async () => {
  const adapters = {
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
  };
  const fingerprint = (id: string) => (id === 'pr' ? 'fp-1' : undefined);
  const attention: InboxEvent = {
    id: 'pr',
    version: 'v1',
    workspaceId: 'a',
    sessionId: 's',
    summary: 'PR attention',
    kind: 'pr_attention',
    occurredAt: 1,
  };
  const first = await start(adapters, [], { fingerprint, restored: false });
  await first.enable();
  first.emit(attention);
  const before = (await first.get('/cases')).body.items[0];
  expect(before).toMatchObject({
    state: 'pending',
    eventRefs: [{ id: 'pr', version: 'v1' }],
  });
  await stop();
  const second = await start(adapters, [], { fingerprint, restored: false });
  expect((await second.get('/cases')).body.items).toMatchObject([
    {
      id: before.id,
      state: 'pending',
      revision: before.revision,
      eventRefs: [{ id: 'pr', version: 'v1' }],
    },
  ]);
  second.emit({ ...attention, version: 'v2' });
  const items = (await second.get('/cases')).body.items;
  expect(items).toMatchObject([
    {
      id: before.id,
      state: 'pending',
      revision: before.revision,
      eventRefs: [{ id: 'pr', version: 'v2' }],
    },
  ]);
  expect(items).toHaveLength(1);
});

it('dedups a cold-start late notice and admits a real close and reopen', async () => {
  const adapters = {
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
  };
  const fingerprint = (id: string) => (id === 'pr' ? 'fp-1' : undefined);
  const notice = makePrNotice();
  const first = await start(adapters, [], { fingerprint, restored: false });
  await first.enable();
  first.emit(notice);
  const item = (await first.get('/cases')).body.items[0];
  await first.api
    .post(`${base}/cases/${item.id}/decision`)
    .set(auth)
    .send({ revision: item.revision, choice: 'cancel' })
    .expect(200);
  await stop();
  const second = await start(adapters, [], { fingerprint, restored: false });
  expect((await second.get('/cases')).body.items).toMatchObject([
    { id: item.id, state: 'cancelled' },
  ]);
  second.emit({ ...notice, version: 'v2' });
  expect((await second.get('/cases')).body.items).toMatchObject([
    { id: item.id, state: 'cancelled' },
  ]);
  expect((await second.get('/cases')).body.items).toHaveLength(1);
  second.emit();
  second.emit({ ...notice, version: 'v3' });
  const reopened = (await second.get('/cases')).body.items;
  expect(reopened).toHaveLength(2);
  expect(reopened).toContainEqual(
    expect.objectContaining({ id: item.id, state: 'cancelled' }),
  );
  expect(reopened).toContainEqual(
    expect.objectContaining({ state: 'awaiting_user' }),
  );
});

it('accepts a new notification when the fingerprint changes after a cold restart', async () => {
  const adapters = {
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
  };
  let currentFingerprint = 'fp-1';
  const fingerprint = (id: string) =>
    id === 'pr' ? currentFingerprint : undefined;
  const notice = makePrNotice();
  const first = await start(adapters, [], { fingerprint, restored: false });
  await first.enable();
  first.emit(notice);
  const item = (await first.get('/cases')).body.items[0];
  await first.api
    .post(`${base}/cases/${item.id}/decision`)
    .set(auth)
    .send({ revision: item.revision, choice: 'cancel' })
    .expect(200);
  await stop();
  currentFingerprint = 'fp-2';
  const second = await start(adapters, [], { fingerprint, restored: false });
  second.emit({ ...notice, version: 'v2' });
  const items = (await second.get('/cases')).body.items;
  expect(items).toHaveLength(2);
  expect(items).toContainEqual(
    expect.objectContaining({ id: item.id, state: 'cancelled' }),
  );
  expect(items).toContainEqual(
    expect.objectContaining({ state: 'awaiting_user' }),
  );
});

it('retries ref recovery after a transient case journal failure', async () => {
  const adapters = {
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
  };
  const fingerprint = (id: string) => (id === 'pr' ? 'fp-1' : undefined);
  const attention: InboxEvent = {
    id: 'pr',
    version: 'v1',
    workspaceId: 'a',
    sessionId: 's',
    summary: 'PR attention',
    kind: 'pr_attention',
    occurredAt: 1,
  };
  const first = await start(adapters, [], { fingerprint, restored: false });
  await first.enable();
  first.emit(attention);
  const before = (await first.get('/cases')).body.items[0];
  await stop();
  const second = await start(adapters, [], { fingerprint, restored: false });
  const casesFile = join(home, 'audit.cases');
  rmSync(casesFile);
  mkdirSync(casesFile);
  second.emit({ ...attention, version: 'v2' });
  expect((await second.get('/cases')).body.items).toMatchObject([
    {
      id: before.id,
      state: 'pending',
      revision: before.revision,
      eventRefs: [{ id: 'pr', version: 'v1' }],
    },
  ]);
  expect(
    JSON.parse(readFileSync(join(home, 'audit.runner'), 'utf8')).seen,
  ).toContain(JSON.stringify(['pr', 'v1']));
  rmSync(casesFile, { recursive: true, force: true });
  second.emit({ ...attention, version: 'v2' });
  const items = (await second.get('/cases')).body.items;
  expect(items).toMatchObject([
    {
      id: before.id,
      state: 'pending',
      revision: before.revision,
      eventRefs: [{ id: 'pr', version: 'v2' }],
    },
  ]);
  expect(items).toHaveLength(1);
  expect((await second.get('/status')).body.lastError).toBeUndefined();
});

it('admits a reopen after a cold-start close observation', async () => {
  const adapters = {
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
  };
  const fingerprint = (id: string) => (id === 'pr' ? 'fp-1' : undefined);
  const notice = makePrNotice();
  const first = await start(adapters, [], { fingerprint, restored: false });
  await first.enable();
  first.emit(notice);
  const item = (await first.get('/cases')).body.items[0];
  await first.api
    .post(`${base}/cases/${item.id}/decision`)
    .set(auth)
    .send({ revision: item.revision, choice: 'cancel' })
    .expect(200);
  await stop();
  let closed: string[] = [];
  const second = await start(adapters, [], {
    fingerprint,
    restored: false,
    closedIds: () => closed,
  });
  closed = ['pr'];
  second.emit();
  closed = [];
  second.emit({ ...notice, version: 'v2' });
  const items = (await second.get('/cases')).body.items;
  expect(items).toHaveLength(2);
  expect(items).toContainEqual(
    expect.objectContaining({ id: item.id, state: 'cancelled' }),
  );
  expect(items).toContainEqual(
    expect.objectContaining({ state: 'awaiting_user' }),
  );
});

it('keeps an unseen notice recovering across another admission and restart', async () => {
  const adapters = {
    resolvePr: (event: InboxEvent) => ({
      repository: 'github.com/o/r',
      pr: event.id === 'other' ? 8 : 7,
    }),
  };
  const fingerprint = (id: string) =>
    id === 'pr' ? 'fp-a' : id === 'other' ? 'fp-b' : undefined;
  const notice = makePrNotice();
  const other: InboxEvent = {
    id: 'other',
    version: 'w1',
    workspaceId: 'a',
    sessionId: 's',
    summary: 'PR attention',
    kind: 'pr_attention',
    occurredAt: 1,
  };
  const first = await start(adapters, [], { fingerprint, restored: false });
  await first.enable();
  first.emit(notice);
  const item = (await first.get('/cases')).body.items[0];
  await first.api
    .post(`${base}/cases/${item.id}/decision`)
    .set(auth)
    .send({ revision: item.revision, choice: 'cancel' })
    .expect(200);
  await stop();
  const second = await start(adapters, [], { fingerprint, restored: false });
  second.emit(other);
  expect((await second.get('/cases')).body.items).toMatchObject([
    { id: item.id, state: 'cancelled' },
    { state: 'pending' },
  ]);
  const journal = join(home, 'audit.runner');
  expect(JSON.parse(readFileSync(journal, 'utf8')).recovering).toEqual(['pr']);
  await stop();
  const third = await start(adapters, [other], { fingerprint, restored: true });
  third.emit(other, { ...notice, version: 'v2' });
  const items = (await third.get('/cases')).body.items;
  expect(items).toHaveLength(2);
  expect(items).toContainEqual(
    expect.objectContaining({ id: item.id, state: 'cancelled' }),
  );
  expect(items).toContainEqual(expect.objectContaining({ state: 'pending' }));
  expect(JSON.parse(readFileSync(journal, 'utf8'))).toMatchObject({
    recovering: [],
  });
});

it('recovers a persisted cold-start version after a case write failure and restart', async () => {
  const adapters = {
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
  };
  const fingerprint = (id: string) => (id === 'pr' ? 'fp-1' : undefined);
  const notice = makePrNotice();
  const first = await start(adapters, [], { fingerprint, restored: false });
  await first.enable();
  first.emit(notice);
  const item = (await first.get('/cases')).body.items[0];
  await first.api
    .post(`${base}/cases/${item.id}/decision`)
    .set(auth)
    .send({ revision: item.revision, choice: 'cancel' })
    .expect(200);
  await stop();
  const second = await start(adapters, [], { fingerprint, restored: false });
  const casesFile = join(home, 'audit.cases');
  const savedCases = readFileSync(casesFile, 'utf8');
  rmSync(casesFile);
  mkdirSync(casesFile);
  second.emit({ ...notice, version: 'v2' });
  await stop();
  rmSync(casesFile, { recursive: true, force: true });
  writeFileSync(casesFile, savedCases, { mode: 0o600 });
  const third = await start(adapters, [{ ...notice, version: 'v2' }], {
    fingerprint,
    restored: true,
  });
  const items = (await third.get('/cases')).body.items;
  expect(items).toMatchObject([{ id: item.id, state: 'cancelled' }]);
  const journal = JSON.parse(readFileSync(join(home, 'audit.runner'), 'utf8'));
  expect(journal.seen).toContain(JSON.stringify(['pr', 'v2']));
  expect(journal.recovering).toEqual([]);
});

it('retains unresolved PR versions across eviction and restart without blocking human notifications', async () => {
  const f = await start();
  const { settings } = await f.enable();
  const pr = { ...event('pr'), kind: 'pr_attention' };
  f.emit(pr, event('answer'));
  expect((await f.get('/status')).body).toMatchObject({
    queued: 1,
    callsLastHour: 0,
  });
  expect((await f.get('/cases')).body.items).toHaveLength(1);
  const journal = join(home, 'audit.runner');
  const data = readFileSync(journal, 'utf8');
  expect(JSON.parse(data).pending).toEqual([pr]);
  const preview = (id: string) =>
    f.api
      .post(base + '/preview')
      .set(auth)
      .send({ settings, eventRefs: [{ id, version: `v-${id}` }] });
  await preview('pr').expect(503);
  await preview('answer').expect(200);
  expect(readFileSync(journal, 'utf8')).toBe(data);
  await stop();
  const g = await start({
    resolvePr: () => ({ repository: 'github.com/o/r', pr: 1 }),
  });
  expect(JSON.parse(readFileSync(journal, 'utf8')).pending).toEqual([]);
  g.emit(pr);
  await vi.advanceTimersByTimeAsync(10000);
  expect((await g.get('/cases')).body.items).toMatchObject([
    { state: 'awaiting_user' },
    { state: 'pending', eventRefs: [{ id: 'pr', version: 'v-pr' }] },
  ]);
  expect((await g.get('/status')).body.callsLastHour).toBe(0);
});

it.each(['case', 'settings'])(
  'does not charge a residual snapshot on false, rejection or superseded %s refresh',
  async (change) => {
    let release!: (ok: boolean) => void;
    const refresh = vi
      .fn(async () => false)
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
      );
    const snapshot = vi.fn(
      () =>
        ({ repository: 'github.com/o/r', complete: false }) as InboxPrSnapshot,
    );
    const f = await start({
      resolvePr: () => ({ repository: 'github.com/o/r', pr: 1 }),
      snapshot,
      refresh,
    });
    await f.enable();
    const pr = { ...event('pr'), kind: 'pr_attention' };
    f.emit(pr);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10000);
    expect(refresh).toHaveBeenCalledTimes(2);
    if (change === 'case') f.emit({ ...pr, version: 'new' });
    else f.provider.baseUrl = 'https://replacement.invalid';
    release(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(snapshot).not.toHaveBeenCalled();
    expect((await f.get('/status')).body.callsLastHour).toBe(0);
    expect((await f.get('/cases')).body.items[0].state).toBe('pending');
    refresh.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await f.get('/status')).body.callsLastHour).toBe(1);
    expect((await f.get('/cases')).body.items[0].state).toBe('awaiting_user');
  },
);

it('retries each non-PR notification version independently after a failed write', async () => {
  const journal = join(home, 'audit.runner');
  const casesFile = join(home, 'audit.cases');
  const f = await start();
  await f.enable();
  mkdirSync(casesFile);
  const a: InboxEvent = {
    id: 'turn',
    version: 'A',
    workspaceId: 'a',
    sessionId: 's',
    kind: 'turn_errored',
    summary: 'Turn failed',
    occurredAt: 1,
  };
  f.emit(a);
  await vi.waitFor(() =>
    expect(JSON.parse(readFileSync(journal, 'utf8')).pending).toEqual([a]),
  );
  rmSync(casesFile, { recursive: true, force: true });
  const b: InboxEvent = {
    ...a,
    version: 'B',
    kind: 'turn_completed',
    summary: 'Turn completed',
  };
  f.emit(b);
  await vi.waitFor(async () =>
    expect((await f.get('/cases')).body.items).toHaveLength(2),
  );
  const items = (await f.get('/cases')).body.items;
  expect(
    items
      .map(
        (c: { eventRefs: Array<{ version: string }> }) =>
          c.eventRefs[0]!.version,
      )
      .sort(),
  ).toEqual(['A', 'B']);
  expect(
    items.every((c: { state: string }) => c.state === 'awaiting_user'),
  ).toBe(true);
  expect(JSON.parse(readFileSync(journal, 'utf8')).pending).toEqual([]);
});

it('retires superseded PR versions without blocking the bound current version', async () => {
  const journal = join(home, 'audit.runner');
  const pr = (version: string): InboxEvent => ({
    id: 'pr',
    version,
    workspaceId: 'a',
    sessionId: 's',
    summary: 'PR',
    kind: 'pr_attention',
    occurredAt: 1,
  });
  const a = pr('A');
  const first = await start({ resolvePr: () => undefined });
  await first.enable();
  first.emit(a);
  await vi.waitFor(() =>
    expect(JSON.parse(readFileSync(journal, 'utf8')).pending).toEqual([a]),
  );
  await stop();
  const adapters = {
    resolvePr: (e: InboxEvent) =>
      e.version === 'B' ? { repository: 'github.com/o/r', pr: 7 } : undefined,
    snapshot: () => ({ repository: 'github.com/o/r' }) as InboxPrSnapshot,
    refresh: async () => true,
  };
  const second = await start(adapters);
  const b = pr('B');
  second.emit(b);
  await vi.waitFor(async () =>
    expect((await second.get('/cases')).body.items).toHaveLength(1),
  );
  const items = (await second.get('/cases')).body.items;
  expect(items[0].eventRefs).toEqual([{ id: 'pr', version: 'B' }]);
  await vi.advanceTimersByTimeAsync(10000);
  expect((await second.get('/status')).body.queued).toBe(0);
  const state = JSON.parse(readFileSync(journal, 'utf8'));
  expect(state.pending).toEqual([]);
  expect(state.missing).toContain(JSON.stringify(['pr', 'A']));
  await stop();
  const replay = await start({
    resolvePr: (e: InboxEvent) =>
      e.version === 'A' ? { repository: 'github.com/o/r', pr: 7 } : undefined,
    snapshot: () => ({ repository: 'github.com/o/r' }) as InboxPrSnapshot,
    refresh: async () => true,
  });
  replay.emit(a);
  await vi.advanceTimersByTimeAsync(10000);
  const kept = (await replay.get('/cases')).body.items;
  expect(kept).toHaveLength(1);
  expect(kept[0].eventRefs).toEqual([{ id: 'pr', version: 'B' }]);
  expect(JSON.parse(readFileSync(journal, 'utf8')).pending).toEqual([]);
});

it('keeps a newer PR version pending when only a retired snapshot returns after restart', async () => {
  const journal = join(home, 'audit.runner');
  const casesFile = join(home, 'audit.cases');
  const pr = (version: string): InboxEvent => ({
    id: 'pr',
    version,
    workspaceId: 'a',
    sessionId: 's',
    summary: 'PR',
    kind: 'pr_attention',
    occurredAt: 1,
  });
  const a = pr('A');
  const b = pr('B');
  const source = { repository: 'github.com/o/r', pr: 7 };
  const first = await start({ resolvePr: () => undefined });
  await first.enable();
  first.emit(a);
  await vi.waitFor(() =>
    expect(JSON.parse(readFileSync(journal, 'utf8')).pending).toEqual([a]),
  );
  await stop();

  const second = await start({
    resolvePr: (e: InboxEvent) => (e.version === 'B' ? source : undefined),
    snapshot: () => ({ repository: 'github.com/o/r' }) as InboxPrSnapshot,
    refresh: async () => true,
  });
  mkdirSync(casesFile);
  second.emit(b);
  await vi.waitFor(() => {
    const state = JSON.parse(readFileSync(journal, 'utf8'));
    expect(state.missing).toContain(JSON.stringify(['pr', 'A']));
    expect(state.pending.map((e: InboxEvent) => e.version)).toEqual(['B']);
  });
  await stop();
  rmSync(casesFile, { recursive: true, force: true });

  let bound = false;
  const third = await start(
    {
      resolvePr: (e: InboxEvent) =>
        e.version === 'A' || (bound && e.version === 'B') ? source : undefined,
      snapshot: () => ({ repository: 'github.com/o/r' }) as InboxPrSnapshot,
      refresh: async () => true,
    },
    [a],
  );
  await vi.advanceTimersByTimeAsync(10000);
  const waiting = JSON.parse(readFileSync(journal, 'utf8'));
  expect(waiting.pending.map((e: InboxEvent) => e.version)).toEqual(['B']);
  expect(waiting.missing).toContain(JSON.stringify(['pr', 'A']));
  expect(waiting.missing).not.toContain(JSON.stringify(['pr', 'B']));
  expect((await third.get('/cases')).body.items).toEqual([]);
  const status = (await third.get('/status')).body;
  expect(status.queued).toBe(1);
  expect(status.lastError).toBeUndefined();
  bound = true;
  third.emit(b);
  await vi.waitFor(async () =>
    expect((await third.get('/cases')).body.items).toHaveLength(1),
  );
  const items = (await third.get('/cases')).body.items;
  expect(items[0].eventRefs).toEqual([{ id: 'pr', version: 'B' }]);
  const accepted = JSON.parse(readFileSync(journal, 'utf8'));
  expect(accepted.pending).toEqual([]);
  expect(accepted.missing).toContain(JSON.stringify(['pr', 'A']));
});

it.each(['missing', 'seen', 'baseline'] as const)(
  'keeps a newer pending PR version when only a %s snapshot returns after restart',
  async (origin) => {
    const journal = join(home, 'audit.runner');
    const pr = (version: string): InboxEvent => ({
      id: 'pr',
      version,
      workspaceId: 'a',
      sessionId: 's',
      summary: 'PR',
      kind: 'pr_attention',
      occurredAt: 1,
    });
    const a = pr('A');
    const b = pr('B');
    const source = { repository: 'github.com/o/r', pr: 7 };
    const setup = await start();
    await setup.enable();
    await stop();
    const refA = JSON.stringify(['pr', 'A']);
    writeFileSync(
      journal,
      JSON.stringify({
        baseline: origin === 'baseline' ? [refA] : [],
        initialized: ['a'],
        seen: origin === 'seen' ? [refA] : [],
        pending: [b],
        ...(origin === 'missing' ? { missing: [refA] } : {}),
        calls: [],
        created: [],
      }),
      { mode: 0o600 },
    );
    let bound = false;
    const agent = await start(
      {
        resolvePr: (e: InboxEvent) =>
          e.version === 'A' || (bound && e.version === 'B')
            ? source
            : undefined,
        snapshot: () => ({ repository: 'github.com/o/r' }) as InboxPrSnapshot,
        refresh: async () => true,
      },
      [a],
    );
    await vi.advanceTimersByTimeAsync(10000);
    const waiting = JSON.parse(readFileSync(journal, 'utf8'));
    expect(waiting.pending.map((e: InboxEvent) => e.version)).toEqual(['B']);
    expect(waiting.missing ?? []).not.toContain(JSON.stringify(['pr', 'B']));
    expect((await agent.get('/cases')).body.items).toEqual([]);
    const status = (await agent.get('/status')).body;
    expect(status.queued).toBe(1);
    expect(status.lastError).toBeUndefined();
    bound = true;
    agent.emit(b);
    await vi.waitFor(async () =>
      expect((await agent.get('/cases')).body.items).toHaveLength(1),
    );
    const items = (await agent.get('/cases')).body.items;
    expect(items[0].eventRefs).toEqual([{ id: 'pr', version: 'B' }]);
  },
);

it('keeps a pre-enable baseline across an unrelated admission and restored restart', async () => {
  const adapters = {
    resolvePr: (event: InboxEvent) => ({
      repository: 'github.com/o/r',
      pr: event.id === 'other' ? 8 : 7,
    }),
  };
  const fingerprint = (id: string) =>
    id === 'pr' ? 'fp-a' : id === 'other' ? 'fp-b' : undefined;
  const a: InboxEvent = {
    id: 'pr',
    version: 'v1',
    workspaceId: 'a',
    sessionId: 's',
    summary: 'PR ready',
    kind: 'pr_ready_to_merge',
    occurredAt: 1,
  };
  const b: InboxEvent = {
    id: 'other',
    version: 'w1',
    workspaceId: 'a',
    sessionId: 's',
    summary: 'PR attention',
    kind: 'pr_attention',
    occurredAt: 1,
  };
  const c: InboxEvent = {
    id: 'third',
    version: 'x1',
    workspaceId: 'a',
    sessionId: 's',
    summary: 'PR attention',
    kind: 'pr_attention',
    occurredAt: 1,
  };
  const first = await start(adapters, [a], { fingerprint, restored: false });
  await first.enable();
  expect((await first.get('/cases')).body.items).toEqual([]);
  await stop();
  const journal = join(home, 'audit.runner');
  const second = await start(adapters, [], { fingerprint, restored: false });
  second.emit(b);
  expect((await second.get('/cases')).body.items).toMatchObject([
    { state: 'pending' },
  ]);
  expect(JSON.parse(readFileSync(journal, 'utf8')).recovering).toContain('pr');
  await stop();
  const third = await start(adapters, [b], { fingerprint, restored: true });
  third.emit(b, c);
  expect((await third.get('/cases')).body.items).toHaveLength(2);
  expect(JSON.parse(readFileSync(journal, 'utf8')).recovering).toContain('pr');
  third.emit(b, c, { ...a, version: 'v3' });
  const items = (await third.get('/cases')).body.items;
  expect(items).toHaveLength(2);
  expect(JSON.parse(readFileSync(journal, 'utf8')).recovering).toEqual([]);
});

it('isolates a damaged journal from settings and does not overwrite it', async () => {
  const file = join(home, 'audit.cases');
  writeFileSync(file, '{', { mode: 0o600 });
  const f = await start();
  await f.enable();
  await f.get('/cases').expect(503);
  await f.get('/status').expect(503);
  expect(readFileSync(file, 'utf8')).toBe('{');
});

it('returns a failure-review case to retryable awaiting_user when evidence cannot refresh', async () => {
  const head = 'a'.repeat(40);
  const casesFile = join(home, 'audit.cases');
  writeFileSync(
    casesFile,
    JSON.stringify([
      {
        failureReviewHead: head,
        case: {
          id: 'case-failure-review',
          correlationKey: JSON.stringify(['a', 'pr', 'github.com/o/r', 7]),
          workspaceId: 'a',
          eventRefs: [{ id: 'pr', version: 'v2' }],
          policyIds: [],
          state: 'pending',
          title: 'PR #7 failing CI',
          summary: 'PR #7 failing CI',
          revision: 4,
          attempts: 2,
          createdAt: 1,
          updatedAt: 0,
        },
        seen: [{ id: 'pr', version: 'v2' }],
        history: [],
        feedback: [],
        intents: [
          {
            key: 'key-failed',
            decisionId: 'dec-failed',
            action: 'dispatch_playbook',
            playbookId: 'diagnose_pr_readonly',
            head,
            failure: { id: 'failure-1', sessionId: 's', terminal: 'error' },
          },
        ],
        review: true,
      },
    ]),
    { mode: 0o600 },
  );
  const f = await start({
    refresh: async () => false,
    resolvePr: () => undefined,
  });
  await f.enable();
  await vi.waitFor(async () =>
    expect(
      (await f.get('/cases?state=awaiting_user')).body.items,
    ).toMatchObject([{ id: 'case-failure-review', state: 'awaiting_user' }]),
  );
  const held = (await f.get('/cases?state=awaiting_user')).body.items[0];
  expect(held.decision).toBeUndefined();
  expect(
    JSON.parse(readFileSync(casesFile, 'utf8'))[0].history.at(-1),
  ).toMatchObject({ state: 'awaiting_user', reason: 'dispatch_failed' });
  const retried = await f.api
    .post(`${base}/cases/case-failure-review/decision`)
    .set(auth)
    .send({ revision: held.revision, choice: 'retry' })
    .expect(200);
  expect(retried.body.state).toBe('pending');
});

it('auto-completes awaiting_user pr_attention when resolvedPrAttention clears and reopens on recurrence', async () => {
  const prEv: InboxEvent = {
    ...event('pr-ci'),
    kind: 'pr_attention',
    version: 'v1',
    summary: 'Pull request needs attention #7',
  };
  const ref = { id: prEv.id, version: prEv.version };
  const seeded = [
    {
      case: {
        id: 'case-awaiting-ci',
        correlationKey: JSON.stringify(['a', 'pr', 'github.com/o/r', 7]),
        workspaceId: 'a',
        eventRefs: [ref],
        policyIds: [],
        state: 'awaiting_user',
        title: 'PR #7 CI',
        summary: 'PR #7 CI',
        decision: {
          id: 'dec-ci-7',
          caseRevision: 2,
          action: 'dispatch_playbook',
          playbookId: 'fix_ci',
          targetSessionId: 's',
          settingsRevision: 1,
          reason: 'CI failed',
          expectedOutcome: 'CI green',
        },
        revision: 2,
        attempts: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      seen: [ref],
      history: [{ at: 2, state: 'awaiting_user', reason: 'assist' }],
      feedback: [],
      intents: [],
      review: false,
    },
  ];
  writeFileSync(join(home, 'audit.cases'), JSON.stringify(seeded), {
    mode: 0o600,
  });
  const resolved = new Map<string, string>();
  let durableFlag = true;
  const f = await start(
    {
      resolvePr: () => ({ repository: 'github.com/o/r', pr: 7 }),
      refresh: async () => true,
    },
    [],
    {
      resolvedPrAttention: () => new Map(resolved),
      durable: () => durableFlag,
    },
  );
  await f.enable();
  expect((await f.get('/cases?state=awaiting_user')).body.items).toMatchObject([
    { id: 'case-awaiting-ci', state: 'awaiting_user' },
  ]);
  resolved.set(prEv.id, prEv.version);
  durableFlag = false;
  f.emit();
  await new Promise((r) => setTimeout(r, 300));
  // Case completion must not outrun non-durable event removal on disk.
  expect((await f.get('/cases/case-awaiting-ci')).body.case.state).toBe(
    'awaiting_user',
  );
  durableFlag = true;
  f.emit();
  await vi.waitFor(async () =>
    expect((await f.get('/cases?state=awaiting_user')).body.items).toEqual([]),
  );
  const done = await f.get('/cases/case-awaiting-ci').expect(200);
  expect(done.body.case.state).toBe('completed');
  expect(done.body.history.at(-1)).toMatchObject({
    state: 'completed',
    reason: 'pr_attention_resolved',
  });
  resolved.clear();
  f.emit({ ...prEv, version: 'v2' });
  await vi.waitFor(async () => {
    const items = (await f.get('/cases')).body.items as Array<{
      id: string;
      state: string;
    }>;
    expect(items.some((c) => c.id !== 'case-awaiting-ci')).toBe(true);
  });
});

it('holds review-flagged cases during auto-settle and prunes unreferenced tombstones', async () => {
  const head = 'a'.repeat(40);
  const seedCase = (
    id: string,
    pr: number,
    refId: string,
    extra: Record<string, unknown> = {},
  ) => ({
    case: {
      id,
      correlationKey: JSON.stringify(['a', 'pr', 'github.com/o/r', pr]),
      workspaceId: 'a',
      eventRefs: [{ id: refId, version: 'v1' }],
      policyIds: [],
      state: 'awaiting_user',
      title: `PR #${pr}`,
      summary: `PR #${pr}`,
      revision: 2,
      attempts: 1,
      createdAt: 1,
      updatedAt: 2,
    },
    seen: [{ id: refId, version: 'v1' }],
    history: [{ at: 2, state: 'awaiting_user', reason: 'assist' }],
    feedback: [],
    intents: [],
    review: false,
    ...extra,
  });
  writeFileSync(
    join(home, 'audit.cases'),
    JSON.stringify([
      seedCase('case-settle', 7, 'pr-gone'),
      seedCase('case-review-hold', 8, 'pr-review', {
        failureReviewHead: head,
        case: {
          ...seedCase('case-review-hold', 8, 'pr-review').case,
          state: 'pending',
          revision: 4,
        },
        history: [],
        intents: [
          {
            key: 'k1',
            decisionId: 'd1',
            action: 'dispatch_playbook',
            head,
            failure: { id: 'f1', sessionId: 's', terminal: 'error' },
          },
        ],
        review: true,
      }),
    ]),
    { mode: 0o600 },
  );

  const resolved = new Map<string, string>([
    ['pr-gone', 'v1'],
    ['pr-review', 'v1'],
    ['pr-live', 'v1'],
    // Lives in a temporarily invisible workspace: hasEventRow sees it, current()
    // omits it; its tombstone must survive for the whole run.
    ['pr-hidden', 'v1'],
  ]);
  const forget = vi.fn((ids: readonly string[]) => {
    for (const id of ids) resolved.delete(id);
  });
  const listeners = new Set<() => void>();
  const app = express();
  app.use(express.json());
  const runtimes = ['a'].map((workspaceId) => ({
    workspaceId,
    trusted: true,
    generationGuard: { closed: false },
  }));
  const agent = startDaemonInboxAgent(app, {
    registry: {
      list: () => runtimes,
      getByWorkspaceId: (id: string) =>
        runtimes.find((r) => r.workspaceId === id),
    } as unknown as WorkspaceRegistry,
    adapters: { refresh: async () => false },
    executor: {} as InboxAgentExecutor,
    runtimeToken: 'test',
    config: () => ({
      modelProviders: {
        openai: [{ id: 'm', baseUrl: 'https://x.invalid/v1', envKey: 'LOCAL' }],
      },
      env: { LOCAL: 'fixture' },
    }),
    auditFilePath: join(home, 'audit'),
    isClosing: () => false,
    strictGate: (_req, res, next) => {
      if (_req.header('Origin')) res.sendStatus(401);
      else next();
    },
    inbox: {
      current: () => [
        {
          id: 'pr-live',
          version: 'v1',
          workspaceId: 'a',
          sessionId: 's',
          summary: 'ready',
          kind: 'pr_ready_to_merge',
          occurredAt: 1,
        },
      ],
      prBinding: () => undefined,
      lookup: () => undefined,
      hasEventRow: (id: string) => id === 'pr-live' || id === 'pr-hidden',
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      resolvedPrAttention: () => new Map(resolved),
      forgetResolvedPrAttention: forget,
      livePrAttention: () => [],
      durable: () => true,
      fingerprint: () => undefined,
      refs: () => [],
      closedIds: () => [],
      restored: true,
    },
  });
  stop = agent.stop;
  const api = request(await listenForInboxTest(app));
  const get = (path: string) =>
    api
      .get(base + path)
      .set(auth)
      .expect('Cache-Control', 'no-store');

  const { body: initial } = await get('/settings').expect(200);
  await api
    .patch(base + '/settings')
    .set(auth)
    .send({
      revision: initial.revision,
      settings: {
        ...defaults,
        mode: 'observe',
        modelServiceId: initial.modelServiceIds[0],
        workspaceIds: ['a'],
      },
    })
    .expect(200);
  for (const listener of listeners) listener();

  await vi.waitFor(async () => {
    const detail = (await get('/cases/case-settle').expect(200)).body;
    expect(detail.case.state).toBe('completed');
  });
  await vi.waitFor(() => {
    expect(forget).toHaveBeenCalled();
  });
  expect(resolved.has('pr-gone')).toBe(false);

  // Failure-review hands off to the user (clearing the review flag), then
  // resolved attention settles the case and releases its tombstone instead of
  // leaking both forever.
  await vi.waitFor(async () => {
    const settled = (await get('/cases/case-review-hold').expect(200)).body;
    expect(settled.case.state).toBe('completed');
    expect(settled.history.at(-1)?.reason).toBe('pr_attention_resolved');
    expect(
      settled.history.some(
        (h: { state: string; reason: string }) =>
          h.state === 'awaiting_user' && h.reason === 'dispatch_failed',
      ),
    ).toBe(true);
  });
  expect(resolved.has('pr-review')).toBe(false);
  expect(resolved.get('pr-live')).toBe('v1');
  expect(forget.mock.calls.flat()).not.toContain('pr-hidden');

  forget.mockClear();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(forget).not.toHaveBeenCalled();
  expect(resolved.get('pr-hidden')).toBe('v1');
});

it('wires effective settings into restricted admission after model revocation', async () => {
  const f = await start();
  await f.enable();
  expect(restrictedCapture.readAgentSettings?.().mode).toBe('automatic');
  f.provider.id = 'revoked';
  const effective = restrictedCapture.readAgentSettings?.();
  expect(effective?.mode).toBe('off');
  expect(effective?.modelServiceId).toBeUndefined();
});

it('wires effective settings into learning replay baseline after model revocation', async () => {
  const episodes = createInboxEpisodeStore({
    file: resolveInboxEpisodesFilePath(join(home, 'audit')),
    visible: () => true,
    learning: () => ({ ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true }),
    now: () => Date.now(),
  });
  episodes.append({
    source: 'live',
    workspaceId: 'a',
    correlationKey: 'ep-ci',
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
    sessionOwnership: 'none',
    hadActiveWatch: false,
    proposedAction: 'defer',
    humanAction: 'accept',
    outcome: 'completed',
    summary: 'CI failure',
    recordedAt: Date.now(),
  });
  const f = await start();
  const view = await f.enable();
  const patched = await f
    .patch(view.revision, {
      ...view.settings,
      mode: 'assist',
      modelServiceId: view.modelServiceIds[0],
      workspaceIds: ['a'],
      learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
      policies: [
        {
          id: 'p-ci',
          name: 'CI policy',
          enabled: true,
          workspaceIds: ['a'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['defer', 'escalate_human'],
          allowedPlaybooks: [],
        },
      ],
    })
    .expect(200);
  f.provider.id = 'revoked';
  const replay = await f.api
    .post(base + '/learning/replay')
    .set(auth)
    .send({ settings: patched.body.settings, workspaceIds: ['a'] })
    .expect(200);
  expect(replay.body.samples).toMatchObject([
    { baselineMode: 'off', candidateMode: 'assist' },
  ]);
});
