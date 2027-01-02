/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { expect } from 'vitest';
import type { MethodName } from '../../src/child/contract.js';
import type {
  PersistedSessionArtifact,
  SessionArtifactEventRecordPayload,
  SessionArtifactSnapshotRecordPayload,
} from '../../src/child/families/artifacts.js';
import type {
  SessionSource,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
} from '../../src/child/families/sources.js';
import {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
  SESSION_SOURCES_METHODS,
} from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import { reply, type FakeModel, type Step } from '../fake-model.js';

type Params = Record<string, unknown>;

const { copy, list, remove, upsert } = SESSION_SOURCES_METHODS;
const { sessionArtifactsPersist, sessionBranch, sessionClose } =
  SERVE_CONTROL_EXT_METHODS;

const TEXT = expect.stringMatching(/./);
const TIME = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
const NO_SOURCES = { revision: 0, sources: [] };

/** The answer, not an error, when something is wrong. */
const refused = (code: string) => ({ sourceError: { code, message: TEXT } });

const link = (name: string): SessionSourceInput => ({
  title: name,
  locator: { type: 'url', url: `https://example.com/${name}` },
});
const file = (workspacePath: string): SessionSourceInput => ({
  title: workspacePath,
  locator: { type: 'workspace_file', workspacePath },
});

/** The requests about the sources of one session. */
const sourcesOf = (daemon: Daemon, sessionId: string) => {
  const ask = async <T>(method: MethodName, params: Params = {}) =>
    (await daemon.request(method, { sessionId, ...params })) as T;
  return {
    list: () => ask<SessionSourcesResult>(list),
    async upsert(input: unknown) {
      // No two are of the same millisecond, so their order is certain.
      await setTimeout(2);
      return ask<SessionSourceUpsertResult>(upsert, { input });
    },
    remove: (sourceId: unknown) => ask<Params>(remove, { sourceId }),
    copy: (params: Params) => ask<Params>(copy, params),
  };
};

/** One turn, which ends with an answer, so that the session is saved. */
async function turn(
  { daemon, model }: { daemon: Daemon; model: FakeModel },
  sessionId: string,
  ...steps: Step[]
): Promise<void> {
  const marker = model.script(...steps, reply('PONG'));
  await daemon.prompt(sessionId, `PING ${marker}`);
}

conformance.daemonToChildRequest(list, async (context) => {
  const { daemon } = context;
  const sessionId = await daemon.newSession();
  const sources = sourcesOf(daemon, sessionId);
  expect(await sources.list()).toEqual(NO_SOURCES);

  await turn(context, sessionId);
  const { source: one } = await sources.upsert(link('one'));
  const { source: two, revision } = await sources.upsert(link('two'));
  const both = { revision, sources: [two, one] };
  expect(await sources.list()).toEqual(both);
  expect(await sourcesOf(daemon, await daemon.newSession()).list()).toEqual(
    NO_SOURCES,
  );

  // They are part of the session.
  await daemon.request(sessionClose, { sessionId, drainTimeoutMs: 5000 });
  expect(await sources.list()).toEqual(
    refused('source_persistence_unavailable'),
  );
  await daemon.loadSession(sessionId);
  expect(await sources.list()).toEqual(both);
});

conformance.daemonToChildRequest(upsert, async ({ daemon, project }) => {
  const sources = sourcesOf(daemon, await daemon.newSession());
  const input = { ...link('guide'), description: 'How to' };
  const created = await sources.upsert(input);
  expect(created).toEqual({
    revision: 1,
    source: {
      ...input,
      id: TEXT,
      kind: 'link',
      createdAt: TIME,
      updatedAt: TIME,
    },
    change: 'created',
  });
  expect(await sources.upsert(input)).toEqual({
    ...created,
    change: 'unchanged',
  });

  // The locator tells which source it is.
  const title = 'The guide';
  expect(await sources.upsert({ ...input, title })).toEqual({
    revision: 2,
    source: { ...created.source, title, updatedAt: TIME },
    change: 'updated',
  });

  expect(await sources.upsert(file('docs/guide.md'))).toMatchObject({
    revision: 3,
    source: { kind: 'file', workspaceCwd: project },
    change: 'created',
  });
  const session = {
    title: 'A worker',
    locator: {
      type: 'session',
      scope: 'local',
      workspaceCwd: project,
      sessionId: randomUUID(),
    },
    acceptedAt: new Date().toISOString(),
  };
  expect(await sources.upsert(session)).toMatchObject({
    revision: 4,
    source: { ...session, kind: 'session' },
    change: 'created',
  });

  for (const invalid of [
    undefined,
    { ...input, title: ' ' },
    { ...input, locator: { type: 'url', url: 'guide' } },
    file('../guide.md'),
  ]) {
    expect(await sources.upsert(invalid), JSON.stringify(invalid)).toEqual(
      refused('invalid_source'),
    );
  }
  expect(await sources.list()).toMatchObject({ revision: 4 });
});

conformance.daemonToChildRequest(remove, async ({ daemon }) => {
  const sources = sourcesOf(daemon, await daemon.newSession());
  expect(await sources.remove('none')).toEqual({ revision: 0, removed: false });

  const { source } = await sources.upsert(link('guide'));
  expect(await sources.remove(source.id)).toEqual({
    revision: 2,
    removed: true,
  });
  expect(await sources.list()).toEqual({ revision: 2, sources: [] });

  for (const invalid of ['', 'x'.repeat(201), undefined]) {
    expect(await sources.remove(invalid)).toEqual(refused('invalid_source'));
  }
});

conformance.daemonToChildRequest(copy, async (context) => {
  const { daemon, project } = context;
  const sessionId = await daemon.newSession();
  const sources = sourcesOf(daemon, sessionId);
  const targetSessionId = randomUUID();
  const target = { targetSessionId, targetCwd: project, attachmentIds: [] };
  expect(await sources.copy(target)).toEqual({ warnings: [] });

  await turn(context, sessionId);
  const attached = (attachmentId: string) => ({
    title: attachmentId,
    locator: { type: 'attachment', attachmentId },
  });
  const kept: SessionSource[] = [];
  for (const input of [link('guide'), attached('kept')]) {
    kept.unshift((await sources.upsert(input)).source);
  }
  await sources.upsert(attached('left'));
  // The fork is not there yet.
  expect(await sources.copy(target)).toEqual(
    refused('source_persistence_unavailable'),
  );

  await daemon.request(sessionBranch, {
    sessionId,
    cwd: project,
    targetSessionId,
  });
  expect(await sources.copy({ ...target, attachmentIds: ['kept'] })).toEqual({
    warnings: [TEXT],
  });
  await daemon.loadSession(targetSessionId);
  expect(await sourcesOf(daemon, targetSessionId).list()).toEqual({
    revision: 1,
    sources: kept.map((source) => ({ ...source, id: TEXT })),
  });

  expect(await sources.copy({ ...target, attachmentIds: undefined })).toEqual(
    refused('source_persistence_unavailable'),
  );
});

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.sourcesChanged,
  async (context) => {
    const { daemon, act } = context;
    const sessionId = await daemon.newSession();
    await turn(
      context,
      sessionId,
      act('addSource', { title: 'Guide', url: 'https://example.com/guide' }),
    );

    // The daemon drops one without a revision.
    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.sourcesChanged,
        (params) => params['sessionId'] === sessionId,
      ),
    ).toEqual({ sessionId, revision: 1 });
  },
);

conformance.daemonToChildRequest(sessionArtifactsPersist, async (context) => {
  const { daemon } = context;
  const sessionId = await daemon.newSession();
  await turn(context, sessionId);
  const persist = (params: Params) =>
    daemon.request(sessionArtifactsPersist, { sessionId, ...params });
  /** What the child gives back with the session. */
  const restored = async () => {
    await daemon.request(sessionClose, { sessionId, drainTimeoutMs: 5000 });
    const answer = await daemon.loadSession(sessionId);
    return (answer as { artifactSnapshot?: unknown }).artifactSnapshot;
  };

  const now = new Date().toISOString();
  const artifact = (id: string): PersistedSessionArtifact => ({
    id,
    kind: 'link',
    storage: 'external_url',
    source: 'client',
    status: 'available',
    title: id,
    url: `https://example.com/${id}`,
    retention: 'restorable',
    clientRetained: true,
    createdAt: now,
    updatedAt: now,
  });
  const record = { v: 2 as const, sessionId, recordedAt: now };
  const event: SessionArtifactEventRecordPayload = {
    ...record,
    sequence: 1,
    changes: ['one', 'two'].map((artifactId) => ({
      action: 'created',
      artifactId,
      artifact: artifact(artifactId),
    })),
    artifactCount: 2,
  };
  expect(await persist({ kind: 'event', payload: event })).toEqual({
    sessionId,
    persisted: true,
    kind: 'event',
  });
  expect(await restored()).toMatchObject({
    v: 2,
    sessionId,
    sequence: 1,
    artifacts: [artifact('one'), artifact('two')],
  });

  const state = { artifacts: [artifact('two')], tombstonedIds: ['one'] };
  const snapshot: SessionArtifactSnapshotRecordPayload = {
    ...record,
    sequence: 2,
    ...state,
  };
  expect(await persist({ kind: 'snapshot', payload: snapshot })).toEqual({
    sessionId,
    persisted: true,
    kind: 'snapshot',
  });
  expect(await restored()).toMatchObject({
    v: 2,
    sessionId,
    sequence: 2,
    ...state,
  });

  for (const invalid of [
    { payload: event },
    { kind: 'event' },
    { kind: 'event', payload: { ...event, v: 1 } },
    { kind: 'event', payload: { ...event, sessionId: randomUUID() } },
    { kind: 'snapshot', payload: { ...snapshot, artifacts: [{}] } },
    { sessionId: randomUUID(), kind: 'event', payload: event },
  ]) {
    await expect(
      persist(invalid),
      JSON.stringify(invalid),
    ).rejects.toMatchObject({ code: -32602 });
  }
});
