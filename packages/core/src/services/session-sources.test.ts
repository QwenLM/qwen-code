/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import {
  SessionSourceService,
  parseSessionSourcesSnapshot,
  restoreSessionSources,
  sessionSourceId,
  validateSessionSourceInput,
  type SessionSourcesSnapshot,
} from './session-sources.js';

const file = (workspacePath = 'docs/requirements.md') => ({
  title: 'Requirements',
  locator: { type: 'workspace_file', workspacePath },
});
const link = (url = 'https://example.com/doc#one') => ({
  title: 'Reference',
  locator: { type: 'url', url },
});

function fixture(
  sessionId = 'session',
  workspaceCwd = path.resolve('/workspace'),
) {
  let stored: SessionSourcesSnapshot | undefined;
  const persist = vi.fn(async (snapshot: SessionSourcesSnapshot) => {
    stored = structuredClone(snapshot);
  });
  const notify = vi.fn(async () => undefined);
  const load = vi.fn(async () => ({ sourcesSnapshot: stored }));
  const service = new SessionSourceService({
    sessionId,
    workspaceCwd: () => workspaceCwd,
    persist,
    notify,
    load,
  });
  const restart = () =>
    new SessionSourceService({
      sessionId,
      workspaceCwd: () => workspaceCwd,
      persist,
      notify,
      load,
    });
  return { service, persist, notify, load, restart };
}

describe('session reference snapshot compatibility', () => {
  beforeEach(() => {
    vi.stubEnv('QWEN_DISABLE_SESSION_SOURCE_SESSIONS', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const local = {
    type: 'session',
    scope: 'local',
    workspaceCwd: path.resolve('/review/👩‍💻'),
    sessionId: 'child',
  } as const;
  const remote = {
    type: 'session',
    scope: 'remote',
    daemonLink: 'build',
    workspaceId: 'tests',
    workspaceGeneration: 'current',
    sessionId: 'child',
  } as const;
  const external = {
    type: 'session',
    scope: 'external',
    targetKey: 'review',
    sessionId: 'child',
  } as const;
  const time = '2026-01-01T00:00:00.000Z';
  const reference = (
    locator: typeof local | typeof remote | typeof external,
  ) => ({
    id: sessionSourceId('session', locator),
    kind: 'session' as const,
    title: 'Review',
    description: 'Notes',
    acceptedAt: time,
    createdAt: time,
    updatedAt: time,
    locator,
  });
  const references = [local, remote, external].map(reference);

  it('preserves hidden references through edits, deletion and reload without enabling writes', async () => {
    const { service, load, persist, restart, notify } = fixture();
    const original = (await fixture().service.upsert(link())).source;
    const snapshot = parseSessionSourcesSnapshot(
      { version: 2, revision: 4, sources: [original, ...references] },
      'session',
    );
    load.mockResolvedValueOnce({ sourcesSnapshot: snapshot });
    expect(await service.list()).toEqual({ revision: 4, sources: [original] });
    for (const { id, title, locator } of references) {
      await expect(service.upsert({ title, locator })).rejects.toMatchObject({
        code: 'invalid_source',
      });
      expect(await service.remove(id)).toEqual({ removed: false, revision: 4 });
    }
    expect(persist).not.toHaveBeenCalled();
    const edited = await service.upsert({ ...link(), title: 'Edited' });
    expect(edited.change).toBe('updated');
    expect(await restart().list()).toEqual({
      revision: 5,
      sources: [edited.source],
    });
    const fork = fixture('fork');
    await fork.service.copyFrom((await service.list()).sources, []);
    expect(fork.persist.mock.calls[0][0].version).toBe(1);
    await service.remove(original.id);
    expect(await restart().list()).toEqual({ revision: 6, sources: [] });
    for (const [saved] of persist.mock.calls) {
      expect(saved.version).toBe(2);
      expect(saved.sources.filter((s) => s.kind === 'session')).toEqual(
        expect.arrayContaining(references),
      );
    }
    expect(notify.mock.calls).toEqual([[5], [6]]);
  });

  it('counts hidden entries towards the limit and permits ordinary edits at capacity', async () => {
    const { service, load, persist } = fixture();
    const original = (await fixture().service.upsert(link())).source;
    const sources = Array.from({ length: 199 }, (_, i) => {
      const locator = { ...external, sessionId: String(i) };
      return {
        ...reference(external),
        locator,
        id: sessionSourceId('session', locator),
      };
    });
    load.mockResolvedValueOnce({
      sourcesSnapshot: parseSessionSourcesSnapshot(
        { version: 2, revision: 200, sources: [original, ...sources] },
        'session',
      ),
    });
    await expect(service.upsert(file())).rejects.toMatchObject({
      code: 'source_limit_reached',
    });
    expect(
      (await service.upsert({ ...link(), title: 'Edited' })).revision,
    ).toBe(201);
    expect(persist.mock.calls[0][0].sources).toHaveLength(200);
  });

  it('rejects invalid references and mismatched versions without falling back to v1', () => {
    const valid = { version: 2, revision: 2, sources: references };
    const record = (systemPayload: unknown) => ({
      type: 'system',
      subtype: 'session_sources_snapshot',
      systemPayload,
    });
    const prior = record({ version: 1, revision: 1, sources: [] });
    const relative = { ...local, workspaceCwd: 'relative' };
    for (const snapshot of [
      { ...valid, version: 1 },
      { ...valid, version: 3 },
      { ...valid, sources: [...references, references[0]] },
      ...[
        { ...reference(local), id: 'wrong' },
        { ...reference(local), acceptedAt: 'yesterday' },
        {
          ...reference(local),
          locator: relative,
          id: sessionSourceId('session', relative),
        },
        {
          ...reference(remote),
          locator: { ...remote, workspaceGeneration: '' },
        },
        {
          ...reference(external),
          locator: { ...external, url: 'https://example.com' },
        },
      ].map((source) => ({ ...valid, sources: [source] })),
    ]) {
      expect(
        restoreSessionSources([prior, record(snapshot)], 'session'),
      ).toEqual({
        sourcesUnavailable: true,
      });
    }
  });
});

describe('session sources', () => {
  it('persists one remote entry across follow-ups, restarts and workspace re-registration', async () => {
    const { service, persist, notify } = fixture();
    const receipt = {
      title: 'Review',
      acceptedAt: '2026-01-01T00:00:01.000Z',
      locator: {
        type: 'session',
        scope: 'remote',
        daemonLink: 'build',
        workspaceId: 'a',
        workspaceGeneration: 'first',
        sessionId: 'child',
      },
    };
    await service.upsert(link());
    expect(persist.mock.calls[0][0].version).toBe(1);
    const first = await service.upsert(receipt);
    const next = {
      ...receipt,
      acceptedAt: '2026-01-01T00:00:02.000Z',
      locator: { ...receipt.locator, workspaceGeneration: 'second' },
    };
    const updated = await service.upsert({ ...next, title: 'workspace' });
    expect(updated).toMatchObject({
      revision: 3,
      change: 'updated',
      source: {
        ...next,
        id: first.source.id,
        kind: 'session',
        createdAt: first.source.createdAt,
      },
    });
    for (const retry of [next, receipt]) {
      expect(await service.upsert(retry)).toEqual({
        ...updated,
        change: 'unchanged',
      });
    }
    const snapshot = persist.mock.calls[2][0];
    expect(snapshot.version).toBe(2);
    const restored = restoreSessionSources(
      [
        {
          type: 'system',
          subtype: 'session_sources_snapshot',
          systemPayload: snapshot,
        },
      ],
      'session',
    );
    expect(restored.sourcesSnapshot).toEqual(snapshot);
    expect(snapshot.sources).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(3);
    await service.remove(first.source.id);
    expect(persist.mock.calls[3][0].version).toBe(1);
  });

  it('keeps the last receipt when a host edits a title before a retry', async () => {
    const { service } = fixture();
    const locator = {
      type: 'session',
      scope: 'external',
      targetKey: 'review',
      sessionId: 'one',
    };
    const receipt = {
      title: 'Review',
      acceptedAt: '2026-01-01T00:00:01.000Z',
      locator,
    };
    await expect(
      service.upsert({
        ...receipt,
        locator: { ...locator, targetKey: 'review ' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_source' });
    await service.upsert(receipt);
    await service.upsert({ title: 'Reviewed', locator });
    expect(await service.upsert(receipt)).toMatchObject({
      change: 'unchanged',
      revision: 2,
      source: { title: 'Reviewed', acceptedAt: receipt.acceptedAt },
    });
  });

  it('preserves joiners in local workspace paths across reloads', async () => {
    const { service, restart } = fixture();
    const locators = ['👩‍💻', '👩💻'].map((name) => ({
      type: 'session',
      scope: 'local',
      workspaceCwd: path.resolve(name),
      sessionId: 'one',
    }));
    for (const locator of locators) {
      await service.upsert({ title: 'Review', locator });
    }
    const { sources } = await restart().list();
    expect(sources.map((source) => source.locator)).toEqual(
      expect.arrayContaining(locators),
    );
  });

  it('distinguishes sessions and targets and skips unmapped sessions on fork', async () => {
    const { service } = fixture();
    const locators = [
      { scope: 'external', targetKey: 'review', sessionId: 'one' },
      { scope: 'external', targetKey: 'review', sessionId: 'two' },
      { scope: 'external', targetKey: 'test', sessionId: 'one' },
      {
        scope: 'local',
        workspaceCwd: path.resolve('/other'),
        sessionId: 'one',
      },
    ];
    for (const locator of locators) {
      await service.upsert({
        title: 'Task',
        locator: { type: 'session', ...locator },
      });
    }
    const { sources } = await service.list();
    expect(sources).toHaveLength(4);
    const fork = fixture('fork').service;
    expect((await fork.copyFrom(sources, [])).warnings).toHaveLength(4);
    expect((await fork.list()).sources).toEqual([]);
  });

  it('normalizes relative files lexically and keeps distinct URL fragments', async () => {
    const { service, persist } = fixture();
    const first = await service.upsert(
      file('docs\\./draft/../requirements.md'),
    );
    const retry = await service.upsert(file());
    expect(retry).toEqual({
      revision: 1,
      source: first.source,
      change: 'unchanged',
    });
    expect(first.source).toMatchObject({
      workspaceCwd: path.resolve('/workspace'),
      locator: { workspacePath: 'docs/requirements.md' },
    });
    const one = await service.upsert(link());
    const two = await service.upsert(link('https://example.com/doc#two'));
    expect(one.source.id).not.toBe(two.source.id);
    expect(one.source).not.toHaveProperty('workspaceCwd');
    expect(persist).toHaveBeenCalledTimes(3);
  });

  it('preserves significant whitespace in workspace filenames', async () => {
    const { service } = fixture();
    const spaced = await service.upsert(file(' report.md '));
    const plain = await service.upsert(file('report.md'));
    expect(spaced.source.locator).toEqual({
      type: 'workspace_file',
      workspacePath: ' report.md ',
    });
    expect(spaced.source.id).not.toBe(plain.source.id);
  });

  it('keeps identity, creation time and order on metadata edits; omitted description preserves and empty clears', async () => {
    const { service } = fixture();
    const created = await service.upsert({ ...file(), description: 'Details' });
    const changed = await service.upsert({ ...file(), title: 'Updated' });
    expect(changed.source).toMatchObject({
      id: created.source.id,
      createdAt: created.source.createdAt,
      description: 'Details',
    });
    expect(changed.change).toBe('updated');
    const cleared = await service.upsert({
      ...file(),
      title: 'Updated',
      description: '',
    });
    expect(cleared.source.description).toBe('');
    expect(cleared.revision).toBe(3);
    expect((await service.upsert({ ...file(), title: 'Updated' })).change).toBe(
      'unchanged',
    );
  });

  it('reports normalized URL length overflow separately from invalid credentials', () => {
    expect(() =>
      validateSessionSourceInput(
        link(`https://example.com/${'文'.repeat(230)}`),
      ),
    ).toThrow(
      'Source URL is too long (maximum 2048 characters after normalization)',
    );
  });

  it.each([
    { ...file(), extra: true },
    { ...file(), acceptedAt: '2026-01-01T00:00:00.000Z' },
    {
      title: 'Task',
      locator: {
        type: 'session',
        scope: 'local',
        workspaceCwd: 'relative',
        sessionId: 'one',
      },
    },
    {
      title: 'Task',
      locator: {
        type: 'session',
        scope: 'remote',
        daemonLink: 'build',
        workspaceId: 'one',
        sessionId: 'two',
      },
    },
    {
      title: 'Task',
      locator: {
        type: 'session',
        scope: 'external',
        targetKey: 'one',
        sessionId: 'two',
        url: 'https://example.com',
      },
    },
    {
      title: 'Task',
      locator: {
        type: 'session',
        scope: 'external',
        targetKey: 'one',
        sessionId: 'two',
      },
      acceptedAt: 'yesterday',
    },
    { ...file(), title: ' ' },
    { ...file(), title: 'a\nb' },
    { ...file(), title: 'a\u200bb' },
    file('docs\u202esecret.md'),
    file('/absolute'),
    file('C:\\absolute'),
    file('../../outside'),
    file('..'),
    file('a\0b'),
    link('file:///etc/passwd'),
    link('https://user:secret@example.com'),
    link('javascript:alert(1)'),
    {
      ...file(),
      locator: {
        type: 'workspace_file',
        workspacePath: 'a',
        url: 'https://example.com',
      },
    },
    { ...file(), locator: { type: 'attachment' } },
    { ...file(), title: 'x'.repeat(201) },
    { ...file(), description: 'x'.repeat(1001) },
    file('x'.repeat(501)),
    link(`https://example.com/${'x'.repeat(2048)}`),
  ])('rejects invalid metadata without persistence: %j', async (input) => {
    const { service, persist } = fixture();
    await expect(service.upsert(input)).rejects.toMatchObject({
      code: 'invalid_source',
    });
    expect(persist).not.toHaveBeenCalled();
  });

  it('serializes concurrent tool/client writes and limits creation without blocking updates', async () => {
    const { service, persist } = fixture();
    await Promise.all(
      Array.from({ length: 200 }, (_, n) => service.upsert(file(`file-${n}`))),
    );
    expect((await service.list()).revision).toBe(200);
    await expect(service.upsert(file('overflow'))).rejects.toMatchObject({
      code: 'source_limit_reached',
    });
    expect(
      (await service.upsert({ ...file('file-0'), title: 'Changed' })).revision,
    ).toBe(201);
    expect(persist).toHaveBeenCalledTimes(201);
  });

  it('publishes only after acknowledged persistence, then repairs an uncertain append before retry', async () => {
    const { service, persist, load, notify } = fixture();
    const first = await service.upsert(file());
    persist.mockRejectedValueOnce(new Error('disk failure'));
    await expect(service.remove(first.source.id)).rejects.toMatchObject({
      code: 'source_persistence_unavailable',
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await service.list()).toEqual({
      revision: 1,
      sources: [first.source],
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(await service.remove(first.source.id)).toEqual({
      revision: 2,
      removed: true,
    });
  });

  it('recovers an acknowledged-unknown append before an idempotent retry', async () => {
    const { service, persist } = fixture();
    const write = persist.getMockImplementation()!;
    persist.mockImplementationOnce(async (snapshot) => {
      await write(snapshot);
      throw new Error('ack lost');
    });
    await expect(service.upsert(file())).rejects.toMatchObject({
      code: 'source_persistence_unavailable',
    });
    const retry = await service.upsert(file());
    expect(retry).toMatchObject({ revision: 1, change: 'unchanged' });
    expect(persist).toHaveBeenCalledOnce();
  });

  it('does not resurrect removed sources after restart or append duplicate delete snapshots', async () => {
    const { service, restart, persist } = fixture();
    const created = await service.upsert(file());
    await service.remove(created.source.id);
    expect(await restart().list()).toEqual({ revision: 2, sources: [] });
    expect(await service.remove(created.source.id)).toEqual({
      revision: 2,
      removed: false,
    });
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('ignores notification delivery failure after a committed mutation', async () => {
    const { service, notify, restart } = fixture();
    notify.mockRejectedValueOnce(new Error('disconnected'));
    const result = await service.upsert(file());
    expect((await restart().list()).sources).toEqual([result.source]);
  });

  it('never restores an older snapshot when the last one is malformed or from a future version', async () => {
    const { service, persist } = fixture();
    await service.upsert(file());
    const record = {
      type: 'system',
      subtype: 'session_sources_snapshot',
      systemPayload: persist.mock.calls[0][0],
    };
    for (const systemPayload of [
      { version: 3, revision: 2, sources: [] },
      { version: 2, revision: 2, sources: [] },
      { version: 1, revision: 2, sources: [{}] },
    ]) {
      const state = restoreSessionSources(
        [record, { ...record, systemPayload }],
        'session',
      );
      expect(state).toEqual({ sourcesUnavailable: true });
      const unavailable = new SessionSourceService({
        sessionId: 'session',
        workspaceCwd: () => '/workspace',
        load: async () => state,
        persist,
      });
      await expect(unavailable.upsert(file())).rejects.toMatchObject({
        code: 'source_persistence_unavailable',
      });
    }
  });

  it('regenerates fork IDs, maps known attachment IDs, and omits cross-workspace references', async () => {
    const parent = fixture();
    const original = await parent.service.upsert(file());
    await parent.service.upsert(link());
    await parent.service.upsert({
      title: 'Uploaded',
      locator: { type: 'attachment', attachmentId: 'upload-1' },
    });
    const list = (await parent.service.list()).sources;
    const same = fixture('same');
    expect(await same.service.copyFrom(list, ['upload-1'])).toEqual({
      warnings: [],
    });
    const copied = (await same.service.list()).sources;
    expect(copied).toHaveLength(3);
    expect(
      copied.find((source) => source.title === original.source.title)?.id,
    ).not.toBe(original.source.id);
    const other = fixture('other', '/different');
    expect((await other.service.copyFrom(list, [])).warnings).toHaveLength(2);
    expect(
      (await other.service.list()).sources.map((source) => source.kind),
    ).toEqual(['link']);
  });

  it('does not expose mutable source records to callers', async () => {
    const { service } = fixture();
    const created = await service.upsert(file());
    created.source.title = 'tampered';
    const list = await service.list();
    list.sources.length = 0;
    expect((await service.list()).sources[0]?.title).toBe('Requirements');
  });

  it('validates attachments as metadata without file reads or URL fetches', () => {
    expect(
      validateSessionSourceInput({
        title: ' Attachment ',
        locator: { type: 'attachment', attachmentId: 'upload-1' },
      }),
    ).toEqual({
      title: 'Attachment',
      locator: { type: 'attachment', attachmentId: 'upload-1' },
    });
  });
});
