/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, type BigIntStats, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SessionArtifactAuthorizationError,
  SessionArtifactStore,
  SessionArtifactValidationError,
  type SessionArtifactInput,
} from './sessionArtifacts.js';
import {
  promptIdContext,
  rebuildSessionArtifactSnapshot,
  readArtifactSnapshot,
  retainArtifactSnapshot,
  deleteArtifactSnapshot,
  stableSessionArtifactId,
  type PersistedSessionArtifact,
  type RebuiltSessionArtifactSnapshot,
  type SessionArtifactEventRecordPayload,
  type SessionArtifactSnapshotRecordPayload,
} from '@qwen-code/qwen-code-core';
import { UNVERIFIABLE_IDENTITY_CODE } from '@qwen-code/qwen-code-core/noFollowOpen';

vi.mock('@xterm/headless', () => ({
  Terminal: class Terminal {},
  default: { Terminal: class Terminal {} },
}));

describe('SessionArtifactStore', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifacts-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it('projects persisted library metadata without snapshot/file mutations or exposing client identity', async () => {
    const sessionId = 'library-read';
    const persisted = {
      ...persistedWorkspaceFile(sessionId, 'report.md'),
      clientId: 'private-client',
      turnId: 'turn-5',
      revision: 5,
      turnAttributions: [
        {
          turnId: 'turn-1',
          action: 'created' as const,
          revision: 1,
          updatedAt: '2026-04-12T00:00:00.000Z',
          toolCallId: 'call-1',
          toolName: 'write_file',
          source: 'tool' as const,
        },
        {
          turnId: 'turn-5',
          action: 'updated' as const,
          revision: 5,
          updatedAt: '2026-04-12T00:05:00.000Z',
          toolCallId: 'call-5',
          toolName: 'record_artifact',
          source: 'tool' as const,
        },
      ],
    };
    const legacy = persistedWorkspaceFile(sessionId, 'legacy.md');
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const before = await fs.readdir(workspace);
    const result = await store.readPersistedLibrary({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts: [persisted, legacy],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
    expect(result.artifacts).toHaveLength(2);
    expect(result.artifacts[0]).toMatchObject({
      id: persisted.id,
      workspacePath: 'report.md',
      restoreState: 'restored',
      retention: 'restorable',
      createdAt: persisted.createdAt,
      updatedAt: persisted.updatedAt,
      persistedAt: persisted.persistedAt,
      turnId: 'turn-5',
      revision: 5,
      turnAttributions: persisted.turnAttributions,
    });
    expect(result.artifacts[0]).not.toHaveProperty('persistenceWarning');
    expect(result.artifacts[0]).not.toHaveProperty('clientId');
    expect(result.artifacts[1]).toMatchObject({
      id: legacy.id,
      workspacePath: 'legacy.md',
      restoreState: 'restored',
      retention: 'restorable',
    });
    expect(result.artifacts[1]?.turnId).toBeUndefined();
    expect(result.artifacts[1]?.revision).toBeUndefined();
    expect(result.artifacts[1]?.turnAttributions).toBeUndefined();
    expect(await fs.readdir(workspace)).toEqual(before);
    expect((await store.list()).artifacts).toEqual([]);
  });

  it.each(['missing', 'changed'] as const)(
    'marks a persisted %s file as metadata-only',
    async (status) => {
      const store = new SessionArtifactStore({
        sessionId: 'library',
        workspaceCwd: workspace,
      });
      const artifact = {
        ...persistedWorkspaceFile('library', 'report.md'),
        status,
        retention: 'pinned' as const,
      };
      const result = await store.readPersistedLibrary({
        v: 2,
        sessionId: 'library',
        sequence: 1,
        artifacts: [artifact],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      });
      expect(result.artifacts[0]).toMatchObject({
        retention: 'restorable',
        status,
        persistenceWarning: 'metadata_only_restore',
      });
      expect(result.warnings).toEqual([
        expect.stringContaining('downgraded to restorable'),
      ]);
    },
  );

  it('keeps client ownership checks while accepting explicit workspace owner deletion', async () => {
    const sessionId = 'library-owner';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const registered = await store.upsertMany([
      {
        title: 'Client link',
        kind: 'link',
        storage: 'external_url',
        url: 'https://example.com/report',
        source: 'client',
        clientId: 'owner',
      },
    ]);
    const id = registered.changes[0].artifactId;
    await expect(
      store.remove(id, { clientId: 'other' }),
    ).rejects.toBeInstanceOf(SessionArtifactAuthorizationError);
    await expect(
      store.remove(id, { workspaceOwner: true }),
    ).resolves.toMatchObject({
      changes: [{ action: 'removed', artifactId: id }],
    });
    expect((await store.list()).artifacts).toEqual([]);
  });

  function managedIdForWorkspacePath(workspacePath: string): string {
    return createHash('sha1')
      .update(path.resolve(workspace, workspacePath))
      .digest('hex')
      .slice(0, 16);
  }

  function persistedWorkspaceFile(
    sessionId: string,
    workspacePath: string,
  ): PersistedSessionArtifact {
    return {
      id: stableSessionArtifactId(sessionId, `workspace:${workspacePath}`),
      kind: 'file',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      title: path.basename(workspacePath),
      workspacePath,
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-09-16T12:29:00.000Z',
      updatedAt: '2026-09-16T12:29:00.000Z',
      persistedAt: '2026-09-16T12:29:00.000Z',
    };
  }

  type PersistedSnapshotFixture = PersistedSessionArtifact & {
    url: string;
    managedId: string;
    retention: 'restorable';
  };

  function persistedLocalPublishedPage(
    sessionId: string,
    managedId: string,
    extras?: Partial<Pick<PersistedSessionArtifact, 'source' | 'toolName'>>,
  ): PersistedSessionArtifact {
    return {
      id: stableSessionArtifactId(sessionId, `managed:${managedId}`),
      kind: 'html',
      storage: 'published',
      source: extras?.source ?? 'tool',
      toolName: extras?.toolName ?? 'artifact',
      status: 'available',
      title: 'Current published page',
      managedId,
      url: `file:///root/.qwen/artifacts/${managedId}/index.html`,
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-09-17T16:53:00.000Z',
      updatedAt: '2026-09-17T16:53:00.000Z',
      persistedAt: '2026-09-17T16:53:00.000Z',
    };
  }

  async function writePersistedSnapshot(
    sessionId: string,
    runtimeBaseDir: string,
    uuid: string,
    html = '<html>saved</html>',
    stamps?: { createdAt: string; persistedAt?: string },
  ): Promise<PersistedSnapshotFixture> {
    const createdAt = stamps?.createdAt ?? '2026-09-17T16:53:00.000Z';
    const persistedAt =
      stamps === undefined ? '2026-09-17T16:53:00.000Z' : stamps.persistedAt;
    const dir = path.join(runtimeBaseDir, 'artifacts', 'snapshots', uuid);
    await fs.mkdir(path.join(dir, 'references'), { recursive: true });
    await fs.writeFile(path.join(dir, 'index.html'), html);
    return {
      id: stableSessionArtifactId(sessionId, `managed:preview-${uuid}`),
      kind: 'html',
      storage: 'published',
      source: 'tool',
      toolName: 'artifact',
      status: 'available',
      title: 'Saved page',
      managedId: `preview-${uuid}`,
      url: pathToFileURL(path.join(dir, 'index.html')).href,
      retention: 'restorable',
      clientRetained: false,
      createdAt,
      updatedAt: createdAt,
      ...(persistedAt !== undefined ? { persistedAt } : {}),
      metadata: {
        artifactType: 'web_preview_snapshot',
        'qwen.snapshot.references': 1,
        'qwen.published.sha256': createHash('sha256')
          .update(html)
          .digest('hex'),
      },
    };
  }

  function artifactCreatedEvent(
    sessionId: string,
    sequence: number,
    ...artifacts: PersistedSessionArtifact[]
  ) {
    return {
      type: 'system' as const,
      subtype: 'session_artifact_event' as const,
      systemPayload: {
        v: 2 as const,
        sessionId,
        sequence,
        recordedAt: '2026-09-17T16:53:00.000Z',
        changes: artifacts.map((artifact) => ({
          action: 'created' as const,
          artifactId: artifact.id,
          artifact,
        })),
      },
    };
  }

  // Forward the options through: the store lstats with { bigint: true }
  // for the identity check, and a spy that dropped it would hand back
  // numeric stats that never equal the bigint fstat — hiding a broken
  // comparison behind a type mismatch.
  function spyOnLstatForwarding(
    hook: (
      entry: Parameters<typeof fs.lstat>[0],
      stat: Stats | BigIntStats,
    ) => void | Promise<void>,
  ) {
    const originalLstat = fs.lstat.bind(fs);
    return vi.spyOn(fs, 'lstat').mockImplementation((async (
      entry: Parameters<typeof fs.lstat>[0],
      options?: Parameters<typeof fs.lstat>[1],
    ) => {
      const stat = await originalLstat(
        entry,
        options as Parameters<typeof originalLstat>[1],
      );
      await hook(entry, stat);
      return stat;
    }) as typeof fs.lstat);
  }

  it('listRestored returns the current artifacts in insert order for the load response', async () => {
    const sessionId = 's-early';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const urlA = 'https://example.com/alpha';
    const urlB = 'https://example.com/beta';
    const idA = stableSessionArtifactId(sessionId, `url:${urlA}`);
    const idB = stableSessionArtifactId(sessionId, `url:${urlB}`);
    const link = (id: string, url: string, title: string) => ({
      id,
      kind: 'link' as const,
      storage: 'external_url' as const,
      source: 'client' as const,
      status: 'available' as const,
      title,
      url,
      retention: 'restorable' as const,
      clientRetained: true,
      createdAt: '2026-07-04T00:00:00.000Z',
      updatedAt: '2026-07-04T00:00:00.000Z',
    });
    // The repeated identity (idA) is re-set during restore: it keeps its early
    // Map slot but receives a later insertSeq, so Map iteration order diverges
    // from insertSeq order. Only a real sort yields ['Beta', 'Alpha final'];
    // dropping the sort would return the Map order ['Alpha final', 'Beta'].
    await store.restore({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts: [
        link(idA, urlA, 'Alpha'),
        link(idB, urlB, 'Beta'),
        link(idA, urlA, 'Alpha final'),
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
    const restored = await store.listRestored();
    expect(restored.map((item) => item.title)).toEqual(['Beta', 'Alpha final']);
    expect(restored).toEqual((await store.list()).artifacts);
  });

  it('listRestored skips the workspace status refresh that list performs', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's-early-nostat',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'early.txt'), 'content');
    await store.upsertMany([{ title: 'Early', workspacePath: 'early.txt' }]);

    // Age the recorded stat past the refresh TTL so list() must re-stat.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const lstatSpy = spyOnLstatForwarding(() => {});
    try {
      await store.listRestored();
      expect(lstatSpy).not.toHaveBeenCalled();
      await store.list();
      expect(lstatSpy).toHaveBeenCalled();
    } finally {
      lstatSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('count() returns the live public count synchronously, including ephemeral artifacts', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's-live-count',
      workspaceCwd: workspace,
    });
    expect(store.count()).toBe(0);
    const created = await store.upsertMany([
      {
        title: 'Restorable',
        kind: 'link',
        storage: 'external_url',
        url: 'https://example.com/restorable',
        retention: 'restorable',
      },
      {
        title: 'Ephemeral',
        kind: 'link',
        storage: 'external_url',
        url: 'https://example.com/ephemeral',
        retention: 'ephemeral',
      },
    ]);
    expect(store.count()).toBe(2);
    expect(store.count()).toBe((await store.list()).artifacts.length);
    // A monotonically growing counter would pass the additions above; the
    // removal pins count() to the live map size, which is what the header
    // renders.
    await store.remove(created.changes[0]!.artifactId);
    expect(store.count()).toBe(1);
    expect(store.count()).toBe((await store.list()).artifacts.length);
  });

  it('stamps the restorable count on durable event payloads, excluding ephemeral artifacts', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's-event-count',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await store.upsertMany([
      {
        title: 'A',
        kind: 'link',
        storage: 'external_url',
        url: 'https://example.com/count-a',
        retention: 'restorable',
      },
      {
        title: 'B',
        kind: 'link',
        storage: 'external_url',
        url: 'https://example.com/count-b',
        retention: 'restorable',
      },
    ]);
    expect(events.at(-1)?.artifactCount).toBe(2);

    // Ephemeral-only changes are not durable: no new event is recorded, and
    // the restorable count stays put even though the live count grows.
    await store.upsertMany([
      {
        title: 'E',
        kind: 'link',
        storage: 'external_url',
        url: 'https://example.com/count-e',
        retention: 'ephemeral',
      },
    ]);
    expect(events).toHaveLength(1);
    expect(store.count()).toBe(3);

    const restorable = (await store.list()).artifacts.find(
      (artifact) => artifact.title === 'A',
    );
    await store.remove(restorable!.id);
    expect(events.at(-1)?.artifactCount).toBe(1);
  });

  it('pins the stamped-count lag on the live-only downgrade path and its convergence', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    let calls = 0;
    const store = new SessionArtifactStore({
      sessionId: 's-downgrade-count',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          calls++;
          if (calls === 2) throw new Error('disk full');
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const input = (n: string) => ({
      title: n,
      kind: 'link' as const,
      storage: 'external_url' as const,
      url: `https://example.com/downgrade-${n}`,
      retention: 'restorable' as const,
    });
    // A lands in the journal (count 1).
    await store.upsertMany([input('a')], { strict: true });
    expect(events.at(-1)?.artifactCount).toBe(1);
    // A's update fails to persist: the live-only downgrade keeps A
    // ephemeral in the live map while the journal still holds it
    // restorable. (Metadata, not title: link merges keep the existing
    // title, so a metadata change is what makes the update durable.)
    const downgraded = await store.upsertMany([
      { ...input('a'), metadata: { revision: '2' } },
    ]);
    expect(downgraded.warnings).toEqual([
      'artifact persistence unavailable; durable artifacts kept ephemeral',
    ]);
    // B's durable event stamps the LIVE restorable set: the documented
    // best-effort lag — the journal replays A+B while the stamp says 1 —
    // until a snapshot converges the journal or the load-time seed heals
    // the sidecar from the rebuilt snapshot.
    await store.upsertMany([input('b')], { strict: true });
    expect(events.at(-1)?.artifactCount).toBe(1);
    const rebuilt = rebuildSessionArtifactSnapshot(
      events.map((systemPayload) => ({
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload,
      })),
    )!;
    expect(rebuilt.artifacts).toHaveLength(2);
    // Re-journaling A converges the stamp with the journal again.
    await store.upsertMany([{ ...input('a'), metadata: { revision: '3' } }], {
      strict: true,
    });
    expect(events.at(-1)?.artifactCount).toBe(2);
  });

  it('lists, removes, and idempotently ignores missing artifact deletes', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1',
      workspaceCwd: workspace,
    });

    const created = await store.upsertMany(
      [
        {
          title: 'Lineage',
          source: 'client',
          url: 'https://example.com/lineage',
        },
      ],
      { strict: true },
    );
    const artifactId = created.changes[0]?.artifactId;

    expect(created.changes).toHaveLength(1);
    await expect(store.list()).resolves.toMatchObject({
      v: 1,
      sessionId: 's1',
      artifacts: [
        {
          id: artifactId,
          storage: 'external_url',
          source: 'client',
          clientRetained: true,
        },
      ],
    });

    const createdAt = created.changes[0]?.artifact?.createdAt;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const removed = await store.remove(artifactId!);
    expect(removed).toMatchObject({
      changes: [{ action: 'removed', artifactId, reason: 'explicit' }],
    });
    expect(removed.changes[0]?.artifact?.createdAt).toBe(createdAt);
    expect(removed.changes[0]?.artifact?.updatedAt).not.toBe(createdAt);
    await expect(store.remove(artifactId!)).resolves.toMatchObject({
      changes: [],
    });
  });

  it('keeps live artifact when durable tombstone persistence fails', async () => {
    let failWrites = false;
    const store = new SessionArtifactStore({
      sessionId: 's1-remove-live-first',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          if (failWrites) {
            throw new Error('disk full');
          }
        },
        recordSnapshot: async () => {},
      },
    });
    const created = await store.upsertMany(
      [{ title: 'Delete me', url: 'https://example.com/delete-me' }],
      { strict: true },
    );
    const artifactId = created.changes[0]!.artifactId;

    failWrites = true;
    await expect(store.remove(artifactId)).resolves.toMatchObject({
      changes: [],
      warnings: ['artifact removal not persisted; live artifact kept'],
      warningDetails: [
        {
          code: 'ARTIFACT_PERSISTENCE_WRITE_FAILED',
          operation: 'remove',
          artifactIds: [artifactId],
          durability: 'unavailable',
          retryable: true,
          message: 'artifact removal not persisted; live artifact kept',
        },
      ],
    });
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ id: artifactId }],
    });
  });

  it('gets artifacts and refreshes stale workspace status', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-get',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
    const created = await store.upsertMany([
      { title: 'Report', workspacePath: 'report.txt' },
    ]);
    const artifactId = created.changes[0]!.artifactId;

    await expect(store.get(artifactId)).resolves.toMatchObject({
      id: artifactId,
      title: 'Report',
      status: 'available',
      sizeBytes: 5,
      metadata: {
        'qwen.workspace.sha256': createHash('sha256')
          .update('hello')
          .digest('hex'),
        'qwen.workspace.mtimeMs': expect.any(Number),
      },
    });
    await expect(store.get('missing')).resolves.toBeUndefined();

    await fs.writeFile(path.join(workspace, 'report.txt'), 'HELLO');
    await fs.utimes(
      path.join(workspace, 'report.txt'),
      new Date('2026-07-06T00:00:00.000Z'),
      new Date('2026-07-06T00:00:00.000Z'),
    );
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const createdAt = created.changes[0]?.artifact?.createdAt;
    const recordedSha = createHash('sha256').update('hello').digest('hex');
    const changed = await store.get(artifactId);
    expect(changed).toMatchObject({ id: artifactId, status: 'changed' });
    expect(changed).toMatchObject({ sizeBytes: 5 });
    expect(changed?.updatedAt).not.toBe(createdAt);
    expect(changed?.metadata).toMatchObject({
      'qwen.workspace.sha256': recordedSha,
      'qwen.workspace.sizeBytes': 5,
    });

    await fs.rm(path.join(workspace, 'report.txt'));
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const missing = await store.get(artifactId);
    expect(missing).toMatchObject({ id: artifactId, status: 'missing' });
    expect(missing).not.toHaveProperty('sizeBytes');
  });

  it('forgets a write_file artifact after its workspace file is deleted', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-write-file-vanished',
      workspaceCwd: workspace,
    });
    await fs.writeFile(
      path.join(workspace, 'alibaba.html'),
      '<html>tmp</html>',
    );
    const created = await store.upsertMany([
      {
        title: 'alibaba.html',
        workspacePath: 'alibaba.html',
        toolName: 'write_file',
      },
    ]);
    const artifactId = created.changes[0]!.artifactId;

    await fs.rm(path.join(workspace, 'alibaba.html'));
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));

    await expect(store.get(artifactId)).resolves.toBeUndefined();
    await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
  });

  it('forgets a vanished write_file artifact from list before the refresh ttl', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-24T00:00:00.000Z'));
    const store = new SessionArtifactStore({
      sessionId: 's1-write-file-vanished-list',
      workspaceCwd: workspace,
    });
    await fs.writeFile(
      path.join(workspace, 'alibaba.html'),
      '<html>tmp</html>',
    );
    await store.upsertMany([
      {
        title: 'alibaba.html',
        workspacePath: 'alibaba.html',
        toolName: 'write_file',
      },
    ]);

    await fs.rm(path.join(workspace, 'alibaba.html'));
    vi.setSystemTime(new Date('2026-08-24T00:00:02.000Z'));

    await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
  });

  it('keeps a write_file artifact when list refresh hits a transient fs error', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-write-file-stat-error',
      workspaceCwd: workspace,
    });
    await fs.writeFile(
      path.join(workspace, 'alibaba.html'),
      '<html>tmp</html>',
    );
    const created = await store.upsertMany([
      {
        title: 'alibaba.html',
        workspacePath: 'alibaba.html',
        toolName: 'write_file',
      },
    ]);
    const artifactId = created.changes[0]!.artifactId;

    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const realpathSpy = vi
      .spyOn(fs, 'realpath')
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [{ id: artifactId, status: 'missing' }],
      });

      realpathSpy.mockRestore();
      vi.setSystemTime(new Date(Date.now() + 6_000));
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [{ id: artifactId, status: 'available' }],
      });

      await fs.rm(path.join(workspace, 'alibaba.html'));
      await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
    } finally {
      realpathSpy.mockRestore();
      stderr.mockRestore();
    }
  });

  it('keeps a vanished write_file artifact when tombstone persistence fails', async () => {
    let failWrites = false;
    const store = new SessionArtifactStore({
      sessionId: 's1-write-file-persist-fail',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          if (failWrites) {
            throw new Error('disk full');
          }
        },
        recordSnapshot: async () => {},
      },
    });
    await fs.writeFile(
      path.join(workspace, 'alibaba.html'),
      '<html>tmp</html>',
    );
    const created = await store.upsertMany(
      [
        {
          title: 'alibaba.html',
          workspacePath: 'alibaba.html',
          toolName: 'write_file',
        },
      ],
      { strict: true },
    );
    const artifactId = created.changes[0]!.artifactId;

    await fs.rm(path.join(workspace, 'alibaba.html'));
    failWrites = true;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));

    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ id: artifactId, status: 'missing' }],
    });
    await expect(store.get(artifactId)).resolves.toMatchObject({
      id: artifactId,
      status: 'missing',
    });

    await fs.writeFile(
      path.join(workspace, 'alibaba.html'),
      '<html>tmp</html>',
    );
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ id: artifactId, status: 'available' }],
    });

    failWrites = false;
    await fs.rm(path.join(workspace, 'alibaba.html'));
    await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
  });

  it('get() does not forget a sibling write_file artifact from a stale missing observation', async () => {
    let failWrites = false;
    const store = new SessionArtifactStore({
      sessionId: 's1-get-scoped-forget',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          if (failWrites) {
            throw new Error('disk full');
          }
        },
        recordSnapshot: async () => {},
      },
    });
    await fs.writeFile(path.join(workspace, 'a.html'), '<html>a</html>');
    await fs.writeFile(path.join(workspace, 'b.html'), '<html>b</html>');
    const created = await store.upsertMany(
      [
        {
          title: 'a.html',
          workspacePath: 'a.html',
          toolName: 'write_file',
        },
        {
          title: 'b.html',
          workspacePath: 'b.html',
          toolName: 'write_file',
        },
      ],
      { strict: true },
    );
    const artifactA = created.changes[0]!.artifactId;
    const artifactB = created.changes[1]!.artifactId;

    await fs.rm(path.join(workspace, 'a.html'));
    await fs.rm(path.join(workspace, 'b.html'));
    failWrites = true;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));

    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        { id: artifactA, status: 'missing' },
        { id: artifactB, status: 'missing' },
      ],
    });

    failWrites = false;
    await fs.writeFile(path.join(workspace, 'b.html'), '<html>b</html>');
    await expect(store.get(artifactA)).resolves.toBeUndefined();
    await expect(store.get(artifactB)).resolves.toMatchObject({
      id: artifactB,
      status: 'available',
    });
  });

  it('restamps an available write_file fingerprint after a same-content mtime drift', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-24T00:00:00.000Z'));
    const store = new SessionArtifactStore({
      sessionId: 's1-write-file-mtime-restamp',
      workspaceCwd: workspace,
    });
    const filePath = path.join(workspace, 'alibaba.html');
    await fs.writeFile(filePath, 'hello');
    const created = await store.upsertMany([
      {
        title: 'alibaba.html',
        workspacePath: 'alibaba.html',
        toolName: 'write_file',
      },
    ]);
    const recordedMtime =
      created.changes[0]?.artifact?.metadata?.['qwen.workspace.mtimeMs'];
    expect(typeof recordedMtime).toBe('number');

    const drifted = new Date('2026-08-24T00:00:01.000Z');
    await fs.utimes(filePath, drifted, drifted);
    const driftedMtime = (await fs.stat(filePath)).mtimeMs;
    vi.setSystemTime(new Date('2026-08-24T00:00:02.000Z'));
    const refreshed = (await store.list()).artifacts[0];
    expect(refreshed).toMatchObject({
      status: 'available',
      sizeBytes: 5,
    });
    expect(refreshed?.metadata?.['qwen.workspace.mtimeMs']).toBe(driftedMtime);
    expect(refreshed?.metadata?.['qwen.workspace.mtimeMs']).not.toBe(
      recordedMtime,
    );

    const originalOpen = fs.open.bind(fs);
    let hashed = 0;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const createReadStream = handle.createReadStream.bind(handle);
      handle.createReadStream = ((...streamArgs) => {
        hashed++;
        return createReadStream(...streamArgs);
      }) as typeof handle.createReadStream;
      return handle;
    });
    try {
      vi.setSystemTime(new Date('2026-08-24T00:00:03.000Z'));
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [{ status: 'available', sizeBytes: 5 }],
      });
      expect(hashed).toBe(0);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('does not rehash a changed write_file artifact before the refresh ttl', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-24T00:00:00.000Z'));
    const store = new SessionArtifactStore({
      sessionId: 's1-write-file-changed-ttl',
      workspaceCwd: workspace,
    });
    const filePath = path.join(workspace, 'alibaba.html');
    await fs.writeFile(filePath, 'hello');
    await store.upsertMany([
      {
        title: 'alibaba.html',
        workspacePath: 'alibaba.html',
        toolName: 'write_file',
      },
    ]);

    await fs.writeFile(filePath, 'HELLO');
    await fs.utimes(
      filePath,
      new Date('2026-08-24T00:00:01.000Z'),
      new Date('2026-08-24T00:00:01.000Z'),
    );
    vi.setSystemTime(new Date('2026-08-24T00:00:06.000Z'));
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ status: 'changed', sizeBytes: 5 }],
    });

    const openSpy = vi.spyOn(fs, 'open');
    try {
      vi.setSystemTime(new Date('2026-08-24T00:00:08.000Z'));
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [{ status: 'changed', sizeBytes: 5 }],
      });
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('keeps an explicit record_artifact entry missing after its file is deleted', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-record-artifact-missing',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'alibaba.pdf'), 'pdf');
    const created = await store.upsertMany([
      {
        title: '阿里巴巴牛逼',
        workspacePath: 'alibaba.pdf',
        toolName: 'record_artifact',
      },
    ]);
    const artifactId = created.changes[0]!.artifactId;
    const createdAt = created.changes[0]?.artifact?.createdAt;

    await fs.rm(path.join(workspace, 'alibaba.pdf'));
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));

    const missing = await store.get(artifactId);
    expect(missing).toMatchObject({
      id: artifactId,
      status: 'missing',
    });
    expect(missing?.updatedAt).not.toBe(createdAt);
  });

  it('exposes the live size after a workspace file grows without re-registering', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-get-grown',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
    const created = await store.upsertMany([
      { title: 'Report', workspacePath: 'report.txt' },
    ]);
    const artifactId = created.changes[0]!.artifactId;
    const createdAt = created.changes[0]?.artifact?.createdAt;
    const recordedSha = createHash('sha256').update('hello').digest('hex');

    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello world');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const grown = await store.get(artifactId);

    expect(grown).toMatchObject({
      id: artifactId,
      status: 'changed',
      sizeBytes: 11,
      metadata: {
        'qwen.workspace.sha256': recordedSha,
        'qwen.workspace.sizeBytes': 5,
      },
    });
    expect(grown?.updatedAt).not.toBe(createdAt);
  });

  it('keeps a changed workspace artifact changed when no content hash was recorded', async () => {
    const sessionId = 's1-unhashed-baseline';
    const artifactId = stableSessionArtifactId(
      sessionId,
      'workspace:report.txt',
    );
    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    await store.restore({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts: [
        {
          id: artifactId,
          kind: 'file',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'Report',
          workspacePath: 'report.txt',
          sizeBytes: 5,
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-07-04T00:00:00.000Z',
          updatedAt: '2026-07-04T00:00:00.000Z',
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
    expect(await store.get(artifactId)).toMatchObject({
      status: 'available',
      metadata: { 'qwen.workspace.sizeBytes': 5 },
    });

    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello world');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const changed = await store.get(artifactId);
    expect(changed).toMatchObject({ status: 'changed', sizeBytes: 11 });
    expect(changed?.updatedAt).not.toBe('2026-07-04T00:00:00.000Z');

    vi.setSystemTime(new Date(Date.now() + 6_000));
    const stillChanged = await store.get(artifactId);
    expect(stillChanged).toMatchObject({
      status: 'changed',
      sizeBytes: 11,
      metadata: { 'qwen.workspace.sizeBytes': 5 },
    });
    expect(stillChanged?.updatedAt).toBe(changed?.updatedAt);
  });

  it('advances updatedAt when a changed workspace file is edited again at the same size', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-second-same-size-edit',
      workspaceCwd: workspace,
    });
    const filePath = path.join(workspace, 'report.txt');
    await fs.writeFile(filePath, 'aaaa');
    const created = await store.upsertMany([
      { title: 'Report', workspacePath: 'report.txt' },
    ]);
    const artifactId = created.changes[0]!.artifactId;
    const createdAt = created.changes[0]?.artifact?.createdAt;

    await fs.writeFile(filePath, 'bbbb');
    await fs.utimes(
      filePath,
      new Date('2026-07-06T00:00:00.000Z'),
      new Date('2026-07-06T00:00:00.000Z'),
    );
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const firstEdit = await store.get(artifactId);
    expect(firstEdit).toMatchObject({ status: 'changed', sizeBytes: 4 });
    expect(firstEdit?.updatedAt).not.toBe(createdAt);

    await fs.writeFile(filePath, 'cccc');
    await fs.utimes(
      filePath,
      new Date('2026-07-07T00:00:00.000Z'),
      new Date('2026-07-07T00:00:00.000Z'),
    );
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const secondEdit = await store.get(artifactId);
    expect(secondEdit).toMatchObject({ status: 'changed', sizeBytes: 4 });
    expect(secondEdit?.updatedAt).not.toBe(firstEdit?.updatedAt);

    vi.setSystemTime(new Date(Date.now() + 6_000));
    const restat = await store.get(artifactId);
    expect(restat?.updatedAt).toBe(secondEdit?.updatedAt);
  });

  it('does not bump updatedAt again after re-registering a changed workspace file', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-reregister-clears-observation',
      workspaceCwd: workspace,
    });
    const filePath = path.join(workspace, 'report.txt');
    await fs.writeFile(filePath, 'aaaa');
    await store.upsertMany([{ title: 'Report', workspacePath: 'report.txt' }]);

    await fs.writeFile(filePath, 'bbbb');
    await fs.utimes(
      filePath,
      new Date('2026-07-06T00:00:00.000Z'),
      new Date('2026-07-06T00:00:00.000Z'),
    );
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const artifactId = stableSessionArtifactId(
      's1-reregister-clears-observation',
      'workspace:report.txt',
    );
    await expect(store.get(artifactId)).resolves.toMatchObject({
      status: 'changed',
    });

    const reregistered = await store.upsertMany([
      { title: 'Report', workspacePath: 'report.txt' },
    ]);
    const afterRegister = reregistered.changes[0]?.artifact?.updatedAt;
    expect(reregistered.changes[0]?.artifact).toMatchObject({
      status: 'available',
    });

    vi.setSystemTime(new Date(Date.now() + 6_000));
    const refreshed = (await store.list()).artifacts[0];
    expect(refreshed).toMatchObject({ status: 'available', sizeBytes: 4 });
    expect(refreshed?.updatedAt).toBe(afterRegister);
  });

  it('lets a client record a workspace path after write_file vanish-forget', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's1-write-file-vanish-client-rerecord',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await fs.writeFile(
      path.join(workspace, 'alibaba.html'),
      '<html>tmp</html>',
    );
    await store.upsertMany(
      [
        {
          title: 'alibaba.html',
          workspacePath: 'alibaba.html',
          toolName: 'write_file',
        },
      ],
      { strict: true },
    );

    await fs.rm(path.join(workspace, 'alibaba.html'));
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
    expect(events.at(-1)?.changes).toEqual([
      expect.objectContaining({
        action: 'removed',
        reason: 'eviction',
      }),
    ]);

    await fs.writeFile(
      path.join(workspace, 'alibaba.html'),
      '<html>kept</html>',
    );
    const rerecorded = await store.upsertMany([
      {
        title: 'alibaba.html',
        workspacePath: 'alibaba.html',
        source: 'client',
        clientId: 'client-a',
      },
    ]);
    expect(rerecorded.changes).toEqual([
      expect.objectContaining({
        action: 'created',
        artifact: expect.objectContaining({
          workspacePath: 'alibaba.html',
          source: 'client',
        }),
      }),
    ]);
  });

  it('ignores a published content hash supplied by an untrusted caller', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-untrusted-published-hash',
      workspaceCwd: workspace,
    });
    const created = await store.upsertMany([
      {
        title: 'Client page',
        source: 'client',
        clientId: 'client-a',
        url: 'https://example.com/client-page',
        metadata: { 'qwen.published.sha256': 'a'.repeat(64), keep: true },
      },
    ]);

    expect(created.changes[0]?.artifact?.metadata).toEqual({ keep: true });
  });

  it('does not count injected workspace hash metadata against the user metadata limit', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-workspace-metadata-budget',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'budget.txt'), 'budget');
    const metadata = { payload: 'x'.repeat(4096) };
    while (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > 4096) {
      metadata.payload = metadata.payload.slice(0, -1);
    }

    const created = await store.upsertMany(
      [{ title: 'Budget', workspacePath: 'budget.txt', metadata }],
      { strict: true },
    );

    expect(created.changes[0]?.artifact).toMatchObject({
      metadata: {
        payload: metadata.payload,
        'qwen.workspace.sha256': createHash('sha256')
          .update('budget')
          .digest('hex'),
        'qwen.workspace.mtimeMs': expect.any(Number),
      },
    });
  });

  it('strips user-supplied reserved workspace metadata when the file is missing', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-reserved-metadata',
      workspaceCwd: workspace,
    });

    const result = await store.upsertMany([
      {
        title: 'Missing workspace artifact',
        workspacePath: 'missing.txt',
        metadata: {
          'qwen.workspace.sha256': 'a'.repeat(64),
          'qwen.workspace.mtimeMs': 123,
          'qwen.workspace.sizeBytes': 12,
          keep: true,
        },
      },
    ]);

    expect(result.changes[0]?.artifact?.metadata).toEqual({ keep: true });
    expect(result.changes[0]?.artifact?.status).toBe('missing');
  });

  it('prevents one client from removing another client retained artifact', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-client-owner',
      workspaceCwd: workspace,
    });

    const created = await store.upsertMany([
      {
        title: 'Client link',
        source: 'client',
        clientId: 'client-a',
        url: 'https://example.com/client-a',
      },
    ]);
    const artifactId = created.changes[0]!.artifactId;

    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        store.remove(artifactId, { clientId: 'client-b' }),
      ).rejects.toBeInstanceOf(SessionArtifactAuthorizationError);
      await expect(store.remove(artifactId)).rejects.toBeInstanceOf(
        SessionArtifactAuthorizationError,
      );
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('remove_denied');
      expect(logged).toContain('client-a');
      expect(logged).toContain('client-b');
      expect(logged).toContain('<anonymous>');
    } finally {
      stderr.mockRestore();
    }
    const listed = await store.list();
    expect(listed).toMatchObject({
      artifacts: [{ id: artifactId }],
    });
    expect(listed.artifacts[0]).not.toHaveProperty('clientId');

    await expect(
      store.remove(artifactId, { clientId: 'client-a' }),
    ).resolves.toMatchObject({
      changes: [{ action: 'removed', artifactId, reason: 'explicit' }],
    });
  });

  it('prevents one client from upserting another client retained artifact', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-client-upsert-owner',
      workspaceCwd: workspace,
    });

    const created = await store.upsertMany([
      {
        title: 'Client A link',
        source: 'client',
        clientId: 'client-a',
        url: 'https://example.com/client-owned',
        metadata: { owner: 'a' },
      },
    ]);
    const artifactId = created.changes[0]!.artifactId;

    await expect(
      store.upsertMany(
        [
          {
            title: 'Client B rewrite',
            source: 'client',
            clientId: 'client-b',
            url: 'https://example.com/client-owned',
            metadata: { owner: 'b' },
            retention: 'restorable',
          },
        ],
        { strict: true },
      ),
    ).rejects.toBeInstanceOf(SessionArtifactAuthorizationError);

    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: artifactId,
          title: 'Client A link',
          metadata: { owner: 'a' },
          retention: 'ephemeral',
        },
      ],
    });
    const listed = await store.list();
    expect(listed.artifacts[0]).not.toHaveProperty('clientId');
  });

  it('ignores explicit client retention flags from non-client sources', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-client-retained-source',
      workspaceCwd: workspace,
    });

    const created = await store.upsertMany([
      {
        title: 'Tool retained',
        source: 'tool',
        clientRetained: true,
        url: 'https://example.com/tool-retained',
      },
    ]);

    expect(created.changes[0]?.artifact).toMatchObject({
      source: 'tool',
      clientRetained: false,
    });
  });

  it('skips cross-client upsert conflicts without dropping the batch', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-client-upsert-owner-batch',
      workspaceCwd: workspace,
    });

    const owned = await store.upsertMany([
      {
        title: 'Client A link',
        source: 'client',
        clientId: 'client-a',
        url: 'https://example.com/client-owned-batch',
        metadata: { owner: 'a' },
      },
    ]);
    const ownedId = owned.changes[0]!.artifactId;

    const result = await store.upsertMany([
      {
        title: 'Client B rewrite',
        source: 'client',
        clientId: 'client-b',
        url: 'https://example.com/client-owned-batch',
        metadata: { owner: 'b' },
        retention: 'restorable',
      },
      {
        title: 'Tool output',
        url: 'https://example.com/tool-output',
      },
    ]);

    expect(result.warnings).toEqual([
      `artifact ${ownedId} is owned by a different client`,
    ]);
    expect(result.changes).toMatchObject([
      {
        action: 'created',
        artifact: { title: 'Tool output' },
      },
    ]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: ownedId,
          title: 'Client A link',
          metadata: { owner: 'a' },
        },
        {
          title: 'Tool output',
        },
      ],
    });
    const listed = await store.list();
    expect(listed.artifacts[0]).not.toHaveProperty('clientId');
  });

  it('keeps client ids live while omitting them from durable artifact records', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const url = 'https://example.com/client';
    const store = new SessionArtifactStore({
      sessionId: 's1-client-id-durable',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });

    const created = await store.upsertMany(
      [
        {
          title: 'Client artifact',
          url,
          source: 'client',
          clientId: 'client-a',
        },
      ],
      { strict: true },
    );

    expect(created.changes[0]?.artifact).not.toHaveProperty('clientId');
    const listed = await store.list();
    expect(listed.artifacts[0]).not.toHaveProperty('clientId');
    await expect(
      store.remove(created.changes[0]!.artifactId, { clientId: 'client-b' }),
    ).rejects.toBeInstanceOf(SessionArtifactAuthorizationError);
    await expect(
      store.remove(created.changes[0]!.artifactId, { clientId: 'client-a' }),
    ).resolves.toMatchObject({
      changes: [
        {
          action: 'removed',
          artifactId: created.changes[0]!.artifactId,
          reason: 'explicit',
        },
      ],
    });
    expect(events[0]?.changes[0]?.artifact).not.toHaveProperty('clientId');
    expect(events[0]?.changes[0]?.artifact).not.toHaveProperty('restoreState');
    expect(events[0]?.changes[0]?.artifact).not.toHaveProperty(
      'persistenceWarning',
    );
    await expect(
      store.upsertMany(
        [
          {
            title: 'Client artifact',
            url,
            source: 'client',
            clientId: 'client-a',
            retention: 'restorable',
          },
        ],
        { strict: true },
      ),
    ).resolves.toMatchObject({
      changes: [
        {
          action: 'created',
          artifactId: created.changes[0]!.artifactId,
        },
      ],
    });
  });

  it('drops legacy client ownership from restored durable artifact records', async () => {
    const owner = 'client-a';
    const sessionId = 's1-restored-client-owner';
    const url = 'https://example.com/owned-restored-artifact';
    const artifactId = stableSessionArtifactId(sessionId, `url:${url}`);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });

    const persistedArtifact = {
      id: artifactId,
      kind: 'link',
      storage: 'external_url',
      source: 'client',
      status: 'available',
      title: 'Owned restored artifact',
      url,
      retention: 'restorable',
      clientRetained: true,
      createdAt: '2026-07-04T00:00:00.000Z',
      updatedAt: '2026-07-04T00:00:00.000Z',
      clientId: owner,
    } satisfies RebuiltSessionArtifactSnapshot['artifacts'][number];

    await store.restore({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts: [persistedArtifact],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    } satisfies RebuiltSessionArtifactSnapshot);

    const listed = await store.list();
    expect(listed.artifacts[0]).toMatchObject({
      id: artifactId,
    });
    expect(listed.artifacts[0]).not.toHaveProperty('clientId');
    await expect(
      store.remove(artifactId, { clientId: 'client-b' }),
    ).resolves.toMatchObject({
      changes: [{ action: 'removed', artifactId, reason: 'explicit' }],
    });
  });

  it('rolls back received sequence when strict upsert persistence fails', async () => {
    let fail = false;
    const store = new SessionArtifactStore({
      sessionId: 's1-upsert-sequence-rollback',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          if (fail) throw new Error('persist failed');
        },
        recordSnapshot: async () => {},
      },
    });
    const sequenceState = store as unknown as { receivedSeq: number };

    await store.upsertMany(
      [{ title: 'First', url: 'https://example.com/first' }],
      { strict: true },
    );
    expect(sequenceState.receivedSeq).toBe(1);

    fail = true;
    await expect(
      store.upsertMany(
        [{ title: 'Second', url: 'https://example.com/second' }],
        { strict: true },
      ),
    ).rejects.toThrow('persist failed');
    expect(sequenceState.receivedSeq).toBe(1);

    fail = false;
    await store.upsertMany(
      [{ title: 'Third', url: 'https://example.com/third' }],
      { strict: true },
    );
    expect(sequenceState.receivedSeq).toBe(2);
  });

  it('does not consume persistence sequence when strict event writes fail', async () => {
    let fail = false;
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's1-persistence-sequence-rollback',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          if (fail) throw new Error('persist failed');
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });

    fail = true;
    await expect(
      store.upsertMany(
        [{ title: 'First', url: 'https://example.com/sequence-first' }],
        { strict: true },
      ),
    ).rejects.toThrow('persist failed');

    fail = false;
    await store.upsertMany(
      [{ title: 'Second', url: 'https://example.com/sequence-second' }],
      { strict: true },
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ sequence: 1 });
  });

  it('serializes concurrent store operations', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's1-queue',
      workspaceCwd: workspace,
    });

    const first = store.upsertMany([
      { title: 'First', url: 'https://example.com/first' },
    ]);
    const second = store.upsertMany([
      { title: 'Second', url: 'https://example.com/second' },
    ]);
    const listed = store.list();

    await expect(first).resolves.toMatchObject({
      changes: [
        {
          action: 'created',
          artifact: { title: 'First' },
        },
      ],
    });
    await expect(second).resolves.toMatchObject({
      changes: [
        {
          action: 'created',
          artifact: { title: 'Second' },
        },
      ],
    });
    await expect(listed).resolves.toMatchObject({
      artifacts: [{ title: 'First' }, { title: 'Second' }],
    });

    const firstId = (await first).changes[0]?.artifactId;
    const removed = store.remove(firstId!);
    const afterRemove = store.list();

    await expect(removed).resolves.toMatchObject({
      changes: [
        {
          action: 'removed',
          artifactId: firstId,
          reason: 'explicit',
        },
      ],
    });
    await expect(afterRemove).resolves.toMatchObject({
      artifacts: [{ title: 'Second' }],
    });
  });

  it('rejects untrusted published artifacts and allows trusted published upgrades', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Forged',
            storage: 'published',
            url: 'https://example.com/artifact',
          },
        ],
        { strict: true },
      ),
    ).rejects.toBeInstanceOf(SessionArtifactValidationError);
    await store.upsertMany([
      { title: 'Link', url: 'https://example.com/artifact' },
    ]);
    const upgraded = await store.upsertMany(
      [
        {
          title: 'Published',
          storage: 'published',
          url: 'https://example.com/artifact',
          managedId: 'managed-1',
        },
      ],
      { trustedPublisher: true },
    );

    expect(upgraded.changes).toHaveLength(2);
    expect(upgraded.changes[0]).toMatchObject({
      action: 'removed',
      reason: 'explicit',
    });
    expect(upgraded.changes[1]).toMatchObject({
      action: 'updated',
      artifact: {
        title: 'Published',
        storage: 'published',
        managedId: 'managed-1',
      },
    });
    expect(upgraded.changes[1]?.artifact).not.toHaveProperty('workspacePath');
  });

  it('uses managedId as identity when published artifacts also include a url', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-managed-identity',
      workspaceCwd: workspace,
    });

    const first = await store.upsertMany(
      [
        {
          title: 'Published A',
          storage: 'published',
          managedId: 'managed-a',
          url: 'https://example.com/shared',
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    const second = await store.upsertMany(
      [
        {
          title: 'Published B',
          storage: 'published',
          managedId: 'managed-b',
          url: 'https://example.com/shared',
        },
      ],
      { strict: true, trustedPublisher: true },
    );

    expect(first.changes[0]?.action).toBe('created');
    expect(second.changes[0]?.action).toBe('created');
    expect((await store.list()).artifacts).toEqual([
      expect.objectContaining({ managedId: 'managed-a' }),
      expect.objectContaining({ managedId: 'managed-b' }),
    ]);
  });

  it('updates a republished managed artifact when its published url changes', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-published-refresh',
      workspaceCwd: workspace,
    });

    await store.upsertMany(
      [
        {
          title: 'Published A',
          storage: 'published',
          managedId: 'managed-a',
          url: 'https://old.example.com/artifact',
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    const refreshed = await store.upsertMany(
      [
        {
          title: 'Published B',
          storage: 'published',
          managedId: 'managed-a',
          url: 'https://new.example.com/artifact',
        },
      ],
      { strict: true, trustedPublisher: true },
    );

    expect(refreshed.changes).toHaveLength(1);
    expect(refreshed.changes[0]).toMatchObject({
      action: 'updated',
      artifact: {
        title: 'Published B',
        url: 'https://new.example.com/artifact',
      },
    });
    expect((await store.list()).artifacts).toHaveLength(1);
  });

  it('updates a republished artifact when only the content hash changes', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-published-hash-refresh',
      workspaceCwd: workspace,
    });
    const firstHash = 'a'.repeat(64);
    const secondHash = 'b'.repeat(64);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-24T00:00:00.000Z'));

    const created = await store.upsertMany(
      [
        {
          title: 'Dashboard',
          storage: 'published',
          managedId: 'managed-hash',
          url: 'https://example.com/dashboard',
          mimeType: 'text/html',
          sizeBytes: 20,
          metadata: { 'qwen.published.sha256': firstHash },
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    const createdAt = created.changes[0]?.artifact?.createdAt;
    vi.setSystemTime(new Date('2026-08-24T00:00:01.000Z'));

    const republished = await store.upsertMany(
      [
        {
          title: 'Dashboard',
          storage: 'published',
          managedId: 'managed-hash',
          url: 'https://example.com/dashboard',
          mimeType: 'text/html',
          sizeBytes: 20,
          metadata: { 'qwen.published.sha256': secondHash },
        },
      ],
      { strict: true, trustedPublisher: true },
    );

    expect(republished.changes).toHaveLength(1);
    expect(republished.changes[0]).toMatchObject({
      action: 'updated',
      artifact: {
        title: 'Dashboard',
        sizeBytes: 20,
        metadata: { 'qwen.published.sha256': secondHash },
      },
    });
    expect(republished.changes[0]?.artifact?.updatedAt).not.toBe(createdAt);
    expect(republished.changes[0]?.artifact?.createdAt).toBe(createdAt);
  });

  it('upgrades a workspace artifact when the artifact tool publishes the same path', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-published',
      workspaceCwd: workspace,
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    const artifactPath = path.join(workspace, 'reports/dashboard.html');
    const artifactUrl = pathToFileURL(artifactPath).href;
    await fs.writeFile(artifactPath, 'hello');

    const created = await store.upsertMany(
      [{ title: 'Draft', workspacePath: 'reports/dashboard.html' }],
      { strict: true },
    );
    const upgraded = await store.upsertMany(
      [
        {
          title: 'Published dashboard',
          storage: 'published',
          managedId: managedIdForWorkspacePath('reports/dashboard.html'),
          url: artifactUrl,
          mimeType: 'text/html',
        },
      ],
      { strict: true, trustedPublisher: true },
    );

    const publishedId = upgraded.changes[1]?.artifact?.id;
    expect(publishedId).toBeDefined();
    expect(publishedId).not.toBe(created.changes[0]?.artifactId);
    expect(upgraded.changes).toHaveLength(2);
    expect(upgraded.changes[0]).toMatchObject({
      action: 'removed',
      reason: 'explicit',
    });
    expect(upgraded.changes[0]).not.toHaveProperty('durableTombstoneRequired');
    expect(upgraded.changes[1]).toMatchObject({
      action: 'updated',
      artifactId: publishedId,
      artifact: {
        storage: 'published',
        title: 'Published dashboard',
        managedId: managedIdForWorkspacePath('reports/dashboard.html'),
        url: artifactUrl,
      },
    });
    expect(upgraded.changes[1]?.artifact).not.toHaveProperty('workspacePath');
    expect((await store.list()).artifacts).toMatchObject([{ id: publishedId }]);

    const republished = await store.upsertMany(
      [
        {
          title: 'Republished dashboard',
          storage: 'published',
          managedId: managedIdForWorkspacePath('reports/dashboard.html'),
          url: artifactUrl,
          mimeType: 'text/html',
        },
      ],
      { strict: true, trustedPublisher: true },
    );

    expect(republished.changes).toHaveLength(1);
    expect(republished.changes[0]).toMatchObject({
      action: 'updated',
      artifactId: publishedId,
      artifact: {
        id: publishedId,
        storage: 'published',
        title: 'Republished dashboard',
        managedId: managedIdForWorkspacePath('reports/dashboard.html'),
        url: artifactUrl,
      },
    });
    expect((await store.list()).artifacts).toHaveLength(1);
  });

  it('keeps published artifacts detached when their original workspace path is recorded again', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-published-rerecord-workspace',
      workspaceCwd: workspace,
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    const artifactPath = path.join(workspace, 'reports/dashboard.html');
    const artifactUrl = pathToFileURL(artifactPath).href;
    await fs.writeFile(artifactPath, 'hello');

    await store.upsertMany(
      [{ title: 'Draft', workspacePath: 'reports/dashboard.html' }],
      { strict: true },
    );
    const upgraded = await store.upsertMany(
      [
        {
          title: 'Published dashboard',
          storage: 'published',
          managedId: managedIdForWorkspacePath('reports/dashboard.html'),
          url: artifactUrl,
          mimeType: 'text/html',
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    const publishedId = upgraded.changes[1]?.artifactId;

    const repeated = await store.upsertMany(
      [{ title: 'Draft again', workspacePath: 'reports/dashboard.html' }],
      { strict: true },
    );

    expect(repeated.changes).toEqual([]);
    const artifact = (await store.list()).artifacts[0];
    expect(artifact).toMatchObject({
      id: publishedId,
      storage: 'published',
      status: 'available',
      url: artifactUrl,
    });
    expect(artifact).not.toHaveProperty('workspacePath');

    await fs.rm(artifactPath);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    try {
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            id: publishedId,
            storage: 'published',
            status: 'available',
          }),
        ],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates workspace title and description when the same path is recorded again', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-title',
      workspaceCwd: workspace,
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'reports/dashboard.html'), 'hello');

    const created = await store.upsertMany(
      [
        {
          title: 'Draft',
          description: 'First pass',
          workspacePath: 'reports/dashboard.html',
        },
      ],
      { strict: true },
    );
    const artifactId = created.changes[0]?.artifactId;

    const updated = await store.upsertMany(
      [
        {
          title: 'Final dashboard',
          description: 'Ready for review',
          workspacePath: 'reports/dashboard.html',
        },
      ],
      { strict: true },
    );

    expect(updated.changes).toHaveLength(1);
    expect(updated.changes[0]).toMatchObject({
      action: 'updated',
      artifactId,
      artifact: {
        id: artifactId,
        storage: 'workspace',
        title: 'Final dashboard',
        description: 'Ready for review',
        workspacePath: 'reports/dashboard.html',
      },
    });
    expect((await store.list()).artifacts).toMatchObject([
      {
        id: artifactId,
        title: 'Final dashboard',
        description: 'Ready for review',
        workspacePath: 'reports/dashboard.html',
      },
    ]);
  });

  it('keeps a stored description when a re-record derives one from its title', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-derived-description',
      workspaceCwd: workspace,
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'reports/report.html'), 'hello');

    const created = await store.upsertMany(
      [
        {
          title: 'Draft',
          description: 'Ready for review',
          workspacePath: 'reports/report.html',
        },
      ],
      { strict: true },
    );
    const artifactId = created.changes[0]?.artifactId;
    expect(created.changes[0]?.artifact).toMatchObject({
      title: 'Draft',
      description: 'Ready for review',
    });

    const updated = await store.upsertMany(
      [
        {
          title: 'report.html',
          description: 'Q3 report v2',
          workspacePath: 'reports/report.html',
          metadata: { derivedFromTitle: true },
          toolName: 'record_artifact',
        },
      ],
      { strict: true },
    );

    expect(updated.changes[0]).toMatchObject({
      action: 'updated',
      artifactId,
      artifact: {
        title: 'report.html',
        description: 'Ready for review',
      },
    });
    expect(updated.changes[0]?.artifact?.metadata).not.toHaveProperty(
      'derivedFromTitle',
    );
  });

  it('strips a derivedFromTitle marker from a write_file re-record', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-strip-derived-marker',
      workspaceCwd: workspace,
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'reports/sales.csv'), 'a,b\n');

    const created = await store.upsertMany(
      [
        {
          title: 'Quarterly sales report',
          description: 'Curated',
          workspacePath: 'reports/sales.csv',
          toolName: 'record_artifact',
        },
      ],
      { strict: true },
    );
    const artifactId = created.changes[0]?.artifactId;

    const updated = await store.upsertMany(
      [
        {
          title: 'sales.csv',
          workspacePath: 'reports/sales.csv',
          toolName: 'write_file',
          metadata: { derivedFromTitle: true, other: 'kept' },
        },
      ],
      { strict: true },
    );

    expect(updated.changes[0]?.artifact?.metadata).toMatchObject({
      other: 'kept',
    });
    expect(updated.changes[0]?.artifact?.metadata).not.toHaveProperty(
      'derivedFromTitle',
    );
    expect((await store.list()).artifacts).toMatchObject([
      {
        id: artifactId,
        title: 'Quarterly sales report',
        description: 'Curated',
        metadata: { other: 'kept' },
      },
    ]);
  });

  it('keeps a curated title when write_file re-records the same workspace path', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-preserve-title',
      workspaceCwd: workspace,
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'reports/sales.csv'), 'a,b\n');

    const created = await store.upsertMany(
      [
        {
          title: 'Quarterly sales report',
          description: 'Curated',
          workspacePath: 'reports/sales.csv',
          toolName: 'record_artifact',
        },
      ],
      { strict: true },
    );
    const artifactId = created.changes[0]?.artifactId;

    await store.upsertMany(
      [
        {
          title: 'sales.csv',
          workspacePath: 'reports/sales.csv',
          toolName: 'write_file',
        },
      ],
      { strict: true },
    );

    expect((await store.list()).artifacts).toMatchObject([
      {
        id: artifactId,
        title: 'Quarterly sales report',
        description: 'Curated',
        toolName: 'record_artifact',
      },
    ]);
  });

  it('keeps a curated title after write_file then record_artifact then write_file', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-write-then-curate',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.html'), '<html>ok</html>');

    await store.upsertMany(
      [
        {
          title: 'report.html',
          workspacePath: 'report.html',
          toolName: 'write_file',
          toolCallId: 'call-write',
        },
      ],
      { strict: true },
    );
    await store.upsertMany(
      [
        {
          title: 'Q3 Report',
          workspacePath: 'report.html',
          toolName: 'record_artifact',
          toolCallId: 'call-record',
        },
      ],
      { strict: true },
    );
    await store.upsertMany(
      [
        {
          title: 'report.html',
          workspacePath: 'report.html',
          toolName: 'write_file',
        },
      ],
      { strict: true },
    );

    expect((await store.list()).artifacts).toMatchObject([
      {
        title: 'Q3 Report',
        toolName: 'record_artifact',
        toolCallId: 'call-record',
      },
    ]);
  });

  it('keeps a curated title when a record_artifact hook re-records the same path', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-record-hook',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.html'), '<html>ok</html>');

    await store.upsertMany(
      [
        {
          title: 'Q3 Report',
          workspacePath: 'report.html',
          source: 'tool',
          toolName: 'record_artifact',
        },
      ],
      { strict: true },
    );
    await store.upsertMany(
      [
        {
          title: 'report.html',
          workspacePath: 'report.html',
          source: 'hook',
          toolName: 'record_artifact',
          hookEventName: 'PostToolUse',
        },
      ],
      { strict: true },
    );

    expect((await store.list()).artifacts).toMatchObject([
      {
        title: 'Q3 Report',
        source: 'tool',
        toolName: 'record_artifact',
      },
    ]);
  });

  it('keeps a title curated without toolName when write_file later auto-records', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-unattributed-title',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'notes.html'), '<html>ok</html>');

    await store.upsertMany(
      [
        {
          title: 'notes.html',
          workspacePath: 'notes.html',
          toolName: 'write_file',
        },
      ],
      { strict: true },
    );
    await store.upsertMany(
      [
        {
          title: 'Release notes',
          workspacePath: 'notes.html',
        },
      ],
      { strict: true },
    );
    await store.upsertMany(
      [
        {
          title: 'notes.html',
          workspacePath: 'notes.html',
          toolName: 'write_file',
        },
      ],
      { strict: true },
    );

    expect((await store.list()).artifacts).toMatchObject([
      {
        title: 'Release notes',
      },
    ]);
    expect((await store.list()).artifacts[0]?.toolName).toBeUndefined();
  });

  it('keeps a hook-curated title when write_file later auto-records the same path', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-hook-title',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'sales.csv'), 'a,b\n');

    await store.upsertMany(
      [
        {
          title: 'Quarterly sales report',
          workspacePath: 'sales.csv',
          source: 'hook',
          toolName: 'write_file',
          hookEventName: 'PostToolUse',
        },
      ],
      { strict: true },
    );
    await store.upsertMany(
      [
        {
          title: 'sales.csv',
          workspacePath: 'sales.csv',
          source: 'tool',
          toolName: 'write_file',
        },
      ],
      { strict: true },
    );

    expect((await store.list()).artifacts).toMatchObject([
      {
        title: 'Quarterly sales report',
        source: 'hook',
        toolName: 'write_file',
      },
    ]);
  });

  it('keeps the existing description when a re-record omits it', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-rerecord-keep-description',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'notes.html'), '<html>ok</html>');

    await store.upsertMany(
      [
        {
          title: 'Draft',
          description: 'Keep me',
          workspacePath: 'notes.html',
        },
      ],
      { strict: true },
    );

    const updated = await store.upsertMany(
      [
        {
          title: 'Final notes',
          workspacePath: 'notes.html',
        },
      ],
      { strict: true },
    );

    expect(updated.changes[0]?.artifact).toMatchObject({
      title: 'Final notes',
      description: 'Keep me',
    });
  });

  it('uses the later title when the same workspace path appears twice in one batch', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-workspace-batch-duplicate',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'dup.html'), '<html>ok</html>');

    const created = await store.upsertMany(
      [
        {
          title: 'First',
          description: 'Old',
          workspacePath: 'dup.html',
        },
        {
          title: 'Second',
          description: 'New',
          workspacePath: 'dup.html',
        },
      ],
      { strict: true },
    );

    expect(created.changes).toHaveLength(1);
    expect(created.changes[0]?.artifact).toMatchObject({
      title: 'Second',
      description: 'New',
    });
  });

  it('accepts trusted published file urls outside the workspace', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-published-file-url',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'secret.html'), 'secret');
      await expect(
        store.upsertMany(
          [
            {
              title: 'Outside file',
              storage: 'published',
              managedId: 'outside-file',
              url: pathToFileURL(path.join(outside, 'secret.html')).href,
            },
          ],
          { strict: true, trustedPublisher: true },
        ),
      ).resolves.toMatchObject({
        changes: [
          {
            artifact: {
              storage: 'published',
              retention: 'ephemeral',
              url: pathToFileURL(path.join(outside, 'secret.html')).href,
            },
          },
        ],
      });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('does not persist trusted local published file urls', async () => {
    const sessionId = 's2-published-file-url-ephemeral';
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      const url = pathToFileURL(path.join(outside, 'page.html')).href;
      await fs.writeFile(path.join(outside, 'page.html'), '<html>ok</html>');
      const snapshot = await writePersistedSnapshot(
        sessionId,
        workspace,
        'c93b4bad-1e90-4f17-b8ef-2ccc89d5a97b',
      );
      const created = await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local published page',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId: 'a582c3d4-1111-4111-8111-111111111111',
            url,
            retention: 'restorable',
          },
          {
            kind: 'html',
            title: snapshot.title,
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId: snapshot.managedId,
            url: snapshot.url,
            metadata: snapshot.metadata,
          },
        ],
        { strict: true, trustedPublisher: true },
      );

      expect(created.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            artifact: expect.objectContaining({
              title: 'Local published page',
              retention: 'ephemeral',
            }),
          }),
          expect.objectContaining({
            artifact: expect.objectContaining({
              id: snapshot.id,
              retention: 'restorable',
            }),
          }),
        ]),
      );
      expect(
        created.changes.find(
          (change) => change.artifact?.title === 'Local published page',
        )?.artifact,
      ).not.toHaveProperty('persistedAt');
      expect(events).toHaveLength(1);
      expect(events[0]?.changes).toHaveLength(1);
      expect(events[0]?.changes[0]?.artifactId).toBe(snapshot.id);
      expect(events[0]?.changes[0]?.artifact?.url).toBe(snapshot.url);
      const localId = created.changes.find(
        (change) => change.artifact?.title === 'Local published page',
      )?.artifactId;
      expect(
        stderr.mock.calls.map((call) => String(call[0])).join(''),
      ).toContain(
        `action=local_published_coerced_ephemeral artifactId=${localId} requestedRetention=restorable`,
      );
      await expect(store.list()).resolves.toMatchObject({
        artifacts: expect.arrayContaining([
          expect.objectContaining({
            title: 'Local published page',
            retention: 'ephemeral',
          }),
          expect.objectContaining({
            id: snapshot.id,
            retention: 'restorable',
          }),
        ]),
      });
    } finally {
      stderr.mockRestore();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects untrusted file urls', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's2-untrusted-file-url',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Local file',
            url: pathToFileURL(path.join(workspace, 'report.html')).href,
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'url' });
  });

  it('evicts non-retained old artifacts before client-retained artifacts', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's3',
      workspaceCwd: workspace,
      maxArtifacts: 2,
    });

    const client = await store.upsertMany([
      {
        title: 'Client link',
        source: 'client',
        url: 'https://example.com/client',
      },
    ]);
    const tool = await store.upsertMany([
      { title: 'Tool link', url: 'https://example.com/tool' },
    ]);
    const overflow = await store.upsertMany([
      { title: 'New link', url: 'https://example.com/new' },
    ]);

    expect(overflow.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: tool.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
    expect((await store.list()).artifacts.map((a) => a.id)).toContain(
      client.changes[0]?.artifactId,
    );
  });

  it('evicts the oldest client-retained artifact when no other overflow candidate exists', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's3-retained',
      workspaceCwd: workspace,
      maxArtifacts: 2,
    });

    const first = await store.upsertMany([
      {
        title: 'Retained one',
        source: 'client',
        url: 'https://example.com/retained-one',
      },
    ]);
    const second = await store.upsertMany([
      {
        title: 'Retained two',
        source: 'client',
        url: 'https://example.com/retained-two',
      },
    ]);

    const overflow = await store.upsertMany([
      { title: 'Tool overflow', url: 'https://example.com/tool-overflow' },
    ]);

    expect(overflow.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: first.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
    expect(
      overflow.changes.find(
        (change) => change.artifactId === first.changes[0]?.artifactId,
      ),
    ).not.toHaveProperty('durableTombstoneRequired');
    expect(
      (await store.list()).artifacts.map((artifact) => artifact.id),
    ).toEqual([second.changes[0]?.artifactId, overflow.changes[0]?.artifactId]);
  });

  it('writes eviction removals to durable persistence', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's3-durable-eviction',
      workspaceCwd: workspace,
      maxArtifacts: 1,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const first = await store.upsertMany(
      [{ title: 'First', url: 'https://example.com/first' }],
      { strict: true },
    );
    await store.upsertMany(
      [{ title: 'Second', url: 'https://example.com/second' }],
      { strict: true },
    );

    expect(events.at(-1)?.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: first.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
  });

  it('drops newest artifacts created in the same batch when no older eviction candidate exists', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's3-same-batch-overflow',
      workspaceCwd: workspace,
      maxArtifacts: 1,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      const overflow = await store.upsertMany([
        { title: 'First link', url: 'https://example.com/first' },
        { title: 'Second link', url: 'https://example.com/second' },
      ]);

      expect(overflow.changes).toHaveLength(1);
      expect(overflow.changes[0]?.artifact).toMatchObject({
        title: 'First link',
      });
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [{ title: 'First link' }],
      });

      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('action=dropped');
      expect(logged).toContain('max artifacts exceeded');
      expect(overflow.warnings?.join(' ') ?? '').toMatch(
        /dropped 1 newly created artifacts because the store is full/,
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('rejects workspace path traversal', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's4',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany([{ title: 'Escape', workspacePath: '../outside.txt' }], {
        strict: true,
      }),
    ).rejects.toMatchObject({ field: 'workspacePath' });
  });

  it('normalizes workspace paths against the resolved workspace cwd', async () => {
    const symlinkWorkspace = `${workspace}-link`;
    await fs.symlink(workspace, symlinkWorkspace, 'dir');
    try {
      const store = new SessionArtifactStore({
        sessionId: 's4-symlink-workspace',
        workspaceCwd: symlinkWorkspace,
      });
      await fs.writeFile(path.join(workspace, 'via-link.txt'), 'hello');

      await expect(
        store.upsertMany(
          [
            {
              title: 'Via link',
              workspacePath: `../${path.basename(workspace)}/via-link.txt`,
            },
          ],
          { strict: true },
        ),
      ).resolves.toMatchObject({
        changes: [
          {
            artifact: {
              workspacePath: 'via-link.txt',
              status: 'available',
            },
          },
        ],
      });
    } finally {
      await fs.rm(symlinkWorkspace, { force: true });
    }
  });

  it('accepts workspace entries whose names start with two dots', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's4-dot-prefix',
      workspaceCwd: workspace,
    });
    await fs.mkdir(path.join(workspace, '..data'), { recursive: true });
    await fs.writeFile(path.join(workspace, '..data/report.html'), 'hello');

    await expect(
      store.upsertMany(
        [{ title: 'Projected volume', workspacePath: '..data/report.html' }],
        { strict: true },
      ),
    ).resolves.toMatchObject({
      changes: [
        {
          artifact: {
            workspacePath: '..data/report.html',
            status: 'available',
          },
        },
      ],
    });
  });

  it('drops invalid artifacts in non-strict batches and keeps valid ones', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's4-non-strict',
      workspaceCwd: workspace,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      const result = await store.upsertMany([
        {
          title: 'Forged',
          storage: 'published',
          url: 'https://example.com/forged',
        },
        {
          title: 'Valid',
          url: 'https://example.com/valid',
        },
      ]);

      expect(result.changes).toHaveLength(1);
      expect(result.changes[0]?.artifact).toMatchObject({ title: 'Valid' });
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('published artifacts are reserved');
    } finally {
      stderr.mockRestore();
    }
  });

  it('keeps first display fields and only enriches missing metadata keys', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5',
      workspaceCwd: workspace,
    });

    await store.upsertMany([
      {
        title: 'Tool title',
        source: 'tool',
        toolName: 'first_tool',
        url: 'https://example.com/resource',
        metadata: { owner: 'first' },
      },
    ]);

    const clientUpdate = await store.upsertMany([
      {
        title: 'Client title',
        source: 'client',
        clientId: 'client-1',
        url: 'https://example.com/resource',
        metadata: { owner: 'client', retainedBy: 'client' },
      },
    ]);
    expect(clientUpdate.changes[0]?.artifact).toMatchObject({
      title: 'Tool title',
      source: 'tool',
      toolName: 'first_tool',
      clientRetained: true,
      metadata: { owner: 'first' },
    });
    expect(clientUpdate.changes[0]?.artifact).not.toHaveProperty('clientId');

    await store.upsertMany([
      {
        title: 'Hook title',
        source: 'hook',
        hookEventName: 'PostToolUse',
        url: 'https://example.com/resource',
        metadata: { hookKey: 'ignored' },
      },
    ]);

    const repeatedTool = await store.upsertMany([
      {
        title: 'Second tool title',
        source: 'tool',
        toolName: 'second_tool',
        url: 'https://example.com/resource',
        metadata: { toolKey: 'added', toString: 'own-key' },
      },
    ]);
    expect(repeatedTool.changes[0]?.artifact).toMatchObject({
      title: 'Tool title',
      source: 'tool',
      toolName: 'first_tool',
      metadata: {
        owner: 'first',
        toolKey: 'added',
        toString: 'own-key',
      },
    });
    expect(
      Object.hasOwn(
        repeatedTool.changes[0]?.artifact?.metadata ?? {},
        'toString',
      ),
    ).toBe(true);
    expect(repeatedTool.changes[0]?.artifact?.metadata).not.toHaveProperty(
      'hookKey',
    );
  });

  it('logs and keeps existing metadata when a merge would exceed the limit', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-metadata-overflow',
      workspaceCwd: workspace,
    });
    const largeValue = 'x'.repeat(4070);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      const created = await store.upsertMany(
        [
          {
            title: 'Link',
            url: 'https://example.com/resource',
            metadata: { blob: largeValue },
          },
        ],
        { strict: true },
      );
      const artifactId = created.changes[0]?.artifactId;

      const repeated = await store.upsertMany(
        [
          {
            title: 'Ignored title',
            url: 'https://example.com/resource',
            metadata: { extra: 'y'.repeat(20) },
          },
        ],
        { strict: true },
      );

      expect(repeated.changes).toEqual([]);
      expect((await store.list()).artifacts[0]?.metadata).toEqual({
        blob: largeValue,
      });
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('metadata_merge_dropped');
      expect(logged).toContain(artifactId);
    } finally {
      stderr.mockRestore();
    }
  });

  it('does not count injected workspace hash metadata against the merge limit', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-workspace-metadata-merge-budget',
      workspaceCwd: workspace,
    });
    const workspacePath = 'merge-budget.txt';
    const metadata = { payload: 'x'.repeat(4096) };
    while (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > 4096) {
      metadata.payload = metadata.payload.slice(0, -1);
    }
    await fs.writeFile(path.join(workspace, workspacePath), 'before');
    const oldSha = createHash('sha256').update('before').digest('hex');

    await store.upsertMany([{ title: 'Budget', workspacePath, metadata }], {
      strict: true,
    });
    await fs.writeFile(path.join(workspace, workspacePath), 'after');
    const newSha = createHash('sha256').update('after').digest('hex');

    const updated = await store.upsertMany(
      [{ title: 'Budget update', workspacePath }],
      { strict: true },
    );

    expect(updated.changes[0]?.artifact).toMatchObject({
      metadata: {
        payload: metadata.payload,
        'qwen.workspace.sha256': newSha,
        'qwen.workspace.mtimeMs': expect.any(Number),
      },
      status: 'available',
    });
    expect(updated.changes[0]?.artifact?.metadata).not.toMatchObject({
      'qwen.workspace.sha256': oldSha,
    });
  });

  it('does not merge client metadata into a published tool artifact', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-published-metadata-source',
      workspaceCwd: workspace,
    });

    await store.upsertMany(
      [
        {
          title: 'Published',
          storage: 'published',
          url: 'https://example.com/published',
          metadata: { publisher: 'tool' },
        },
      ],
      { strict: true, trustedPublisher: true },
    );

    const clientUpdate = await store.upsertMany([
      {
        title: 'Client link',
        source: 'client',
        clientId: 'client-1',
        url: 'https://example.com/published',
        metadata: { injected: 'client' },
      },
    ]);

    expect(clientUpdate.changes[0]?.artifact).toMatchObject({
      source: 'tool',
      clientRetained: true,
      metadata: { publisher: 'tool' },
    });
    expect(clientUpdate.changes[0]?.artifact?.metadata).not.toHaveProperty(
      'injected',
    );
  });

  it('coalesces duplicate identities within one upsert batch', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-coalesce',
      workspaceCwd: workspace,
    });

    const result = await store.upsertMany([
      {
        title: 'Tool title',
        source: 'tool',
        toolName: 'first_tool',
        url: 'https://example.com/same',
        metadata: { owner: 'tool' },
      },
      {
        title: 'Client title',
        source: 'client',
        clientId: 'client-1',
        url: 'https://example.com/same',
        metadata: { retainedBy: 'client' },
      },
      {
        title: 'Hook title',
        source: 'hook',
        hookEventName: 'PostToolUse',
        url: 'https://example.com/same',
        metadata: { hookKey: 'ignored' },
      },
    ]);

    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]?.artifact).toMatchObject({
      title: 'Tool title',
      source: 'tool',
      toolName: 'first_tool',
      clientRetained: true,
      metadata: { owner: 'tool' },
    });
    expect(result.changes[0]?.artifact).not.toHaveProperty('clientId');
    expect(result.changes[0]?.artifact).not.toHaveProperty('hookEventName');
    expect(result.changes[0]?.artifact?.metadata).not.toHaveProperty('hookKey');
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ title: 'Tool title' }],
    });
  });

  it('keeps strongest retention when coalescing duplicate identities', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-coalesce-retention',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });

    const result = await store.upsertMany(
      [
        {
          title: 'Ephemeral',
          url: 'https://example.com/retention',
          retention: 'ephemeral',
        },
        {
          title: 'Restorable',
          url: 'https://example.com/retention',
          retention: 'restorable',
        },
      ],
      { strict: true },
    );

    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]?.artifact).toMatchObject({
      title: 'Ephemeral',
      retention: 'restorable',
    });
  });

  it('keeps explicit ephemeral retention while coalescing implicit duplicates', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-coalesce-explicit-ephemeral',
      workspaceCwd: workspace,
    });
    const url = 'https://example.com/coalesce-ephemeral';

    const result = await store.upsertMany([
      {
        title: 'Ephemeral',
        source: 'client',
        clientId: 'client-1',
        url,
        retention: 'ephemeral',
      },
      {
        title: 'Implicit duplicate',
        source: 'client',
        clientId: 'client-1',
        url,
        metadata: { refreshed: true },
      },
    ]);

    expect(result.changes[0]?.artifact).toMatchObject({
      url,
      retention: 'ephemeral',
    });
  });

  it('keeps explicit ephemeral retention across implicit updates', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-update-explicit-ephemeral',
      workspaceCwd: workspace,
    });
    const url = 'https://example.com/update-ephemeral';

    await store.upsertMany([
      {
        title: 'Ephemeral',
        source: 'client',
        clientId: 'client-1',
        url,
        retention: 'ephemeral',
      },
    ]);
    await store.upsertMany([
      {
        title: 'Implicit update',
        source: 'client',
        clientId: 'client-1',
        url,
        metadata: { refreshed: true },
      },
    ]);

    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ url, retention: 'ephemeral' }],
    });
  });

  it('persists explicit durable to ephemeral updates as sticky markers', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's5-explicit-ephemeral-marker',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const url = 'https://example.com/explicit-ephemeral-marker';

    const created = await store.upsertMany([{ title: 'Durable', url }], {
      strict: true,
    });
    const artifactId = created.changes[0]!.artifactId;
    const updated = await store.upsertMany(
      [{ title: 'Durable', url, retention: 'ephemeral' }],
      { strict: true },
    );

    expect(updated.changes).toEqual([
      expect.objectContaining({
        action: 'removed',
        artifactId,
        reason: 'unpin_to_ephemeral',
      }),
      expect.objectContaining({
        action: 'updated',
        artifactId,
        artifact: expect.objectContaining({ retention: 'ephemeral' }),
      }),
    ]);
    expect(updated.changes[1]?.artifact).not.toHaveProperty('persistedAt');
    expect(events.at(-1)?.changes).toEqual([
      expect.objectContaining({
        action: 'removed',
        artifactId,
        reason: 'unpin_to_ephemeral',
      }),
    ]);
  });

  it('infers artifact kind from storage and workspace extensions', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-kind',
      workspaceCwd: workspace,
    });

    const result = await store.upsertMany([
      { title: 'Page', workspacePath: 'reports/index.html' },
      { title: 'Image', workspacePath: 'screenshots/app.png' },
      { title: 'Notebook', workspacePath: 'analysis/run.ipynb' },
      { title: 'Sheet', workspacePath: 'data/table.xlsx' },
      { title: 'Unknown file', workspacePath: 'artifacts/blob.unknown' },
      { title: 'Managed item', managedId: 'ext-123' },
    ]);

    expect(result.changes.map((change) => change.artifact?.kind)).toEqual([
      'html',
      'image',
      'notebook',
      'document',
      'file',
      'other',
    ]);
  });

  it('expands a directory workspacePath into per-file artifacts', async () => {
    const dir = path.join(workspace, 'scheduler_timeline_daily');
    await fs.mkdir(path.join(dir, 'nested'), { recursive: true });
    await fs.writeFile(path.join(dir, 'day1.xlsx'), 'xlsx-1');
    await fs.writeFile(path.join(dir, 'day2.xlsx'), 'xlsx-2');
    await fs.writeFile(path.join(dir, '.hidden.xlsx'), 'hidden');
    await fs.writeFile(path.join(dir, '~$lock.xlsx'), 'lock');
    await fs.writeFile(path.join(dir, 'nested', 'day3.xlsx'), 'xlsx-3');

    const store = new SessionArtifactStore({
      sessionId: 's-dir-expand',
      workspaceCwd: workspace,
    });
    const result = await store.upsertMany(
      [
        {
          title: '调度实例时间线数据 - 按天拆分 (17个Excel文件)',
          kind: 'file',
          workspacePath: 'scheduler_timeline_daily',
          toolCallId: 'call-1',
        },
      ],
      { strict: true },
    );

    expect(
      result.changes.map((change) => change.artifact?.workspacePath),
    ).toEqual([
      'scheduler_timeline_daily/day1.xlsx',
      'scheduler_timeline_daily/day2.xlsx',
      'scheduler_timeline_daily/nested/day3.xlsx',
    ]);
    expect(result.changes.map((change) => change.artifact?.kind)).toEqual([
      'document',
      'document',
      'document',
    ]);
    expect(result.changes.map((change) => change.artifact?.title)).toEqual([
      'day1.xlsx',
      'day2.xlsx',
      'day3.xlsx',
    ]);
    expect(
      result.changes.every(
        (change) =>
          change.artifact?.description ===
          '调度实例时间线数据 - 按天拆分 (17个Excel文件)',
      ),
    ).toBe(true);
    expect(
      result.changes.every(
        (change) => change.artifact?.toolCallId === 'call-1',
      ),
    ).toBe(true);

    const listed = await store.list();
    expect(
      listed.artifacts.some(
        (artifact) => artifact.workspacePath === 'scheduler_timeline_daily',
      ),
    ).toBe(false);
  });

  it('does not mark a leftover directory workspacePath as available', async () => {
    await fs.writeFile(path.join(workspace, 'report.xlsx'), 'xlsx');
    const store = new SessionArtifactStore({
      sessionId: 's-dir-leftover',
      workspaceCwd: workspace,
    });
    await store.upsertMany(
      [{ title: 'Report', workspacePath: 'report.xlsx' }],
      { strict: true },
    );
    await fs.rm(path.join(workspace, 'report.xlsx'));
    await fs.mkdir(path.join(workspace, 'report.xlsx'));
    await fs.writeFile(path.join(workspace, 'report.xlsx', 'inner.xlsx'), 'y');

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 6_000);
    const listed = await store.list();
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0]?.status).not.toBe('available');
    expect(listed.artifacts[0]?.workspacePath).toBe('report.xlsx');
  });

  it('rejects directory expansion when metadata is not a plain object', async () => {
    await fs.mkdir(path.join(workspace, 'reports'));
    await fs.writeFile(path.join(workspace, 'reports', 'a.xlsx'), 'xlsx');
    const store = new SessionArtifactStore({
      sessionId: 's-dir-meta',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Reports',
            workspacePath: 'reports',
            metadata: ['a', 'b'] as never,
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });
  });

  it('rejects directory expansion when expanded metadata would exceed the budget', async () => {
    await fs.mkdir(path.join(workspace, 'reports-meta'));
    await fs.writeFile(path.join(workspace, 'reports-meta', 'a.xlsx'), 'xlsx');
    const store = new SessionArtifactStore({
      sessionId: 's-dir-meta-budget',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Reports',
            workspacePath: 'reports-meta',
            metadata: { note: 'n'.repeat(4080) },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });
  });

  it('rejects directory expansion when the parent title exceeds 200 characters', async () => {
    await fs.mkdir(path.join(workspace, 'reports-long'));
    await fs.writeFile(path.join(workspace, 'reports-long', 'a.xlsx'), 'xlsx');
    const store = new SessionArtifactStore({
      sessionId: 's-dir-long-title',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'x'.repeat(201),
            workspacePath: 'reports-long',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });
  });

  it('expands an in-workspace directory symlink and rejects an escaping one', async () => {
    await fs.mkdir(path.join(workspace, 'real-reports'));
    await fs.writeFile(path.join(workspace, 'real-reports', 'a.xlsx'), 'xlsx');
    await fs.symlink(
      path.join(workspace, 'real-reports'),
      path.join(workspace, 'reports-link'),
    );
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-out-dir-'));
    try {
      await fs.mkdir(path.join(outside, 'secret'));
      await fs.writeFile(path.join(outside, 'secret', 'x.xlsx'), 'x');
      await fs.symlink(
        path.join(outside, 'secret'),
        path.join(workspace, 'escape-dir'),
      );
      const store = new SessionArtifactStore({
        sessionId: 's-dir-symlink',
        workspaceCwd: workspace,
      });
      const expanded = await store.upsertMany(
        [{ title: 'Linked', workspacePath: 'reports-link' }],
        { strict: true },
      );
      expect(
        expanded.changes.map((change) => change.artifact?.workspacePath),
      ).toEqual(['reports-link/a.xlsx']);

      await expect(
        store.upsertMany([{ title: 'Escape', workspacePath: 'escape-dir' }], {
          strict: true,
        }),
      ).rejects.toMatchObject({ field: 'workspacePath' });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects expanding a path nested under a junk directory', async () => {
    await fs.mkdir(path.join(workspace, 'node_modules', 'react'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(workspace, 'node_modules', 'react', 'index.js'),
      'js',
    );
    const store = new SessionArtifactStore({
      sessionId: 's-dir-nested-junk',
      workspaceCwd: workspace,
    });
    await expect(
      store.upsertMany(
        [{ title: 'React', workspacePath: 'node_modules/react' }],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'workspacePath' });
  });

  it('rejects a symlink that aliases a skipped directory', async () => {
    await fs.mkdir(path.join(workspace, 'node_modules', 'react'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(workspace, 'node_modules', 'react', 'index.js'),
      'js',
    );
    await fs.symlink(
      path.join(workspace, 'node_modules', 'react'),
      path.join(workspace, 'deps'),
    );
    const store = new SessionArtifactStore({
      sessionId: 's-dir-symlink-junk',
      workspaceCwd: workspace,
    });
    await expect(
      store.upsertMany([{ title: 'Deps', workspacePath: 'deps' }], {
        strict: true,
      }),
    ).rejects.toMatchObject({ field: 'workspacePath' });
  });

  it('rejects a path whose intermediate symlink aliases a skipped directory', async () => {
    await fs.mkdir(path.join(workspace, '.qwen', 'sub'), { recursive: true });
    await fs.writeFile(
      path.join(workspace, '.qwen', 'sub', 'secret.xlsx'),
      'xlsx',
    );
    await fs.symlink(
      path.join(workspace, '.qwen'),
      path.join(workspace, 'link'),
    );
    const store = new SessionArtifactStore({
      sessionId: 's-dir-intermediate-symlink-junk',
      workspaceCwd: workspace,
    });
    await expect(
      store.upsertMany([{ title: 'Secret', workspacePath: 'link/sub' }], {
        strict: true,
      }),
    ).rejects.toMatchObject({ field: 'workspacePath' });
  });

  it('expands a directory under a dot-prefixed custom worktree.root while still rejecting skipped dirs inside it (R2-19)', async () => {
    await fs.mkdir(path.join(workspace, '.worktrees', 'feat', 'reports'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(workspace, '.worktrees', 'feat', 'reports', 'q4.xlsx'),
      'xlsx',
    );
    await fs.mkdir(path.join(workspace, '.worktrees', 'feat', '.hidden'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(workspace, '.worktrees', 'feat', '.hidden', 'secret.xlsx'),
      'xlsx',
    );

    // Without worktreeRoot, `.worktrees/feat/reports` is rejected by the dot-dir gate.
    const defaultStore = new SessionArtifactStore({
      sessionId: 's-dir-custom-wt-default',
      workspaceCwd: workspace,
    });
    await expect(
      defaultStore.upsertMany(
        [{ title: 'Reports', workspacePath: '.worktrees/feat/reports' }],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'workspacePath' });

    // With worktreeRoot configured, `.worktrees/feat/reports` expands cleanly
    // while `.hidden` inside the custom worktree stays rejected.
    const customStore = new SessionArtifactStore({
      sessionId: 's-dir-custom-wt',
      workspaceCwd: workspace,
      worktreeRoot: () => '.worktrees',
    });
    const expanded = await customStore.upsertMany(
      [{ title: 'Reports', workspacePath: '.worktrees/feat/reports' }],
      { strict: true },
    );
    expect(expanded.changes.length).toBeGreaterThan(0);
    const listed = await customStore.list();
    expect(listed.artifacts.map((a) => a.workspacePath)).toEqual([
      '.worktrees/feat/reports/q4.xlsx',
    ]);

    await expect(
      customStore.upsertMany(
        [{ title: 'Hidden', workspacePath: '.worktrees/feat/.hidden' }],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'workspacePath' });
  });

  it('rejects directory expansion when the parent description is invalid', async () => {
    await fs.mkdir(path.join(workspace, 'reports-desc'));
    await fs.writeFile(path.join(workspace, 'reports-desc', 'a.xlsx'), 'xlsx');
    const store = new SessionArtifactStore({
      sessionId: 's-dir-bad-desc',
      workspaceCwd: workspace,
    });
    await expect(
      store.upsertMany(
        [
          {
            title: 'Reports',
            workspacePath: 'reports-desc',
            description: 'x'.repeat(1001),
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'description' });
  });

  it('keeps a curated title when a same-batch expansion precedes the explicit record', async () => {
    await fs.mkdir(path.join(workspace, 'reports-batch'));
    await fs.writeFile(
      path.join(workspace, 'reports-batch', 'q3.xlsx'),
      'xlsx',
    );
    const store = new SessionArtifactStore({
      sessionId: 's-dir-same-batch-order',
      workspaceCwd: workspace,
    });
    await store.upsertMany(
      [
        {
          title: 'Reports',
          workspacePath: 'reports-batch',
          toolName: 'record_artifact',
          toolCallId: 'call-dir',
        },
        {
          title: 'Q3 Final',
          workspacePath: 'reports-batch/q3.xlsx',
          toolName: 'record_artifact',
          toolCallId: 'call-file',
        },
      ],
      { strict: true },
    );
    const listed = await store.list();
    expect(listed.artifacts).toEqual([
      expect.objectContaining({
        title: 'Q3 Final',
        toolCallId: 'call-file',
        workspacePath: 'reports-batch/q3.xlsx',
      }),
    ]);
    expect(
      listed.artifacts[0]?.metadata?.['expandedFromDirectory'],
    ).toBeUndefined();
  });

  it('keeps a curated title when a same-batch explicit record precedes expansion', async () => {
    await fs.mkdir(path.join(workspace, 'reports-batch-b'));
    await fs.writeFile(
      path.join(workspace, 'reports-batch-b', 'q3.xlsx'),
      'xlsx',
    );
    const store = new SessionArtifactStore({
      sessionId: 's-dir-same-batch-order-b',
      workspaceCwd: workspace,
    });
    await store.upsertMany(
      [
        {
          title: 'Q3 Final',
          workspacePath: 'reports-batch-b/q3.xlsx',
          toolName: 'record_artifact',
          toolCallId: 'call-file',
        },
        {
          title: 'Reports',
          workspacePath: 'reports-batch-b',
          toolName: 'record_artifact',
          toolCallId: 'call-dir',
        },
      ],
      { strict: true },
    );
    const listed = await store.list();
    expect(listed.artifacts).toEqual([
      expect.objectContaining({
        title: 'Q3 Final',
        toolCallId: 'call-file',
        workspacePath: 'reports-batch-b/q3.xlsx',
      }),
    ]);
  });

  it('keeps a curated title when a later directory expansion covers the same file', async () => {
    await fs.mkdir(path.join(workspace, 'reports'));
    await fs.writeFile(path.join(workspace, 'reports', 'q3.xlsx'), 'xlsx');
    const store = new SessionArtifactStore({
      sessionId: 's-dir-keep-title',
      workspaceCwd: workspace,
    });
    await store.upsertMany(
      [
        {
          title: 'Q3 Financial Report',
          workspacePath: 'reports/q3.xlsx',
          toolName: 'record_artifact',
          toolCallId: 'call-1',
        },
      ],
      { strict: true },
    );
    await store.upsertMany(
      [
        {
          title: 'Reports',
          workspacePath: 'reports',
          toolName: 'record_artifact',
          toolCallId: 'call-2',
        },
      ],
      { strict: true },
    );

    const listed = await store.list();
    expect(listed.artifacts).toEqual([
      expect.objectContaining({
        title: 'Q3 Financial Report',
        toolCallId: 'call-1',
      }),
    ]);
  });

  it('rejects an empty directory workspacePath', async () => {
    await fs.mkdir(path.join(workspace, 'empty-dir'));
    const store = new SessionArtifactStore({
      sessionId: 's-dir-empty',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany([{ title: 'Empty', workspacePath: 'empty-dir' }], {
        strict: true,
      }),
    ).rejects.toMatchObject({ field: 'workspacePath' });
  });

  it('caps expanded directory files and warns', async () => {
    const dir = path.join(workspace, 'many-files');
    await fs.mkdir(dir);
    await Promise.all(
      Array.from({ length: 105 }, (_, index) =>
        fs.writeFile(
          path.join(dir, `f${String(index).padStart(3, '0')}.txt`),
          'x',
        ),
      ),
    );

    const store = new SessionArtifactStore({
      sessionId: 's-dir-cap',
      workspaceCwd: workspace,
    });
    const result = await store.upsertMany([
      { title: 'Many', workspacePath: 'many-files' },
    ]);

    expect(result.changes).toHaveLength(100);
    expect(result.warnings?.[0]).toMatch(/more than 100/);
  });

  it('rejects unsafe display markup in title and description', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-markup',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [{ title: '<img src=x onerror=alert(1)>', url: 'https://example.com' }],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });

    await expect(
      store.upsertMany(
        [{ title: 'onload=alert(1)', url: 'https://example.com/onload' }],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'conversation=value',
            description: 'configuration=value',
            url: 'https://example.com/benign',
          },
        ],
        { strict: true },
      ),
    ).resolves.toMatchObject({
      changes: [{ action: 'created' }],
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            description: 'javascript:alert(1)',
            url: 'https://example.com',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'description' });

    await expect(
      store.upsertMany(
        [
          {
            title: '<style>body{background:url(https://example.com/x)}</style>',
            url: 'https://example.com/style',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Workspace payload',
            workspacePath: '<img src=x onerror=alert(1)>.html',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'workspacePath' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Managed payload',
            managedId: '<script>alert(1)</script>',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'managedId' });

    for (const managedId of ['../secret', 'folder/item', 'folder\\item']) {
      await expect(
        store.upsertMany([{ title: 'Managed path', managedId }], {
          strict: true,
        }),
      ).rejects.toMatchObject({ field: 'managedId' });
    }

    await expect(
      store.upsertMany(
        [
          {
            title: 'Metadata key',
            url: 'https://example.com/metadata-key',
            metadata: { apiKey: 'not-persisted' },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Metadata value',
            url: 'https://example.com/metadata-value',
            metadata: {
              preview: 'sk-test-token-1234567890',
            },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'safe\u2028evil',
            url: 'https://example.com/line-separator',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'safe\u2066evil',
            url: 'https://example.com/bidi-isolate',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            description: '<a href="data:text/html,<script>alert(1)</script>">',
            url: 'https://example.com/data',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'description' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            description: 'data:text/javascript,alert(1)',
            url: 'https://example.com/data-js',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'description' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            description:
              'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+',
            url: 'https://example.com/data-svg',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'description' });

    await expect(
      store.upsertMany(
        [
          {
            title: '&lt;script&gt;alert(1)&lt;/script&gt;',
            url: 'https://example.com/entity',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'safe\u202eevil',
            url: 'https://example.com/bidi',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            url: 'https://example.com/metadata',
            metadata: { preview: '<iframe src="https://example.com">' },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            url: 'https://example.com/metadata-key',
            metadata: { '<script>': 'unsafe key' },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            url: 'https://example.com/metadata-secret-key',
            metadata: { apiKey: 'not-persisted' },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            url: 'https://example.com/metadata-secret-value',
            metadata: { preview: 'sk-test-token-1234567890' },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Report',
            url: 'https://example.com/mime',
            mimeType: 'text/html<script>',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'mimeType' });
  });

  it('rejects external urls with credentials', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-url-credentials',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Credentialed link',
            url: 'https://user:pass@example.com/report',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'url' });
  });

  it('rejects external urls with secret-like query or fragment', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-url-secrets',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Signed link',
            url: 'https://example.com/report?access_token=abc',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'url' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Encoded fragment token',
            url: 'https://example.com/report#access%5Ftoken=abc',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'url' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Fragment token',
            url: 'https://example.com/report#access_token=abc',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'url' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Camel token',
            url: 'https://example.com/report?accessToken=abc',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'url' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Token value',
            url: 'https://example.com/report?data=sk-test-token-1234567890',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'url' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Path token',
            url: 'https://example.com/files/sk-test-token-1234567890/report',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'url' });
  });

  it('accepts line whitespace in descriptions but not titles', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-line-whitespace',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Multiline report',
            description: 'Line one\nLine two\tindented\r\nLine three',
            url: 'https://example.com/multiline',
          },
        ],
        { strict: true },
      ),
    ).resolves.toMatchObject({
      changes: [
        {
          artifact: {
            description: 'Line one\nLine two\tindented\r\nLine three',
          },
        },
      ],
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Bad\nTitle',
            url: 'https://example.com/bad-title',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'title' });
  });

  it('does not create empty metadata or emit ghost updates', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-empty-metadata',
      workspaceCwd: workspace,
    });

    const created = await store.upsertMany([
      {
        title: 'Link',
        url: 'https://example.com/resource',
        metadata: {},
      },
    ]);
    expect(created.changes[0]?.artifact).not.toHaveProperty('metadata');

    const repeated = await store.upsertMany([
      {
        title: 'Ignored later title',
        url: 'https://example.com/resource',
      },
    ]);

    expect(repeated.changes).toEqual([]);
  });

  it('filters prototype metadata keys without changing object prototype', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-prototype-metadata',
      workspaceCwd: workspace,
    });
    const metadata = JSON.parse(
      '{"__proto__":null,"constructor":"blocked","prototype":"blocked","safe":"ok"}',
    ) as Record<string, string | number | boolean | null>;

    const created = await store.upsertMany([
      {
        title: 'Link',
        url: 'https://example.com/prototype-metadata',
        metadata,
      },
    ]);
    const normalized = created.changes[0]?.artifact?.metadata;

    expect(normalized).toEqual({ safe: 'ok' });
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(normalized, '__proto__')).toBe(
      false,
    );
    expect(
      Object.prototype.hasOwnProperty.call(normalized, 'constructor'),
    ).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(normalized, 'prototype')).toBe(
      false,
    );
  });

  it('rejects non-finite metadata numbers', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-finite-metadata',
      workspaceCwd: workspace,
    });

    await expect(
      store.upsertMany(
        [
          {
            title: 'NaN metadata',
            url: 'https://example.com/nan',
            metadata: { score: Number.NaN },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });

    await expect(
      store.upsertMany(
        [
          {
            title: 'Infinite metadata',
            url: 'https://example.com/infinity',
            metadata: { score: Number.POSITIVE_INFINITY },
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'metadata' });
  });

  it('ignores metadata key order when detecting updates', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's5-metadata-order',
      workspaceCwd: workspace,
    });

    const created = await store.upsertMany([
      {
        title: 'Link',
        url: 'https://example.com/resource',
        metadata: { a: 1, b: 2 },
      },
    ]);
    const firstUpdatedAt = created.changes[0]?.artifact?.updatedAt;

    const repeated = await store.upsertMany([
      {
        title: 'Ignored later title',
        url: 'https://example.com/resource',
        metadata: { b: 2, a: 1 },
      },
    ]);

    expect(repeated.changes).toEqual([]);
    expect((await store.list()).artifacts[0]?.updatedAt).toBe(firstUpdatedAt);
  });

  it('rejects existing workspace symlinks that escape the workspace', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's6',
      workspaceCwd: workspace,
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
      await fs.symlink(
        path.join(outside, 'secret.txt'),
        path.join(workspace, 'escape.txt'),
      );

      await expect(
        store.upsertMany([{ title: 'Escape', workspacePath: 'escape.txt' }], {
          strict: true,
        }),
      ).rejects.toMatchObject({ field: 'workspacePath' });
    } finally {
      vi.useRealTimers();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects workspace symlinks that resolve to the workspace root', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's6-root-symlink',
      workspaceCwd: workspace,
    });
    await fs.symlink(workspace, path.join(workspace, 'root-link'));

    await expect(
      store.upsertMany([{ title: 'Root', workspacePath: 'root-link' }], {
        strict: true,
      }),
    ).rejects.toMatchObject({ field: 'workspacePath' });
  });

  it('rejects absolute dangling symlinks that point outside the workspace', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's6-dangling-symlink',
      workspaceCwd: workspace,
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      await fs.symlink(
        path.join(outside, 'missing.txt'),
        path.join(workspace, 'escape.txt'),
      );

      await expect(
        store.upsertMany([{ title: 'Escape', workspacePath: 'escape.txt' }], {
          strict: true,
        }),
      ).rejects.toMatchObject({ field: 'workspacePath' });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('marks dangling symlinks that point inside the workspace as missing', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's6-dangling-internal-symlink',
      workspaceCwd: workspace,
    });
    await fs.symlink(
      'missing.txt',
      path.join(workspace, 'internal-missing.txt'),
    );

    await expect(
      store.upsertMany(
        [
          {
            title: 'Missing internal link',
            workspacePath: 'internal-missing.txt',
          },
        ],
        { strict: true },
      ),
    ).resolves.toMatchObject({
      changes: [
        {
          artifact: {
            status: 'missing',
            workspacePath: 'internal-missing.txt',
          },
        },
      ],
    });
  });

  it('clears size when a workspace artifact becomes missing', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
    await store.upsertMany([{ title: 'Report', workspacePath: 'report.txt' }]);

    expect((await store.list()).artifacts[0]).toMatchObject({
      status: 'available',
      sizeBytes: 5,
    });

    await fs.rm(path.join(workspace, 'report.txt'));
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const missing = (await store.list()).artifacts[0];
    expect(missing).toMatchObject({ status: 'missing' });
    expect(missing).not.toHaveProperty('sizeBytes');
  });

  it('marks a stored workspace artifact missing if it later escapes by symlink', async () => {
    const persistence = {
      recordEvent: vi.fn(),
      recordSnapshot: vi.fn(),
    };
    const store = new SessionArtifactStore({
      sessionId: 's7-symlink-refresh',
      workspaceCwd: workspace,
      persistence,
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
      await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
      await store.upsertMany(
        [
          {
            title: 'Report',
            workspacePath: 'report.txt',
            retention: 'restorable',
          },
        ],
        { strict: true },
      );

      await fs.rm(path.join(workspace, 'report.txt'));
      await fs.symlink(
        path.join(outside, 'secret.txt'),
        path.join(workspace, 'report.txt'),
      );

      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.now() + 6_000));
      const artifact = (await store.list()).artifacts[0];
      expect(artifact).toMatchObject({
        status: 'missing',
        storage: 'workspace',
      });
      expect(artifact).not.toHaveProperty('workspacePath');
      expect(artifact).not.toHaveProperty('sizeBytes');

      const snapshot = (
        store as unknown as {
          buildSnapshotPayload(
            recordedAt: string,
            sequence: number,
          ): SessionArtifactSnapshotRecordPayload;
        }
      ).buildSnapshotPayload('2026-07-06T00:00:00.000Z', 1);
      expect(snapshot.artifacts[0]).toMatchObject({
        storage: 'workspace',
        status: 'missing',
        workspacePath: 'report.txt',
      });

      await fs.rm(path.join(workspace, 'report.txt'));
      const restored = new SessionArtifactStore({
        sessionId: 's7-symlink-refresh',
        workspaceCwd: workspace,
        persistence,
      });
      await restored.restore({
        ...snapshot,
        tombstonedIds: snapshot.tombstonedIds ?? [],
        stickyEphemeralIds: snapshot.stickyEphemeralIds ?? [],
        warnings: [],
      });
      expect((await restored.list()).artifacts[0]).toMatchObject({
        storage: 'workspace',
        status: 'missing',
        workspacePath: 'report.txt',
      });
    } finally {
      vi.useRealTimers();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('keeps a write_file artifact missing after it escapes by symlink', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-write-file-symlink-escape',
      workspaceCwd: workspace,
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      await fs.writeFile(
        path.join(workspace, 'alibaba.html'),
        '<html>ok</html>',
      );
      const created = await store.upsertMany([
        {
          title: 'alibaba.html',
          workspacePath: 'alibaba.html',
          toolName: 'write_file',
        },
      ]);
      const artifactId = created.changes[0]!.artifactId;

      await fs.writeFile(path.join(outside, 'secret.html'), '<html>no</html>');
      await fs.rm(path.join(workspace, 'alibaba.html'));
      await fs.symlink(
        path.join(outside, 'secret.html'),
        path.join(workspace, 'alibaba.html'),
      );

      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.now() + 6_000));
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [{ id: artifactId, status: 'missing' }],
      });
      expect((await store.list()).artifacts[0]).not.toHaveProperty(
        'workspacePath',
      );
    } finally {
      vi.useRealTimers();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('restores workspacePath when a healed artifact is recorded again', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-symlink-healed',
      workspaceCwd: workspace,
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
      await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
      const created = await store.upsertMany(
        [{ title: 'Report', workspacePath: 'report.txt' }],
        { strict: true },
      );

      await fs.rm(path.join(workspace, 'report.txt'));
      await fs.symlink(
        path.join(outside, 'secret.txt'),
        path.join(workspace, 'report.txt'),
      );

      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.now() + 6_000));
      expect((await store.list()).artifacts[0]).not.toHaveProperty(
        'workspacePath',
      );

      await fs.rm(path.join(workspace, 'report.txt'));
      await fs.writeFile(path.join(workspace, 'report.txt'), 'healed');
      const healed = await store.upsertMany([
        { title: 'Report', workspacePath: 'report.txt' },
      ]);

      expect(healed.changes).toContainEqual(
        expect.objectContaining({
          action: 'updated',
          artifactId: created.changes[0]?.artifactId,
          artifact: expect.objectContaining({
            status: 'available',
            workspacePath: 'report.txt',
            sizeBytes: 6,
          }),
        }),
      );
      expect((await store.list()).artifacts[0]).toMatchObject({
        status: 'available',
        workspacePath: 'report.txt',
      });
    } finally {
      vi.useRealTimers();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('resets cached workspace realpath after a refresh failure', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-realpath-error',
      workspaceCwd: workspace,
    });
    const realpathSpy = vi
      .spyOn(fs, 'realpath')
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );

    try {
      await expect(
        store.upsertMany([{ title: 'Denied', workspacePath: 'denied.txt' }], {
          strict: true,
        }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        field: 'workspacePath',
        message: 'workspacePath could not be inspected: permission denied',
      });

      await expect(
        store.upsertMany([{ title: 'Denied', workspacePath: 'denied.txt' }], {
          strict: true,
        }),
      ).resolves.toMatchObject({
        changes: [expect.objectContaining({ action: 'created' })],
      });
    } finally {
      realpathSpy.mockRestore();
    }
  });

  it('marks workspace artifact missing when list refresh hits a transient fs error', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-list-refresh-error',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
    await store.upsertMany([{ title: 'Report', workspacePath: 'report.txt' }], {
      strict: true,
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const realpathSpy = vi
      .spyOn(fs, 'realpath')
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      const artifact = (await store.list()).artifacts[0];
      expect(artifact).toMatchObject({ status: 'missing' });
      expect(artifact).not.toHaveProperty('sizeBytes');
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('status_refresh_failed');
      expect(logged).toContain('permission denied');
    } finally {
      vi.useRealTimers();
      realpathSpy.mockRestore();
      stderr.mockRestore();
    }
  });

  it('caches the workspace root realpath across artifact refreshes', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-realpath-cache',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'one.txt'), 'one');
    await fs.writeFile(path.join(workspace, 'two.txt'), 'two');
    const realpathSpy = vi.spyOn(fs, 'realpath');

    try {
      await store.upsertMany([
        { title: 'One', workspacePath: 'one.txt' },
        { title: 'Two', workspacePath: 'two.txt' },
      ]);
      await store.list();

      expect(
        realpathSpy.mock.calls.filter(([target]) => target === workspace),
      ).toHaveLength(1);
    } finally {
      realpathSpy.mockRestore();
    }
  });

  it('marks workspace artifacts missing when the file is swapped before open', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-open-swap',
      workspaceCwd: workspace,
    });
    const target = path.join(workspace, 'swap.txt');
    const replacement = path.join(workspace, 'swap-replacement.txt');
    await fs.writeFile(target, 'before');
    const created = await store.upsertMany([
      { title: 'Swap', workspacePath: 'swap.txt' },
    ]);
    const artifactId = created.changes[0]!.artifactId;
    const realTarget = await fs.realpath(target);

    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    let swapped = false;
    const lstatSpy = spyOnLstatForwarding(async (entry) => {
      if (!swapped && String(entry) === realTarget) {
        swapped = true;
        await fs.writeFile(replacement, 'after');
        await fs.rename(replacement, target);
      }
    });

    try {
      const artifact = await store.get(artifactId);
      expect(artifact).toMatchObject({ id: artifactId, status: 'missing' });
      expect(artifact).not.toHaveProperty('workspacePath');
    } finally {
      lstatSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('detects a swap whose file ids differ only above 2^53', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-bigint-identity',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'big.txt'), 'content');
    const created = await store.upsertMany([
      { title: 'Big', workspacePath: 'big.txt' },
    ]);
    const artifactId = created.changes[0]!.artifactId;
    const realTarget = await fs.realpath(path.join(workspace, 'big.txt'));

    // Injected ids on both sides of 2^53: the replacement rounds to the SAME
    // Number as the original, so only the bigint comparison can see the swap.
    const preOpenIno = 2n ** 53n;
    const injectIno = (stat: Stats | BigIntStats, ino: bigint): void => {
      stat.ino = typeof stat.ino === 'bigint' ? ino : Number(ino);
    };
    const lstatSpy = spyOnLstatForwarding((entry, stat) => {
      if (String(entry) === realTarget) {
        injectIno(stat, preOpenIno);
      }
    });
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
      entry: Parameters<typeof fs.open>[0],
      flags?: Parameters<typeof fs.open>[1],
      mode?: Parameters<typeof fs.open>[2],
    ) => {
      const handle = await originalOpen(
        entry,
        flags as Parameters<typeof originalOpen>[1],
        mode,
      );
      if (String(entry) !== realTarget) {
        return handle;
      }
      const originalStat = handle.stat.bind(handle);
      handle.stat = (async (options?: Parameters<typeof handle.stat>[0]) => {
        const stat = await originalStat(options);
        injectIno(stat, preOpenIno + 1n);
        return stat;
      }) as typeof handle.stat;
      return handle;
    }) as typeof fs.open);

    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));

    try {
      const artifact = await store.get(artifactId);
      expect(artifact).toMatchObject({ id: artifactId, status: 'missing' });
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps an unswapped file available through an options-forwarding lstat spy', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-bigint-forwarding',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'keep.txt'), 'content');
    const created = await store.upsertMany([
      { title: 'Keep', workspacePath: 'keep.txt' },
    ]);
    const artifactId = created.changes[0]!.artifactId;

    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const lstatSpy = spyOnLstatForwarding(() => {});

    try {
      const artifact = await store.get(artifactId);
      expect(artifact).toMatchObject({ id: artifactId, status: 'available' });
    } finally {
      lstatSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('rejects workspace paths that become symlinks before open', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-open-nofollow',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'loop.txt'), 'content');
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (entry) => {
      if (String(entry).endsWith('loop.txt')) {
        throw Object.assign(new Error('too many symbolic links'), {
          code: 'ELOOP',
        });
      }
      throw new Error('unexpected open');
    });

    try {
      await expect(
        store.upsertMany([{ title: 'Loop', workspacePath: 'loop.txt' }], {
          strict: true,
        }),
      ).rejects.toMatchObject({ field: 'workspacePath' });
    } finally {
      openSpy.mockRestore();
    }
  });

  it('treats an unverifiable inode identity as missing, not an escape, on upsert', async () => {
    // On volumes that never report inode numbers (ino 0: FAT/exFAT, some
    // SMB shares) openNoFollow cannot prove the opened file matches the
    // pre-open check and refuses with UNVERIFIABLE_IDENTITY_CODE. The
    // upsert must then degrade to a plain missing artifact — it must not
    // reject outright, and it must not raise the symlink-escape flag for a
    // path the containment check already accepted (#8227 follow-up).
    const store = new SessionArtifactStore({
      sessionId: 's7-unverifiable-upsert',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi
      .spyOn(fs, 'open')
      .mockImplementation(async (entry, flags, mode) => {
        if (String(entry).endsWith('report.txt')) {
          throw Object.assign(new Error('inode 0 cannot be verified'), {
            code: UNVERIFIABLE_IDENTITY_CODE,
          });
        }
        return originalOpen(entry, flags, mode);
      });

    try {
      const created = await store.upsertMany(
        [{ title: 'Report', workspacePath: 'report.txt' }],
        { strict: true },
      );
      expect(created.changes).toHaveLength(1);
      expect(created.changes[0]).toMatchObject({
        action: 'created',
        artifact: expect.objectContaining({
          status: 'missing',
          workspacePath: 'report.txt',
        }),
      });
    } finally {
      openSpy.mockRestore();
    }
  });

  it('keeps reporting unverifiable artifacts missing on refresh without an escape flag', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-unverifiable-refresh',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
    await store.upsertMany([{ title: 'Report', workspacePath: 'report.txt' }], {
      strict: true,
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi
      .spyOn(fs, 'open')
      .mockImplementation(async (entry, flags, mode) => {
        if (String(entry).endsWith('report.txt')) {
          throw Object.assign(new Error('inode 0 cannot be verified'), {
            code: UNVERIFIABLE_IDENTITY_CODE,
          });
        }
        return originalOpen(entry, flags, mode);
      });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      const artifact = (await store.list()).artifacts[0];
      expect(artifact).toMatchObject({
        status: 'missing',
        workspacePath: 'report.txt',
      });
      expect(artifact).not.toHaveProperty('sizeBytes');
      // The degradation is a graceful missing status, not a refresh error:
      // deleting the branch would re-throw the refusal and log this marker.
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).not.toContain('status_refresh_failed');
    } finally {
      vi.useRealTimers();
      openSpy.mockRestore();
      stderr.mockRestore();
    }
  });

  it('rejects relative dangling symlinks that point outside the workspace', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-dangling-symlink',
      workspaceCwd: workspace,
    });
    await fs.symlink(
      '../outside-missing.txt',
      path.join(workspace, 'dangling'),
    );

    await expect(
      store.upsertMany([{ title: 'Dangling', workspacePath: 'dangling' }], {
        strict: true,
      }),
    ).rejects.toMatchObject({ field: 'workspacePath' });
  });

  it('uses cached workspace status while the refresh ttl is fresh', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's7-status-cache',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.txt'), 'hello');
    await store.upsertMany([{ title: 'Report', workspacePath: 'report.txt' }], {
      strict: true,
    });

    const realpathSpy = vi.spyOn(fs, 'realpath');
    try {
      await store.list();
      expect(realpathSpy).not.toHaveBeenCalled();
    } finally {
      realpathSpy.mockRestore();
    }
  });

  it('refreshes stale missing candidates before eviction', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's8',
      workspaceCwd: workspace,
      maxArtifacts: 2,
    });
    const restored = await store.upsertMany([
      { title: 'Restored later', workspacePath: 'restored.txt' },
    ]);
    const stillMissing = await store.upsertMany([
      { title: 'Still missing', workspacePath: 'still-missing.txt' },
    ]);
    await fs.writeFile(path.join(workspace, 'restored.txt'), 'ok');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6_000));

    const overflow = await store.upsertMany([
      { title: 'New link', url: 'https://example.com/new' },
    ]);

    expect(overflow.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: stillMissing.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
    expect(
      (await store.list()).artifacts.map((artifact) => artifact.id),
    ).toContain(restored.changes[0]?.artifactId);
  });

  it('evicts a vanished write_file artifact before a healthy one during overflow', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-24T00:00:00.000Z'));
    const store = new SessionArtifactStore({
      sessionId: 's8-write-file-overflow',
      workspaceCwd: workspace,
      maxArtifacts: 2,
    });
    await fs.writeFile(path.join(workspace, 'keep.html'), '<html>a</html>');
    await fs.writeFile(path.join(workspace, 'gone.html'), '<html>b</html>');
    const keep = await store.upsertMany([
      {
        title: 'keep.html',
        workspacePath: 'keep.html',
        toolName: 'write_file',
      },
    ]);
    const gone = await store.upsertMany([
      {
        title: 'gone.html',
        workspacePath: 'gone.html',
        toolName: 'write_file',
      },
    ]);

    await fs.rm(path.join(workspace, 'gone.html'));
    vi.setSystemTime(new Date('2026-08-24T00:00:02.000Z'));
    const overflow = await store.upsertMany([
      { title: 'New link', url: 'https://example.com/new' },
    ]);
    const createdId = overflow.changes.find(
      (change) => change.action === 'created',
    )?.artifactId;

    expect(overflow.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: gone.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({ id: keep.changes[0]?.artifactId }),
        expect.objectContaining({ id: createdId }),
      ],
    });
  });

  it('does not evict a write_file artifact whose missing status is a transient stat error', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-24T00:00:00.000Z'));
    const store = new SessionArtifactStore({
      sessionId: 's8-write-file-overflow-stat-error',
      workspaceCwd: workspace,
      maxArtifacts: 2,
    });
    await fs.writeFile(path.join(workspace, 'keep.html'), '<html>a</html>');
    await fs.writeFile(path.join(workspace, 'error.html'), '<html>b</html>');
    const keep = await store.upsertMany([
      {
        title: 'keep.html',
        workspacePath: 'keep.html',
        toolName: 'write_file',
      },
    ]);
    const errored = await store.upsertMany([
      {
        title: 'error.html',
        workspacePath: 'error.html',
        toolName: 'write_file',
      },
    ]);

    const originalRealpath = fs.realpath.bind(fs);
    const realpathSpy = vi
      .spyOn(fs, 'realpath')
      .mockImplementation(async (entry) => {
        if (String(entry).endsWith('error.html')) {
          throw Object.assign(new Error('too many open files'), {
            code: 'EMFILE',
          });
        }
        return originalRealpath(entry);
      });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(store.list()).resolves.toMatchObject({
        artifacts: expect.arrayContaining([
          expect.objectContaining({
            id: errored.changes[0]?.artifactId,
            status: 'missing',
          }),
        ]),
      });
    } finally {
      realpathSpy.mockRestore();
      stderr.mockRestore();
    }

    vi.setSystemTime(new Date('2026-08-24T00:00:02.000Z'));
    const overflow = await store.upsertMany([
      { title: 'New link', url: 'https://example.com/new' },
    ]);
    expect(overflow.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: keep.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
    expect(overflow.changes).not.toContainEqual(
      expect.objectContaining({
        artifactId: errored.changes[0]?.artifactId,
      }),
    );
    await expect(store.list()).resolves.toMatchObject({
      artifacts: expect.arrayContaining([
        expect.objectContaining({ id: errored.changes[0]?.artifactId }),
      ]),
    });
  });

  it('keeps fresh cached workspace status during overflow eviction', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's8-fresh-overflow-cache',
      workspaceCwd: workspace,
      maxArtifacts: 2,
    });
    const restored = await store.upsertMany([
      { title: 'Restored later', workspacePath: 'restored.txt' },
    ]);
    await store.upsertMany([
      { title: 'Still missing', workspacePath: 'still-missing.txt' },
    ]);
    await fs.writeFile(path.join(workspace, 'restored.txt'), 'ok');

    const overflow = await store.upsertMany([
      { title: 'New link', url: 'https://example.com/new' },
    ]);

    expect(overflow.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: restored.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
  });

  it('evicts from over-reserved sources before older artifacts from other sources', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's9',
      workspaceCwd: workspace,
    });
    await store.upsertMany([
      ...Array.from({ length: 50 }, (_, index) => ({
        title: `Hook ${index}`,
        source: 'hook' as const,
        url: `https://example.com/hook/${index}`,
      })),
      ...Array.from({ length: 50 }, (_, index) => ({
        title: `Client ${index}`,
        source: 'client' as const,
        url: `https://example.com/client/${index}`,
      })),
      ...Array.from({ length: 100 }, (_, index) => ({
        title: `Tool ${index}`,
        source: 'tool' as const,
        url: `https://example.com/tool/${index}`,
      })),
    ]);

    const overflow = await store.upsertMany([
      {
        title: 'Tool overflow',
        source: 'tool',
        url: 'https://example.com/tool/overflow',
      },
    ]);

    expect(overflow.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifact: expect.objectContaining({
          source: 'tool',
          title: 'Tool 0',
        }),
        reason: 'eviction',
      }),
    );
    expect((await store.list()).artifacts).toHaveLength(200);
  });

  it('emits one net removed change when an updated artifact is evicted', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's10',
      workspaceCwd: workspace,
      maxArtifacts: 2,
    });

    const first = await store.upsertMany([
      { title: 'First', url: 'https://example.com/first' },
    ]);
    await store.upsertMany([
      { title: 'Second', url: 'https://example.com/second' },
    ]);

    const overflow = await store.upsertMany([
      {
        title: 'First renamed',
        url: 'https://example.com/first',
        metadata: { refreshed: true },
      },
      { title: 'Third', url: 'https://example.com/third' },
    ]);
    const firstId = first.changes[0]?.artifactId;

    expect(
      overflow.changes.filter((change) => change.artifactId === firstId),
    ).toEqual([
      expect.objectContaining({
        action: 'removed',
        artifactId: firstId,
        reason: 'eviction',
      }),
    ]);
    expect(overflow.changes).toContainEqual(
      expect.objectContaining({
        action: 'created',
        artifact: expect.objectContaining({ title: 'Third' }),
      }),
    );
  });

  it('records durable artifact events through the persistence hook', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-persist',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });

    const created = await store.upsertMany(
      [{ title: 'Durable', url: 'https://example.com/durable' }],
      { strict: true },
    );

    expect(created.changes[0]?.artifact).toMatchObject({
      retention: 'restorable',
      restoreState: 'live',
    });
    expect(created.changes[0]?.artifact?.persistedAt).toBeDefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      sessionId: 's11-persist',
      sequence: 1,
      changes: [
        {
          action: 'created',
          artifact: expect.objectContaining({
            title: 'Durable',
            retention: 'restorable',
          }),
        },
      ],
    });

    const artifactId = created.changes[0]!.artifactId;
    await store.remove(artifactId);

    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      sequence: 2,
      changes: [
        {
          action: 'removed',
          artifactId,
          reason: 'explicit',
        },
      ],
    });
  });

  it('records periodic snapshots after durable artifact events', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-snapshot',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });

    for (let index = 0; index < 50; index++) {
      await store.upsertMany(
        [
          {
            title: `Durable ${index}`,
            url: `https://example.com/durable-${index}`,
          },
        ],
        { strict: true },
      );
    }

    expect(events).toHaveLength(50);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      sessionId: 's11-snapshot',
      sequence: 51,
      artifacts: expect.arrayContaining([
        expect.objectContaining({
          title: 'Durable 0',
          retention: 'restorable',
        }),
        expect.objectContaining({
          title: 'Durable 49',
          retention: 'restorable',
        }),
      ]),
    });
    expect(snapshots[0]?.artifacts).toHaveLength(50);

    await store.upsertMany(
      [{ title: 'Durable 50', url: 'https://example.com/durable-50' }],
      { strict: true },
    );

    expect(events).toHaveLength(51);
    expect(snapshots).toHaveLength(1);
    expect(events[50]).toMatchObject({ sequence: 52 });
  });

  it('snapshots the post-delete state for strict durable removals', async () => {
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-delete-snapshot-state',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });

    const target = await store.upsertMany(
      [
        {
          title: 'Delete target',
          url: 'https://example.com/delete-target',
        },
      ],
      { strict: true },
    );
    const targetId = target.changes[0]!.artifactId;
    for (let index = 0; index < 48; index++) {
      await store.upsertMany(
        [
          {
            title: `Keeper ${index}`,
            url: `https://example.com/delete-keeper-${index}`,
          },
        ],
        { strict: true },
      );
    }

    await store.remove(targetId);

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.tombstonedIds).toContain(targetId);
    expect(snapshots[0]?.artifacts).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: targetId })]),
    );
  });

  it('keeps durable artifacts when explicit unpin persistence fails', async () => {
    let failWrites = false;
    const store = new SessionArtifactStore({
      sessionId: 's11-unpin-failure',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          if (failWrites) {
            throw new Error('disk full');
          }
        },
        recordSnapshot: async () => {},
      },
    });
    const url = 'https://example.com/unpin-failure';
    const created = await store.upsertMany([{ title: 'Pinned durable', url }], {
      strict: true,
    });
    const artifactId = created.changes[0]!.artifactId;

    failWrites = true;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        store.upsertMany([
          {
            title: 'Pinned durable',
            url,
            retention: 'ephemeral',
          },
        ]),
      ).resolves.toMatchObject({
        changes: [],
        warnings: [
          'artifact durable removal not persisted; live changes rolled back',
        ],
      });
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('upsert_rollback');
      expect(logged).toContain(artifactId);
      expect(logged).toContain('disk full');
    } finally {
      stderr.mockRestore();
    }

    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({
          id: artifactId,
          retention: 'restorable',
        }),
      ],
    });
  });

  it('rolls back identity-changing ephemeral replacements when tombstone persistence fails', async () => {
    let failWrites = false;
    const store = new SessionArtifactStore({
      sessionId: 's11-ephemeral-replacement-failure',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          if (failWrites) {
            throw new Error('disk full');
          }
        },
        recordSnapshot: async () => {},
      },
    });
    const url = 'https://example.com/replaced-with-ephemeral';
    const created = await store.upsertMany([{ title: 'Durable', url }], {
      strict: true,
    });
    const durableId = created.changes[0]!.artifactId;

    failWrites = true;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        store.upsertMany(
          [
            {
              title: 'Ephemeral published replacement',
              storage: 'published',
              managedId: 'published-replacement',
              url,
              retention: 'ephemeral',
            },
          ],
          { trustedPublisher: true },
        ),
      ).resolves.toMatchObject({
        changes: [],
        warnings: [
          'artifact durable removal not persisted; live changes rolled back',
        ],
      });
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('action=upsert_rollback'),
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('error="disk full"'),
      );
    } finally {
      stderr.mockRestore();
    }

    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({
          id: durableId,
          storage: 'external_url',
          retention: 'restorable',
          title: 'Durable',
        }),
      ],
    });
  });

  it('backs off snapshot retries after a write failure and resets after success', async () => {
    let snapshotAttempts = 0;
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-snapshot-failure',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshotAttempts++;
          if (snapshotAttempts === 1) {
            throw new Error('disk full');
          }
          snapshots.push(payload);
        },
      },
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      for (let index = 0; index < 50; index++) {
        await store.upsertMany(
          [
            {
              title: `Durable ${index}`,
              url: `https://example.com/snapshot-failure-${index}`,
            },
          ],
          { strict: true },
        );
      }
      expect(snapshotAttempts).toBe(1);
      expect(snapshots).toHaveLength(0);

      await store.upsertMany(
        [
          {
            title: 'Durable after failure',
            url: 'https://example.com/snapshot-after-failure',
          },
        ],
        { strict: true },
      );
      expect(snapshotAttempts).toBe(1);
      expect(snapshots).toHaveLength(0);

      for (let index = 51; index < 100; index++) {
        await store.upsertMany(
          [
            {
              title: `Durable retry ${index}`,
              url: `https://example.com/snapshot-retry-${index}`,
            },
          ],
          { strict: true },
        );
      }
      expect(snapshotAttempts).toBe(2);
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({ sequence: 101 });

      for (let index = 100; index < 149; index++) {
        await store.upsertMany(
          [
            {
              title: `Durable reset ${index}`,
              url: `https://example.com/snapshot-reset-${index}`,
            },
          ],
          { strict: true },
        );
      }
      expect(snapshotAttempts).toBe(2);

      await store.upsertMany(
        [
          {
            title: 'Durable after reset',
            url: 'https://example.com/snapshot-after-reset',
          },
        ],
        { strict: true },
      );
      expect(snapshotAttempts).toBe(3);
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1]).toMatchObject({ sequence: 152 });

      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('snapshot_failed');
    } finally {
      stderr.mockRestore();
    }
  });

  it('keeps explicit tombstones in periodic snapshots', async () => {
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-tombstone-snapshot',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    const created = await store.upsertMany(
      [{ title: 'Deleted', url: 'https://example.com/deleted' }],
      { strict: true },
    );
    const deletedId = created.changes[0]!.artifactId;
    await store.remove(deletedId);
    for (let index = 0; index < 48; index++) {
      await store.upsertMany(
        [
          {
            title: `Durable ${index}`,
            url: `https://example.com/tombstone-${index}`,
          },
        ],
        { strict: true },
      );
    }

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      tombstonedIds: [deletedId],
      stickyEphemeralIds: [],
    });
    expect(
      snapshots[0]?.artifacts.some((artifact) => artifact.id === deletedId),
    ).toBe(false);
    expect(snapshots[0]?.markerArtifacts).toEqual([
      expect.objectContaining({
        id: deletedId,
        url: 'https://example.com/deleted',
      }),
    ]);

    const rerun = await store.upsertMany([
      { title: 'Deleted', url: 'https://example.com/deleted' },
    ]);
    expect(rerun.changes).toMatchObject([
      {
        action: 'created',
        artifactId: deletedId,
        artifact: { source: 'tool' },
      },
    ]);
  });

  it('logs when tombstone LRU eviction drops the oldest id', async () => {
    const sessionId = 's11-tombstone-lru-log';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    try {
      for (let index = 0; index < 501; index++) {
        const url = `https://example.com/tombstone-lru-${index}`;
        const created = await store.upsertMany(
          [{ title: `Deleted ${index}`, url }],
          { strict: true },
        );
        await store.remove(created.changes[0]!.artifactId);
      }

      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('action=tombstone_evicted');
      expect(logged).toContain('limit=500');
      expect(logged).toContain(
        stableSessionArtifactId(
          sessionId,
          'url:https://example.com/tombstone-lru-0',
        ),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('allows tool reruns to supersede restored delete tombstones', async () => {
    const sessionId = 's11-restored-tombstone';
    const input = {
      title: 'Old tool result',
      url: 'https://example.com/tombstoned',
    };
    const seed = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const artifactId = (await seed.upsertMany([input])).changes[0]!.artifactId;
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });

    await store.restore({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts: [],
      tombstonedIds: [artifactId],
      stickyEphemeralIds: [],
      warnings: [],
    });
    const rerun = await store.upsertMany([input]);
    expect(rerun.changes).toMatchObject([
      {
        action: 'created',
        artifactId,
        artifact: { source: 'tool' },
      },
    ]);
  });

  it('keeps stale client upserts suppressed by restored tombstones', async () => {
    const sessionId = 's11-restored-client-tombstone';
    const input = {
      title: 'Old client result',
      source: 'client' as const,
      clientId: 'client-a',
      url: 'https://example.com/tombstoned-client',
    };
    const seed = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const artifactId = (await seed.upsertMany([input])).changes[0]!.artifactId;
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });

    await store.restore({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts: [],
      tombstonedIds: [artifactId],
      stickyEphemeralIds: [],
      warnings: [],
    });
    const suppressed = await store.upsertMany([input]);
    expect(suppressed.changes).toEqual([]);
  });

  it('keeps restore warnings visible on the artifact list', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-warnings',
      workspaceCwd: workspace,
    });

    await store.restore({
      v: 2,
      sessionId: 's11-restore-warnings',
      sequence: 1,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: ['skipped corrupt artifact record'],
    });

    await expect(store.list()).resolves.toMatchObject({
      warnings: ['skipped corrupt artifact record'],
    });
  });

  it('keeps live artifacts when rewind restore has no snapshot', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-empty-rewind',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });

    const durable = await store.upsertMany(
      [{ title: 'Durable', url: 'https://example.com/durable-rewind' }],
      { strict: true },
    );
    const ephemeral = await store.upsertMany([
      {
        title: 'Live only',
        url: 'https://example.com/live-only-rewind',
        retention: 'ephemeral',
      },
    ]);

    await expect(
      store.restore(undefined, { preserveLiveEphemeral: true }),
    ).resolves.toEqual([]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: durable.changes[0]?.artifactId,
          title: 'Durable',
          retention: 'restorable',
        },
        {
          id: ephemeral.changes[0]?.artifactId,
          title: 'Live only',
          retention: 'ephemeral',
        },
      ],
    });
  });

  it('resets durable event snapshot cadence after restore', async () => {
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-snapshot-cadence',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });

    for (let index = 0; index < 49; index++) {
      await store.upsertMany(
        [
          {
            title: `Before restore ${index}`,
            url: `https://example.com/before-restore-${index}`,
          },
        ],
        { strict: true },
      );
    }
    expect(snapshots).toHaveLength(0);

    await store.restore({
      v: 2,
      sessionId: 's11-restore-snapshot-cadence',
      sequence: 100,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
    await store.upsertMany(
      [
        {
          title: 'After restore',
          url: 'https://example.com/after-restore',
        },
      ],
      { strict: true },
    );

    expect(snapshots).toHaveLength(0);
  });

  it('keeps restored sticky marker metadata in snapshots', async () => {
    const sessionId = 's11-sticky-non-restored-snapshot';
    const url = 'https://example.com/sticky-ephemeral';
    const stickyId = stableSessionArtifactId(sessionId, `url:${url}`);
    const now = '2026-07-04T00:00:00.000Z';
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });

    await store.restore({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [stickyId],
      markerArtifacts: [
        {
          id: stickyId,
          kind: 'link',
          storage: 'external_url',
          source: 'client',
          status: 'available',
          title: 'Sticky',
          url,
          retention: 'restorable',
          clientRetained: true,
          createdAt: now,
          updatedAt: now,
        },
      ],
      warnings: [],
    });
    for (let index = 0; index < 50; index++) {
      await store.upsertMany(
        [
          {
            title: `Durable ${index}`,
            url: `https://example.com/sticky-snapshot-${index}`,
          },
        ],
        { strict: true },
      );
    }

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.stickyEphemeralIds).toContain(stickyId);
    expect(snapshots[0]?.markerArtifacts).toEqual([
      expect.objectContaining({ id: stickyId, url }),
    ]);
  });

  it('does not keep unsafe restored marker metadata in snapshots', async () => {
    const sessionId = 's11-unsafe-sticky-marker-snapshot';
    const url = 'https://example.com/unsafe-sticky-ephemeral';
    const stickyId = stableSessionArtifactId(sessionId, `url:${url}`);
    const now = '2026-07-04T00:00:00.000Z';
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });

    await expect(
      store.restore({
        v: 2,
        sessionId,
        sequence: 1,
        artifacts: [],
        tombstonedIds: [],
        stickyEphemeralIds: [stickyId],
        markerArtifacts: [
          {
            id: stickyId,
            kind: 'link',
            storage: 'external_url',
            source: 'client',
            status: 'available',
            title: 'Unsafe sticky',
            url,
            metadata: { apiKey: 'not-restored' },
            retention: 'restorable',
            clientRetained: true,
            createdAt: now,
            updatedAt: now,
          },
        ],
        warnings: [],
      }),
    ).resolves.toEqual([
      `skipped marker artifact ${stickyId}: metadata keys must not contain secret-like names`,
    ]);
    for (let index = 0; index < 50; index++) {
      await store.upsertMany(
        [
          {
            title: `Durable ${index}`,
            url: `https://example.com/unsafe-sticky-snapshot-${index}`,
          },
        ],
        { strict: true },
      );
    }

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.stickyEphemeralIds).not.toContain(stickyId);
    expect(snapshots[0]?.markerArtifacts).toBeUndefined();
  });

  it('omits orphaned sticky markers after live eviction removes an artifact', async () => {
    const sourceEvents: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId: 's11-eviction-sticky',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          sourceEvents.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await source.upsertMany(
      [{ title: 'Sticky', url: 'https://example.com/sticky' }],
      { strict: true },
    );
    const evictedArtifact = sourceEvents[0]!.changes[0]!.artifact!;
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const restored = new SessionArtifactStore({
      sessionId: 's11-eviction-sticky',
      workspaceCwd: workspace,
      maxArtifacts: 1,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    await restored.restore({
      v: 2,
      sessionId: 's11-eviction-sticky',
      sequence: 1,
      artifacts: [evictedArtifact],
      tombstonedIds: [],
      stickyEphemeralIds: [evictedArtifact.id],
      warnings: [],
    });

    for (let index = 0; index < 50; index++) {
      await restored.upsertMany(
        [
          {
            title: `Replacement ${index}`,
            url: `https://example.com/replacement-${index}`,
          },
        ],
        { strict: true },
      );
    }

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.stickyEphemeralIds).not.toContain(evictedArtifact.id);
    expect(snapshots[0]?.markerArtifacts).toBeUndefined();
  });

  it('applies sticky ephemeral markers while restoring durable artifacts', async () => {
    const sourceEvents: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId: 's11-restore-sticky',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          sourceEvents.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await source.upsertMany(
      [{ title: 'Sticky', url: 'https://example.com/sticky-restore' }],
      { strict: true },
    );
    const artifact = sourceEvents[0]!.changes[0]!.artifact!;
    const restored = new SessionArtifactStore({
      sessionId: 's11-restore-sticky',
      workspaceCwd: workspace,
    });

    await expect(
      restored.restore({
        v: 2,
        sessionId: 's11-restore-sticky',
        sequence: 1,
        artifacts: [artifact],
        tombstonedIds: [],
        stickyEphemeralIds: [artifact.id],
        warnings: [],
      }),
    ).resolves.toEqual([]);

    await expect(restored.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: artifact.id,
          retention: 'ephemeral',
          persistenceWarning: 'sticky_override_active',
        },
      ],
    });

    await restored.upsertMany([
      { title: 'Sticky', url: 'https://example.com/sticky-restore' },
    ]);

    await expect(restored.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: artifact.id,
          retention: 'ephemeral',
          persistenceWarning: 'sticky_override_active',
        },
      ],
    });
  });

  it('warns when restored pinned artifacts are downgraded', async () => {
    const sessionId = 's11-restore-pinned';
    const url = 'https://example.com/restored-pinned';
    const artifactId = stableSessionArtifactId(sessionId, `url:${url}`);
    const restored = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });

    await expect(
      restored.restore({
        v: 2,
        sessionId,
        sequence: 1,
        artifacts: [
          {
            id: artifactId,
            kind: 'link',
            storage: 'external_url',
            source: 'client',
            status: 'available',
            title: 'Pinned',
            url,
            retention: 'pinned',
            clientRetained: true,
            createdAt: '2026-07-04T00:00:00.000Z',
            updatedAt: '2026-07-04T00:00:00.000Z',
          },
        ],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      }),
    ).resolves.toEqual([
      `pinned artifact ${artifactId} downgraded to restorable; runtime does not support pinned retention`,
    ]);

    await expect(restored.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: artifactId,
          retention: 'restorable',
        },
      ],
    });
  });

  it('does not mark restored ephemeral artifacts as sticky without a sticky marker', async () => {
    const sessionId = 's11-restore-ephemeral';
    const url = 'https://example.com/restored-ephemeral';
    const artifactId = stableSessionArtifactId(sessionId, `url:${url}`);
    const restored = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });

    await expect(
      restored.restore({
        v: 2,
        sessionId,
        sequence: 1,
        artifacts: [
          {
            id: artifactId,
            kind: 'link',
            storage: 'external_url',
            source: 'client',
            status: 'available',
            title: 'Ephemeral',
            url,
            retention: 'ephemeral',
            clientRetained: false,
            createdAt: '2026-07-04T00:00:00.000Z',
            updatedAt: '2026-07-04T00:00:00.000Z',
          },
        ],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      }),
    ).resolves.toEqual([]);

    await expect(restored.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: artifactId,
          retention: 'ephemeral',
        },
      ],
    });
    expect((await restored.list()).artifacts[0]).not.toHaveProperty(
      'persistenceWarning',
    );
  });

  it('downgrades non-strict durable artifacts when persistence is unavailable', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-unavailable',
      workspaceCwd: workspace,
    });

    const result = await store.upsertMany([
      {
        title: 'Requested durable',
        url: 'https://example.com/durable',
        retention: 'restorable',
      },
    ]);

    expect(result.warnings).toEqual([
      'artifact persistence unavailable; durable artifacts kept ephemeral',
    ]);
    expect(result.warningDetails).toEqual([
      {
        code: 'ARTIFACT_PERSISTENCE_UNAVAILABLE',
        operation: 'upsert',
        artifactIds: [result.changes[0]!.artifactId],
        durability: 'live_only',
        retryable: false,
        message:
          'artifact persistence unavailable; durable artifacts kept ephemeral',
      },
    ]);
    expect(result.changes[0]?.artifact).toMatchObject({
      retention: 'ephemeral',
      persistenceWarning: 'persistence_unavailable',
    });
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({
          retention: 'ephemeral',
          persistenceWarning: 'persistence_unavailable',
        }),
      ],
    });
  });

  it('rolls back strict mutations when persistence fails', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-rollback',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          throw new Error('disk full');
        },
        recordSnapshot: async () => {},
      },
    });

    await expect(
      store.upsertMany(
        [{ title: 'Rollback', url: 'https://example.com/rollback' }],
        { strict: true },
      ),
    ).rejects.toThrow('disk full');
    await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
  });

  it('keeps explicit removal live when tombstone persistence fails', async () => {
    let calls = 0;
    const store = new SessionArtifactStore({
      sessionId: 's11-remove-live-first',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          calls++;
          if (calls > 1) {
            throw new Error('disk full');
          }
        },
        recordSnapshot: async () => {},
      },
    });
    const created = await store.upsertMany(
      [{ title: 'Sensitive', url: 'https://example.com/sensitive' }],
      { strict: true },
    );

    await expect(
      store.remove(created.changes[0]!.artifactId),
    ).resolves.toMatchObject({
      changes: [],
      warnings: ['artifact removal not persisted; live artifact kept'],
      warningDetails: [
        {
          code: 'ARTIFACT_PERSISTENCE_WRITE_FAILED',
          operation: 'remove',
          artifactIds: [created.changes[0]?.artifactId],
          durability: 'unavailable',
          retryable: true,
          message: 'artifact removal not persisted; live artifact kept',
        },
      ],
    });
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ id: created.changes[0]?.artifactId }],
    });
  });

  it('keeps explicit removal live when persistence is unavailable', async () => {
    const sessionId = 's11-remove-durable-unavailable';
    const url = 'https://example.com/remove-durable-unavailable';
    const artifactId = stableSessionArtifactId(sessionId, `url:${url}`);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });

    await store.restore({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts: [
        {
          id: artifactId,
          kind: 'link',
          storage: 'external_url',
          source: 'client',
          status: 'available',
          title: 'Previously durable',
          url,
          retention: 'restorable',
          clientRetained: true,
          createdAt: '2026-07-04T00:00:00.000Z',
          updatedAt: '2026-07-04T00:00:00.000Z',
          persistedAt: '2026-07-04T00:00:00.000Z',
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    await expect(store.remove(artifactId)).resolves.toMatchObject({
      changes: [],
      warnings: ['artifact removal not persisted; live artifact kept'],
      warningDetails: [
        {
          code: 'ARTIFACT_PERSISTENCE_UNAVAILABLE',
          operation: 'remove',
          artifactIds: [artifactId],
          durability: 'unavailable',
          retryable: false,
          message: 'artifact removal not persisted; live artifact kept',
        },
      ],
    });
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ id: artifactId }],
    });
  });

  it('writes a tombstone when deleting a downgraded durable artifact', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    let failNext = false;
    const store = new SessionArtifactStore({
      sessionId: 's11-downgraded-tombstone',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          if (failNext) {
            failNext = false;
            throw new Error('disk full');
          }
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const created = await store.upsertMany(
      [{ title: 'Durable', url: 'https://example.com/downgraded' }],
      { strict: true },
    );

    failNext = true;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      const downgraded = await store.upsertMany([
        {
          title: 'Durable',
          url: 'https://example.com/downgraded',
          metadata: { phase: 'updated' },
        },
      ]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('action=persist_failed'),
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('reason="disk full"'),
      );
      expect(downgraded.changes[0]?.artifact).toMatchObject({
        retention: 'ephemeral',
        persistenceWarning: 'persistence_unavailable',
      });
    } finally {
      stderr.mockRestore();
    }

    await store.remove(created.changes[0]!.artifactId);

    expect(events.at(-1)?.changes).toEqual([
      expect.objectContaining({
        action: 'removed',
        artifactId: created.changes[0]?.artifactId,
        reason: 'explicit',
      }),
    ]);
  });

  it('writes an eviction tombstone when evicting a downgraded durable artifact', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    let failNext = false;
    const store = new SessionArtifactStore({
      sessionId: 's11-downgraded-eviction-tombstone',
      workspaceCwd: workspace,
      maxArtifacts: 1,
      persistence: {
        recordEvent: async (payload) => {
          if (failNext) {
            failNext = false;
            throw new Error('disk full');
          }
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const created = await store.upsertMany(
      [{ title: 'Durable', url: 'https://example.com/downgraded-eviction' }],
      { strict: true },
    );

    failNext = true;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await store.upsertMany([
        {
          title: 'Durable',
          url: 'https://example.com/downgraded-eviction',
          metadata: { phase: 'updated' },
        },
      ]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('action=persist_failed'),
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('reason="disk full"'),
      );
    } finally {
      stderr.mockRestore();
    }

    await store.upsertMany(
      [{ title: 'Overflow', url: 'https://example.com/overflow' }],
      { strict: true },
    );

    expect(events.at(-1)?.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: created.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
  });

  it('restores rebuilt durable artifacts as metadata-only restored entries', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId: 's11-restore',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await source.upsertMany(
      [{ title: 'Restored', url: 'https://example.com/restored' }],
      { strict: true },
    );
    const persisted = events[0]!.changes[0]!.artifact!;
    const snapshot: RebuiltSessionArtifactSnapshot = {
      v: 2,
      sessionId: 's11-restore',
      sequence: 1,
      artifacts: [persisted],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    };

    const restored = new SessionArtifactStore({
      sessionId: 's11-restore',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {
          throw new Error('restore must not write records');
        },
        recordSnapshot: async () => {},
      },
    });

    await expect(restored.restore(snapshot)).resolves.toEqual([]);
    await expect(restored.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({
          id: persisted.id,
          title: 'Restored',
          retention: 'restorable',
          restoreState: 'restored',
        }),
      ],
    });
  });

  it('does not restore artifacts with secret-like metadata', async () => {
    const sessionId = 's11-restore-secret-metadata';
    const url = 'https://example.com/restore-secret-metadata';
    const artifactId = stableSessionArtifactId(sessionId, `url:${url}`);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });

    const warnings = await store.restore({
      v: 2,
      sessionId,
      sequence: 8,
      artifacts: [
        {
          id: artifactId,
          kind: 'link',
          storage: 'external_url',
          source: 'client',
          status: 'available',
          title: 'Secret metadata',
          url,
          metadata: { authorization: 'Bearer abc123' },
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-07-04T00:00:00.000Z',
          updatedAt: '2026-07-04T00:00:00.000Z',
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual([
      'artifact snapshot restore failed; kept existing live artifacts',
    ]);
    await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
  });

  it('restores workspace artifacts with stat-only content checks', async () => {
    const workspacePath = 'restore-stat-only.txt';
    const content = 'same content';
    await fs.writeFile(path.join(workspace, workspacePath), content);
    const stat = await fs.stat(path.join(workspace, workspacePath));
    const id = stableSessionArtifactId(
      's11-restore-workspace-stat-only',
      `workspace:${workspacePath}`,
    );
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-workspace-stat-only',
      workspaceCwd: workspace,
    });

    await store.restore({
      v: 2,
      sessionId: 's11-restore-workspace-stat-only',
      sequence: 1,
      artifacts: [
        {
          id,
          kind: 'file',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'Restored workspace file',
          workspacePath,
          sizeBytes: stat.size,
          metadata: {
            'qwen.workspace.sha256': createHash('sha256')
              .update(content)
              .digest('hex'),
            'qwen.workspace.mtimeMs': stat.mtimeMs - 1,
          },
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-07-04T00:00:00.000Z',
          updatedAt: '2026-07-04T00:00:00.000Z',
          persistedAt: '2026-07-04T00:00:00.000Z',
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id,
          status: 'changed',
          persistenceWarning: 'metadata_only_restore',
        },
      ],
    });
  });

  it('restores workspace artifact metadata without filesystem access', async () => {
    const sessionId = 's11-restore-workspace-metadata-only';
    const workspacePath = 'missing/metadata-only.txt';
    const id = stableSessionArtifactId(sessionId, `workspace:${workspacePath}`);
    const realpath = vi.spyOn(fs, 'realpath');
    const stat = vi.spyOn(fs, 'stat');
    const lstat = vi.spyOn(fs, 'lstat');
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (snapshot) => {
          snapshots.push(snapshot);
        },
      },
    });

    try {
      await expect(
        store.restore(
          {
            v: 2,
            sessionId,
            sequence: 1,
            artifacts: [
              {
                id,
                kind: 'file',
                storage: 'workspace',
                source: 'tool',
                status: 'available',
                title: 'Metadata-only workspace file',
                workspacePath,
                sizeBytes: 17,
                retention: 'restorable',
                clientRetained: false,
                createdAt: '2026-07-04T00:00:00.000Z',
                updatedAt: '2026-07-04T00:00:00.000Z',
                persistedAt: '2026-07-04T00:00:00.000Z',
              },
            ],
            tombstonedIds: [],
            stickyEphemeralIds: [],
            warnings: [],
          },
          { workspaceAccess: 'metadata-only' },
        ),
      ).resolves.toEqual([]);

      expect(realpath).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled();
      expect(lstat).not.toHaveBeenCalled();
      await expect(store.recordSnapshot()).resolves.toEqual([]);
      expect(snapshots).toMatchObject([
        {
          artifacts: [
            {
              id,
              status: 'available',
              sizeBytes: 17,
              workspacePath,
            },
          ],
        },
      ]);
    } finally {
      realpath.mockRestore();
      stat.mockRestore();
      lstat.mockRestore();
    }
  });

  it('keeps live artifacts when a non-empty restore snapshot fully fails', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-fail-closed',
      workspaceCwd: workspace,
    });
    const live = await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live' },
    ]);
    const liveId = live.changes[0]!.artifactId;

    const warnings = await store.restore({
      v: 2,
      sessionId: 's11-restore-fail-closed',
      sequence: 8,
      artifacts: [
        {
          id: 'bad-id',
          kind: 'link',
          storage: 'external_url',
          source: 'client',
          status: 'available',
          title: 'Bad',
          url: 'https://example.com/bad',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-07-04T00:00:00.000Z',
          updatedAt: '2026-07-04T00:00:00.000Z',
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual([
      'artifact snapshot restore failed; kept existing live artifacts',
    ]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: liveId,
          title: 'Live',
        },
      ],
    });
  });

  it('keeps live artifacts when an empty restore snapshot has warnings', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-empty-warning',
      workspaceCwd: workspace,
    });
    const live = await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live-empty-warning' },
    ]);
    const liveId = live.changes[0]!.artifactId;

    const warnings = await store.restore({
      v: 2,
      sessionId: 's11-restore-empty-warning',
      sequence: 8,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: ['skipped malformed artifact change'],
    });

    expect(warnings).toEqual([
      'skipped malformed artifact change',
      'artifact snapshot restore failed; kept existing live artifacts',
    ]);
    const listed = await store.list();
    expect(listed).toMatchObject({
      artifacts: [
        {
          id: liveId,
          title: 'Live',
        },
      ],
    });
    expect(listed.warningDetails).toEqual([
      {
        code: 'ARTIFACT_WARNING',
        operation: 'restore',
        message: 'skipped malformed artifact change',
      },
      {
        code: 'ARTIFACT_RESTORE_FAILED',
        operation: 'restore',
        durability: 'unavailable',
        retryable: true,
        message:
          'artifact snapshot restore failed; kept existing live artifacts',
      },
    ]);
  });

  it('keeps successfully restored artifacts when one snapshot artifact is invalid', async () => {
    const sourceEvents: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId: 's11-restore-partial',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          sourceEvents.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await source.upsertMany(
      [
        { title: 'Good', url: 'https://example.com/restore-good' },
        { title: 'Bad', url: 'https://example.com/restore-bad' },
      ],
      { strict: true },
    );
    const good = sourceEvents[0]!.changes[0]!.artifact!;
    const bad = {
      ...sourceEvents[0]!.changes[1]!.artifact!,
      id: 'bad-id',
    };
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-partial',
      workspaceCwd: workspace,
    });
    await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live-partial' },
    ]);

    const warnings = await store.restore({
      v: 2,
      sessionId: 's11-restore-partial',
      sequence: 8,
      artifacts: [good, bad],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual(['skipped artifact with mismatched id bad-id']);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: good.id,
          title: 'Good',
        },
      ],
    });
  });

  it('keeps live artifacts when a normalized snapshot has completeness warnings', async () => {
    const sourceEvents: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId: 's11-restore-normalized-warning',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          sourceEvents.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await source.upsertMany(
      [{ title: 'Good', url: 'https://example.com/restore-normalized-good' }],
      { strict: true },
    );
    const good = sourceEvents[0]!.changes[0]!.artifact!;
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-normalized-warning',
      workspaceCwd: workspace,
    });
    const live = await store.upsertMany([
      {
        title: 'Live',
        url: 'https://example.com/live-normalized-warning',
      },
    ]);
    const liveId = live.changes[0]!.artifactId;

    const warnings = await store.restore({
      v: 2,
      sessionId: 's11-restore-normalized-warning',
      sequence: 8,
      artifacts: [good],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: ['artifact snapshot artifacts list truncated to 500 entries'],
    });

    expect(warnings).toEqual([
      'artifact snapshot artifacts list truncated to 500 entries',
      'artifact snapshot restore partially failed; kept existing live artifacts',
    ]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: liveId,
          title: 'Live',
        },
      ],
    });
  });

  it('applies rebuilt snapshots when only stale event warnings are present', async () => {
    const sourceEvents: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId: 's11-restore-stale-event-warning',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          sourceEvents.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await source.upsertMany(
      [{ title: 'Fresh', url: 'https://example.com/restore-stale-fresh' }],
      { strict: true },
    );
    const fresh = sourceEvents[0]!.changes[0]!.artifact!;
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-stale-event-warning',
      workspaceCwd: workspace,
    });
    await store.upsertMany([
      { title: 'Live', url: 'https://example.com/restore-stale-live' },
    ]);

    const staleWarning =
      'skipped stale event sequence 1 at or before snapshot sequence 10';
    const warnings = await store.restore({
      v: 2,
      sessionId: 's11-restore-stale-event-warning',
      sequence: 10,
      artifacts: [fresh],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [staleWarning],
    });

    expect(warnings).toEqual([staleWarning]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({
          id: fresh.id,
          title: 'Fresh',
        }),
      ],
    });
  });

  it('applies empty rebuilt snapshots when only stale event warnings are present', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-empty-stale-event-warning',
      workspaceCwd: workspace,
    });
    await store.upsertMany([
      { title: 'Live', url: 'https://example.com/restore-empty-stale-live' },
    ]);

    const staleWarning =
      'skipped stale event sequence 1 at or before snapshot sequence 10';
    const warnings = await store.restore({
      v: 2,
      sessionId: 's11-restore-empty-stale-event-warning',
      sequence: 10,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [staleWarning],
    });

    expect(warnings).toEqual([staleWarning]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [],
    });
  });

  it('restores saved webpage records and deletion markers without reading their files', async () => {
    const sessionId = 'saved-webpages';
    const events: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await source.upsertMany(
      [
        '8c5e8dc7-4d9c-4a52-a703-7391e9b42dad',
        '9c5e8dc7-4d9c-4a52-a703-7391e9b42dad',
      ].map((uuid) => ({
        kind: 'html' as const,
        storage: 'published' as const,
        source: 'tool' as const,
        toolName: 'artifact',
        toolCallId: `call-${uuid}`,
        title: 'Saved page',
        managedId: `preview-${uuid}`,
        url: pathToFileURL(
          path.join(workspace, 'artifacts', 'snapshots', uuid, 'index.html'),
        ).href,
        metadata: {
          artifactType: 'web_preview_snapshot',
          publishedUrl: 'https://example.com/latest',
          'qwen.published.sha256': 'a'.repeat(64),
        },
      })),
      { strict: true, trustedPublisher: true },
    );
    const rebuilt = rebuildSessionArtifactSnapshot(
      events.map((systemPayload) => ({
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload,
      })),
    )!;
    expect(rebuilt.artifacts).toHaveLength(2);
    expect(rebuilt.artifacts[0]?.metadata?.['publishedUrl']).toBe(
      'https://example.com/latest',
    );
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const restored = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    await expect(restored.restore(rebuilt)).resolves.toEqual([]);
    const listed = await restored.list();
    for (const saved of rebuilt.artifacts) {
      expect(listed.artifacts).toContainEqual(
        expect.objectContaining({ ...saved, restoreState: 'restored' }),
      );
    }
    const first = rebuilt.artifacts[0]!;
    await expect(
      restored.restore({
        ...rebuilt,
        artifacts: [rebuilt.artifacts[1]!],
        tombstonedIds: [first.id],
        markerArtifacts: [first],
      }),
    ).resolves.toEqual([]);
    await restored.recordSnapshot();
    expect(snapshots.at(-1)?.markerArtifacts).toEqual([
      expect.objectContaining(first),
    ]);
    expect((await restored.list()).artifacts.map((entry) => entry.id)).toEqual([
      rebuilt.artifacts[1]!.id,
    ]);

    for (const override of [
      { source: 'client' as const },
      { source: 'hook' as const },
      { toolName: 'record_artifact' },
    ]) {
      const rejected = new SessionArtifactStore({
        sessionId,
        workspaceCwd: workspace,
      });
      const warnings = await rejected.restore({
        ...rebuilt,
        artifacts: [{ ...first, ...override }],
      });
      expect(warnings).toContain(
        'artifact snapshot restore failed; kept existing live artifacts',
      );
      expect((await rejected.list()).artifacts).toEqual([]);
    }
  });

  it('reclaims saved webpage snapshot files when their records leave the store', async () => {
    const runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-snapshot-runtime-'),
    );
    vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
    try {
      const firstUuid = '8c5e8dc7-4d9c-4a52-a703-7391e9b42dad';
      const secondUuid = '9c5e8dc7-4d9c-4a52-a703-7391e9b42dad';
      const snapshotArtifact = async (uuid: string, html: string) => {
        const dir = path.join(runtime, 'artifacts', 'snapshots', uuid);
        await fs.mkdir(path.join(dir, 'references'), { recursive: true });
        await fs.writeFile(path.join(dir, 'index.html'), html);
        return {
          kind: 'html' as const,
          storage: 'published' as const,
          source: 'tool' as const,
          toolName: 'artifact',
          toolCallId: `call-${uuid}`,
          title: 'Saved page',
          managedId: `preview-${uuid}`,
          url: pathToFileURL(path.join(dir, 'index.html')).href,
          metadata: {
            artifactType: 'web_preview_snapshot',
            'qwen.snapshot.references': 1,
            publishedUrl: 'https://example.com/latest',
            'qwen.published.sha256': createHash('sha256')
              .update(html)
              .digest('hex'),
          },
        };
      };
      const first = await snapshotArtifact(firstUuid, 'first');
      const second = await snapshotArtifact(secondUuid, 'second');
      const dirFor = (uuid: string) =>
        path.join(runtime, 'artifacts', 'snapshots', uuid);
      const store = new SessionArtifactStore({
        sessionId: 'snapshot-reclaim',
        workspaceCwd: workspace,
        maxArtifacts: 1,
        persistence: {
          recordEvent: async () => {},
          recordSnapshot: async () => {},
        },
      });
      await store.upsertMany([first], {
        strict: true,
        trustedPublisher: true,
      });
      await store.upsertMany([second], {
        strict: true,
        trustedPublisher: true,
      });

      const listed = await store.list();
      expect(listed.artifacts).toHaveLength(1);
      // The evicted record's snapshot bytes are reclaimed; the retained
      // record's snapshot stays in place.
      await expect(fs.stat(dirFor(firstUuid))).rejects.toThrow();
      await expect(
        fs.readFile(path.join(dirFor(secondUuid), 'index.html'), 'utf8'),
      ).resolves.toBe('second');

      await store.remove(listed.artifacts[0]!.id);
      await expect(fs.stat(dirFor(secondUuid))).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(runtime, { recursive: true, force: true });
    }
  });

  it('reclaims snapshot files for restored records pruned to the live limit', async () => {
    const runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-snapshot-runtime-'),
    );
    vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
    try {
      const firstUuid = '8c5e8dc7-4d9c-4a52-a703-7391e9b42dad';
      const secondUuid = '9c5e8dc7-4d9c-4a52-a703-7391e9b42dad';
      const persistedSnapshot = async (
        uuid: string,
        html: string,
        createdAt: string,
      ) => {
        const dir = path.join(runtime, 'artifacts', 'snapshots', uuid);
        await fs.mkdir(path.join(dir, 'references'), { recursive: true });
        await fs.writeFile(path.join(dir, 'index.html'), html);
        return {
          id: stableSessionArtifactId(
            'snapshot-restore-reclaim',
            `managed:preview-${uuid}`,
          ),
          kind: 'html' as const,
          storage: 'published' as const,
          source: 'tool' as const,
          status: 'available' as const,
          toolName: 'artifact',
          title: 'Saved page',
          managedId: `preview-${uuid}`,
          url: pathToFileURL(path.join(dir, 'index.html')).href,
          metadata: {
            artifactType: 'web_preview_snapshot',
            'qwen.snapshot.references': 1,
            publishedUrl: 'https://example.com/latest',
            'qwen.published.sha256': createHash('sha256')
              .update(html)
              .digest('hex'),
          },
          retention: 'restorable' as const,
          clientRetained: false,
          createdAt,
          updatedAt: createdAt,
        };
      };
      const first = await persistedSnapshot(
        firstUuid,
        'first',
        '2026-09-07T00:00:00.000Z',
      );
      const second = await persistedSnapshot(
        secondUuid,
        'second',
        '2026-09-07T00:01:00.000Z',
      );
      const dirFor = (uuid: string) =>
        path.join(runtime, 'artifacts', 'snapshots', uuid);
      const store = new SessionArtifactStore({
        sessionId: 'snapshot-restore-reclaim',
        workspaceCwd: workspace,
        maxArtifacts: 1,
        persistence: {
          recordEvent: async () => {},
          recordSnapshot: async () => {},
        },
      });
      const warnings = await store.restore({
        v: 2,
        sessionId: 'snapshot-restore-reclaim',
        sequence: 1,
        artifacts: [first, second],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      });
      expect(warnings).toContain('restored artifact list pruned to live limit');
      expect((await store.list()).artifacts).toHaveLength(1);
      await expect(fs.stat(dirFor(firstUuid))).rejects.toThrow();
      await expect(
        fs.readFile(path.join(dirFor(secondUuid), 'index.html'), 'utf8'),
      ).resolves.toBe('second');
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(runtime, { recursive: true, force: true });
    }
  });

  describe('saved webpage ownership', () => {
    const persistence = {
      recordEvent: async () => {},
      recordSnapshot: async () => {},
    };
    const saved = (sessionId: string, html: string) =>
      writePersistedSnapshot(sessionId, workspace, randomUUID(), html, {
        createdAt: '2026-09-07T00:00:00.000Z',
      });
    function snapshot(
      sessionId: string,
      artifacts: Array<Awaited<ReturnType<typeof saved>>>,
    ): RebuiltSessionArtifactSnapshot {
      return {
        v: 2,
        sessionId,
        sequence: 1,
        artifacts,
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      };
    }
    function store(sessionId: string, maxArtifacts = 200) {
      return new SessionArtifactStore({
        sessionId,
        workspaceCwd: workspace,
        runtimeBaseDir: workspace,
        maxArtifacts,
        persistence,
      });
    }

    it.each(['remove', 'evict'] as const)(
      'keeps the parent readable after a fork %s',
      async (action) => {
        const page = await saved('parent', 'original');
        const parent = store('parent');
        await parent.restore(snapshot('parent', [page]));
        const forked = {
          ...page,
          id: stableSessionArtifactId('fork', `managed:${page.managedId}`),
        };
        const fork = store('fork', 1);
        await fork.restore(snapshot('fork', [forked]));
        if (action === 'remove') await fork.remove(forked.id);
        else
          await fork.upsertMany([await saved('fork', 'new')], {
            strict: true,
            trustedPublisher: true,
          });
        expect((await parent.list()).artifacts[0]!.status).toBe('available');
        await expect(readArtifactSnapshot(page, workspace)).resolves.toBe(
          'original',
        );
        await parent.remove(page.id);
        await expect(readArtifactSnapshot(page, workspace)).rejects.toThrow();
      },
    );

    it.each(['reject', 'unavailable'] as const)(
      'keeps durable bytes when restore pruning persistence is %s',
      async (failure) => {
        const first = await saved('owner', 'first');
        const second = await saved('owner', 'second');
        const original = snapshot('owner', [first, second]);
        const pruned = new SessionArtifactStore({
          sessionId: 'owner',
          workspaceCwd: workspace,
          runtimeBaseDir: workspace,
          maxArtifacts: 1,
          persistence:
            failure === 'reject'
              ? {
                  ...persistence,
                  recordEvent: async () => {
                    throw new Error('disk full');
                  },
                }
              : undefined,
        });
        const warnings = await pruned.restore(original);
        expect(warnings).toContain(
          'artifact removal not persisted; live removal kept',
        );
        expect((await pruned.list()).artifacts).toHaveLength(1);
        await expect(readArtifactSnapshot(first, workspace)).resolves.toBe(
          'first',
        );
        const reloaded = store('owner');
        await reloaded.restore(original);
        expect((await reloaded.list()).artifacts).toHaveLength(2);
        await expect(readArtifactSnapshot(second, workspace)).resolves.toBe(
          'second',
        );
      },
    );

    it.each(['strict persistence', 'durable transition', 'capacity'])(
      'releases new ownership after %s rollback and preserves existing owners',
      async (failure) => {
        let failWrites = false;
        const live = new SessionArtifactStore({
          sessionId: 'owner',
          workspaceCwd: workspace,
          runtimeBaseDir: workspace,
          maxArtifacts: failure === 'strict persistence' ? 200 : 1,
          persistence: {
            ...persistence,
            recordEvent: async () => {
              if (failWrites) throw new Error('disk full');
            },
          },
        });
        const prior = await saved('owner', 'prior');
        if (failure !== 'capacity') {
          await live.upsertMany([prior], {
            strict: true,
            trustedPublisher: true,
          });
        }
        const before = (await live.list()).artifacts;
        const pages = [await saved('owner', 'new')];
        if (failure === 'capacity') pages.push(await saved('owner', 'second'));
        for (const page of pages) {
          await retainArtifactSnapshot(page, workspace, 'producer');
        }
        failWrites = true;
        const result = live.upsertMany(
          [
            ...(failure === 'capacity'
              ? []
              : [{ ...prior, title: 'Attempted update' }]),
            ...pages,
          ],
          { strict: failure !== 'durable transition', trustedPublisher: true },
        );
        if (failure === 'durable transition') {
          await expect(result).resolves.toMatchObject({
            changes: [],
            warnings: [
              'artifact durable removal not persisted; live changes rolled back',
            ],
          });
        } else {
          await expect(result).rejects.toThrow(
            failure === 'capacity' ? 'artifact store is full' : 'disk full',
          );
        }
        expect((await live.list()).artifacts).toEqual(before);
        if (failure !== 'capacity') {
          await expect(readArtifactSnapshot(prior, workspace)).resolves.toBe(
            'prior',
          );
          expect(
            await fs.readdir(
              path.join(path.dirname(fileURLToPath(prior.url)), 'references'),
            ),
          ).toEqual([createHash('sha256').update('owner').digest('hex')]);
        }
        for (const page of pages) {
          expect(
            await fs.readdir(
              path.join(path.dirname(fileURLToPath(page.url)), 'references'),
            ),
          ).toEqual([createHash('sha256').update('producer').digest('hex')]);
          await deleteArtifactSnapshot(page, workspace, 'producer');
          await expect(
            fs.stat(path.dirname(fileURLToPath(page.url))),
          ).rejects.toMatchObject({ code: 'ENOENT' });
        }
      },
    );

    it.each(['before', 'after'] as const)(
      'returns the complete non-strict batch when retaining a snapshot fails %s its reference write',
      async (failure) => {
        const first = await saved('owner', 'first');
        const second = await saved('owner', 'second');
        const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
        const live = new SessionArtifactStore({
          sessionId: 'owner',
          workspaceCwd: workspace,
          runtimeBaseDir: workspace,
          persistence: {
            ...persistence,
            recordSnapshot: async (payload) => {
              snapshots.push(payload);
            },
          },
        });
        const references = path.join(
          path.dirname(fileURLToPath(first.url)),
          'references',
        );
        const writeFile = fs.writeFile;
        const spy = vi
          .spyOn(fs, 'writeFile')
          .mockImplementation(async (...args) => {
            if (path.dirname(String(args[0])) === references) {
              if (failure === 'after') await writeFile(...args);
              throw Object.assign(new Error('ENOSPC: reference write failed'), {
                code: 'ENOSPC',
              });
            }
            await writeFile(...args);
          });
        try {
          const result = await live.upsertMany([first, second], {
            trustedPublisher: true,
          });
          expect(result.warnings).toEqual([
            `artifact ${first.id} kept without retaining its snapshot: ENOSPC: reference write failed`,
          ]);
          expect(result.changes.map((change) => change.action)).toEqual([
            'created',
            'created',
          ]);
          expect(result.changes.map((change) => change.artifact)).toEqual(
            (await live.list()).artifacts,
          );
          await expect(live.recordSnapshot()).resolves.toEqual([]);
          expect(snapshots.at(-1)?.artifacts.map((page) => page.id)).toEqual(
            result.changes.map((change) => change.artifactId),
          );
          await expect(readArtifactSnapshot(first, workspace)).resolves.toBe(
            'first',
          );
          await expect(readArtifactSnapshot(second, workspace)).resolves.toBe(
            'second',
          );
          expect(
            await fs.readdir(
              path.join(path.dirname(fileURLToPath(second.url)), 'references'),
            ),
          ).toEqual([createHash('sha256').update('owner').digest('hex')]);
        } finally {
          spy.mockRestore();
        }
      },
    );

    it.each(['EEXIST', 'ENOENT'] as const)(
      'does not warn when snapshot retention tolerates %s',
      async (code) => {
        const page = await saved('owner', 'original');
        const references = path.join(
          path.dirname(fileURLToPath(page.url)),
          'references',
        );
        if (code === 'ENOENT') await fs.unlink(fileURLToPath(page.url));
        const writeFile = fs.writeFile;
        const spy = vi
          .spyOn(fs, 'writeFile')
          .mockImplementation(async (...args) => {
            if (path.dirname(String(args[0])) === references) {
              await writeFile(...args);
            }
            await writeFile(...args);
          });
        try {
          const live = store('owner');
          const result = await live.upsertMany([page], {
            trustedPublisher: true,
          });
          expect(result.warnings).toBeUndefined();
          expect(result.changes).toHaveLength(1);
          expect(result.changes[0]!.artifact).toEqual(
            (await live.list()).artifacts[0],
          );
          if (code === 'EEXIST') {
            expect(spy).toHaveBeenCalledTimes(1);
            await expect(readArtifactSnapshot(page, workspace)).resolves.toBe(
              'original',
            );
          }
        } finally {
          spy.mockRestore();
        }
      },
    );

    it.each([
      { strict: true },
      { validationStrict: true },
      { persistenceStrict: true },
    ])(
      'cleans the whole batch after a reference write fails with %j',
      async (strictOptions) => {
        const first = await saved('owner', 'first');
        const second = await saved('owner', 'second');
        await retainArtifactSnapshot(second, workspace, 'owner');
        const live = store('owner');
        const references = path.join(
          path.dirname(fileURLToPath(first.url)),
          'references',
        );
        const writeFile = fs.writeFile;
        const spy = vi
          .spyOn(fs, 'writeFile')
          .mockImplementation(async (...args) => {
            await writeFile(...args);
            if (path.dirname(String(args[0])) === references) {
              throw new Error('reference write failed');
            }
          });
        try {
          await expect(
            live.upsertMany([first, second], {
              ...strictOptions,
              trustedPublisher: true,
            }),
          ).rejects.toThrow('reference write failed');
          expect((await live.list()).artifacts).toEqual([]);
          for (const page of [first, second]) {
            await expect(
              fs.stat(path.dirname(fileURLToPath(page.url))),
            ).rejects.toMatchObject({ code: 'ENOENT' });
          }
        } finally {
          spy.mockRestore();
        }
      },
    );

    it.each([false, true])(
      'protects failed durable pruning through rollback after partial restore: %s',
      async (partialRestore) => {
        const first = await saved('owner', 'first');
        const second = await saved('owner', 'second');
        const live = new SessionArtifactStore({
          sessionId: 'owner',
          workspaceCwd: workspace,
          runtimeBaseDir: workspace,
          maxArtifacts: 1,
          persistence: {
            ...persistence,
            recordEvent: async () => {
              throw new Error('disk full');
            },
          },
        });
        await expect(
          live.restore(snapshot('owner', [first, second])),
        ).resolves.toContain(
          'artifact removal not persisted; live removal kept',
        );
        if (partialRestore) {
          await expect(
            live.restore(
              snapshot('owner', [{ ...first, id: 'abcdef1234567890' }, second]),
            ),
          ).resolves.toContain(
            'skipped artifact with mismatched id abcdef1234567890',
          );
        }
        await expect(
          live.upsertMany([first], { strict: true, trustedPublisher: true }),
        ).rejects.toThrow('disk full');
        expect((await live.list()).artifacts.map((page) => page.id)).toEqual([
          second.id,
        ]);
        await expect(readArtifactSnapshot(first, workspace)).resolves.toBe(
          'first',
        );
        await expect(readArtifactSnapshot(second, workspace)).resolves.toBe(
          'second',
        );
      },
    );

    it.each(['event', 'snapshot', 'restore'])(
      'stops protecting an old failed removal after a complete %s commit',
      async (commit) => {
        const first = await saved('owner', 'first');
        const second = await saved('owner', 'second');
        await retainArtifactSnapshot(first, workspace, 'fork');
        let failWrites = true;
        const live = new SessionArtifactStore({
          sessionId: 'owner',
          workspaceCwd: workspace,
          runtimeBaseDir: workspace,
          maxArtifacts: 1,
          persistence: {
            ...persistence,
            recordEvent: async () => {
              if (failWrites) throw new Error('disk full');
            },
          },
        });
        await live.restore(snapshot('owner', [first, second]));
        failWrites = false;
        if (commit === 'event') {
          await live.upsertMany([first], {
            strict: true,
            trustedPublisher: true,
          });
          await live.remove(first.id);
        } else if (commit === 'snapshot') {
          await expect(live.recordSnapshot()).resolves.toEqual([]);
        } else {
          await expect(
            live.restore(snapshot('owner', [second])),
          ).resolves.toEqual([]);
        }
        failWrites = true;
        await expect(
          live.upsertMany([first], { strict: true, trustedPublisher: true }),
        ).rejects.toThrow('disk full');
        expect(
          await fs.readdir(
            path.join(path.dirname(fileURLToPath(first.url)), 'references'),
          ),
        ).toEqual([createHash('sha256').update('fork').digest('hex')]);
        await expect(readArtifactSnapshot(first, workspace)).resolves.toBe(
          'first',
        );
      },
    );

    it('releases a failed reintroduction after successful durable removal', async () => {
      const page = await saved('owner', 'shared');
      let failWrites = false;
      const live = new SessionArtifactStore({
        sessionId: 'owner',
        workspaceCwd: workspace,
        runtimeBaseDir: workspace,
        persistence: {
          ...persistence,
          recordEvent: async () => {
            if (failWrites) throw new Error('disk full');
          },
        },
      });
      await live.restore(snapshot('owner', [page]));
      await retainArtifactSnapshot(page, workspace, 'fork');
      await live.remove(page.id);
      failWrites = true;
      await expect(
        live.upsertMany([page], { strict: true, trustedPublisher: true }),
      ).rejects.toThrow('disk full');
      expect((await live.list()).artifacts).toEqual([]);
      expect(
        await fs.readdir(
          path.join(path.dirname(fileURLToPath(page.url)), 'references'),
        ),
      ).toEqual([createHash('sha256').update('fork').digest('hex')]);
      await deleteArtifactSnapshot(page, workspace, 'fork');
      await expect(
        fs.stat(path.dirname(fileURLToPath(page.url))),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.each(['id', 'title'])(
      'preserves history skipped due to %s through partial restore and later rollback',
      async (invalidField) => {
        const first = await saved('owner', 'first');
        const second = await saved('owner', 'second');
        const live = new SessionArtifactStore({
          sessionId: 'owner',
          workspaceCwd: workspace,
          runtimeBaseDir: workspace,
          persistence: {
            ...persistence,
            recordEvent: async () => {
              throw new Error('disk full');
            },
          },
        });
        await live.restore(snapshot('owner', [first, second]));
        await expect(
          live.restore(
            snapshot('owner', [
              invalidField === 'id'
                ? { ...first, id: 'abcdef1234567890' }
                : { ...first, title: '' },
              second,
            ]),
          ),
        ).resolves.toContain(
          invalidField === 'id'
            ? 'skipped artifact with mismatched id abcdef1234567890'
            : 'skipped artifact restore: title is required',
        );
        expect((await live.list()).artifacts.map((page) => page.id)).toEqual([
          second.id,
        ]);
        await expect(readArtifactSnapshot(first, workspace)).resolves.toBe(
          'first',
        );
        await expect(
          live.upsertMany([first], { strict: true, trustedPublisher: true }),
        ).rejects.toThrow('disk full');
        await expect(readArtifactSnapshot(first, workspace)).resolves.toBe(
          'first',
        );
        await expect(readArtifactSnapshot(second, workspace)).resolves.toBe(
          'second',
        );
      },
    );

    it('preserves pending durable history dropped from a later successful batch', async () => {
      const first = await saved('owner', 'first');
      const second = await saved('owner', 'second');
      const third = await saved('owner', 'third');
      let failWrites = true;
      const live = new SessionArtifactStore({
        sessionId: 'owner',
        workspaceCwd: workspace,
        runtimeBaseDir: workspace,
        maxArtifacts: 1,
        persistence: {
          ...persistence,
          recordEvent: async () => {
            if (failWrites) throw new Error('disk full');
          },
        },
      });
      await live.restore(snapshot('owner', [first, second]));
      failWrites = false;
      const result = await live.upsertMany([third, first], {
        trustedPublisher: true,
      });
      expect(result.warnings).toContain(
        'dropped 1 newly created artifacts because the store is full',
      );
      expect((await live.list()).artifacts.map((page) => page.id)).toEqual([
        third.id,
      ]);
      await expect(readArtifactSnapshot(first, workspace)).resolves.toBe(
        'first',
      );
      await expect(
        readArtifactSnapshot(second, workspace),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readArtifactSnapshot(third, workspace)).resolves.toBe(
        'third',
      );
    });

    it('reclaims discarded rewind history only after a complete restore', async () => {
      const first = await saved('owner', 'first');
      const second = await saved('owner', 'second');
      const live = store('owner');
      await live.restore(snapshot('owner', [first, second]));
      await live.restore(snapshot('owner', [{ ...second, id: 'invalid-id' }]));
      expect((await live.list()).artifacts).toHaveLength(2);
      await expect(readArtifactSnapshot(first, workspace)).resolves.toBe(
        'first',
      );
      await live.restore(snapshot('owner', [second]));
      await expect(readArtifactSnapshot(first, workspace)).rejects.toThrow();
      await expect(readArtifactSnapshot(second, workspace)).resolves.toBe(
        'second',
      );
    });

    it('uses the runtime captured before the ambient environment changes', async () => {
      const page = await saved('owner', 'secondary');
      const live = store('owner');
      await live.restore(snapshot('owner', [page]));
      vi.stubEnv('QWEN_RUNTIME_DIR', path.join(workspace, 'primary'));
      try {
        await live.remove(page.id);
        await expect(readArtifactSnapshot(page, workspace)).rejects.toThrow();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps the restored record when snapshot retain bookkeeping fails', async () => {
      const page = await saved('owner', 'original');
      const references = path.join(
        workspace,
        'artifacts',
        'snapshots',
        page.managedId.replace('preview-', ''),
        'references',
      );
      await fs.rm(references, { recursive: true });
      await fs.writeFile(references, 'not a directory');

      const restored = store('owner');
      const warnings = await restored.restore(snapshot('owner', [page]));

      expect(warnings).toEqual([
        expect.stringContaining(
          `restored artifact ${page.id} without retaining its snapshot`,
        ),
      ]);
      await expect(restored.list()).resolves.toMatchObject({
        artifacts: [expect.objectContaining({ id: page.id })],
      });
      await expect(readArtifactSnapshot(page, workspace)).resolves.toBe(
        'original',
      );
    });
  });

  it('does not trust persisted published file urls during restore', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-restore-published-file',
      workspaceCwd: workspace,
    });
    const live = await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live' },
    ]);
    const liveId = live.changes[0]!.artifactId;

    const warnings = await store.restore({
      v: 2,
      sessionId: 's11-restore-published-file',
      sequence: 8,
      artifacts: [
        {
          id: 'tampered-published-file',
          kind: 'link',
          storage: 'published',
          source: 'client',
          status: 'available',
          title: 'Tampered',
          url: 'file:///tmp/secret.html',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-07-04T00:00:00.000Z',
          updatedAt: '2026-07-04T00:00:00.000Z',
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual([
      'artifact snapshot restore failed; kept existing live artifacts',
    ]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: liveId,
          title: 'Live',
        },
      ],
    });
  });

  it('quietly drops legacy Artifact local published pages during restore', async () => {
    const sessionId = 's11-restore-legacy-local-published';
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const live = await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live' },
    ]);
    const expired = persistedLocalPublishedPage(
      sessionId,
      'a582c3d4-1111-4111-8111-111111111111',
    );

    try {
      const warnings = await store.restore({
        v: 2,
        sessionId,
        sequence: 4,
        artifacts: [expired],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      });

      expect(warnings).toEqual([]);
      expect(
        stderr.mock.calls.map((call) => String(call[0])).join(''),
      ).toContain('action=legacy_local_published_dropped');
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [],
      });
      expect(live.changes[0]?.artifactId).toBeDefined();
    } finally {
      stderr.mockRestore();
    }
  });

  it('restores workspace and snapshot records beside an expired local published page', async () => {
    const sessionId = 's11-restore-mixed-legacy-local-published';
    await fs.mkdir(path.join(workspace, 'video', 'out'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'video/out/narration.md'), 'hello');
    const snapshotUuid = 'c93b4bad-1e90-4f17-b8ef-2ccc89d5a97b';
    const snapshot = await writePersistedSnapshot(
      sessionId,
      workspace,
      snapshotUuid,
    );
    const workspaceArtifact = persistedWorkspaceFile(
      sessionId,
      'video/out/narration.md',
    );
    const expired = persistedLocalPublishedPage(
      sessionId,
      'a582c3d4-2222-4222-8222-222222222222',
    );
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: workspace,
    });

    const warnings = await store.restore({
      v: 2,
      sessionId,
      sequence: 4,
      artifacts: [workspaceArtifact, expired, snapshot],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual([]);
    expect(store.consumeLegacyOnlyRestore()).toBe(false);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({
          id: workspaceArtifact.id,
          storage: 'workspace',
          restoreState: 'restored',
        }),
        expect.objectContaining({
          id: snapshot.id,
          storage: 'published',
          restoreState: 'restored',
        }),
      ],
    });
  });

  it('replays the issue journal shape without a skipped restore warning', async () => {
    const sessionId = '4bd06992-56ab-4901-85b9-f6a9d9f4ec42';
    await fs.mkdir(path.join(workspace, 'video', 'out'), { recursive: true });
    for (const relative of [
      'video/out/live_dashboard_intro.srt',
      'video/out/narration.md',
    ]) {
      await fs.writeFile(path.join(workspace, relative), 'fixture');
    }
    const snapshotUuid = 'c93b4bad-1e90-4f17-b8ef-2ccc89d5a97b';
    const snapshot = await writePersistedSnapshot(
      sessionId,
      workspace,
      snapshotUuid,
    );
    const workspaceArtifacts = [
      persistedWorkspaceFile(sessionId, 'video/out/live_dashboard_intro.srt'),
      persistedWorkspaceFile(sessionId, 'video/out/narration.md'),
    ];
    const expired = persistedLocalPublishedPage(
      sessionId,
      'a582c3d4-3333-4333-8333-333333333333',
    );
    const rebuilt = rebuildSessionArtifactSnapshot(
      [
        ...workspaceArtifacts.map((artifact, index) =>
          artifactCreatedEvent(sessionId, index + 1, artifact),
        ),
        artifactCreatedEvent(sessionId, 4, expired, snapshot),
      ],
      sessionId,
    )!;

    expect(rebuilt.artifacts).toHaveLength(4);
    expect(
      rebuilt.artifacts.filter((artifact) =>
        artifact.url?.startsWith('file:///root/.qwen/artifacts/'),
      ),
    ).toHaveLength(1);

    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: workspace,
    });
    const warnings = await store.restore(rebuilt);

    expect(warnings).toEqual([]);
    expect(store.consumeLegacyOnlyRestore()).toBe(false);
    const listed = await store.list();
    expect(listed.warnings).toBeUndefined();
    expect(listed.artifacts).toHaveLength(3);
    expect(listed.artifacts.map((artifact) => artifact.id).sort()).toEqual(
      [...workspaceArtifacts, snapshot].map((artifact) => artifact.id).sort(),
    );
  });

  it('quietly drops expired local published marker artifacts', async () => {
    const sessionId = 's11-restore-legacy-local-published-marker';
    const expired = persistedLocalPublishedPage(
      sessionId,
      'a582c3d4-4444-4444-8444-444444444444',
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });

    try {
      const warnings = await store.restore({
        v: 2,
        sessionId,
        sequence: 5,
        artifacts: [],
        tombstonedIds: [expired.id],
        stickyEphemeralIds: [],
        markerArtifacts: [expired],
        warnings: [],
      });

      expect(warnings).toEqual([]);
      expect(
        stderr.mock.calls.map((call) => String(call[0])).join(''),
      ).toContain('action=legacy_local_published_dropped');
      await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
    } finally {
      stderr.mockRestore();
    }
  });

  it('clears a tombstone when a local published page is re-created', async () => {
    const sessionId = 's11-republish-clears-local-published-tombstone';
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    const expired = persistedLocalPublishedPage(
      sessionId,
      'a582c3d4-5555-4555-8555-555555555555',
    );
    await store.restore({
      v: 2,
      sessionId,
      sequence: 5,
      artifacts: [],
      tombstonedIds: [expired.id],
      stickyEphemeralIds: [],
      markerArtifacts: [expired],
      warnings: [],
    });

    await store.upsertMany(
      [
        {
          kind: 'html',
          title: 'Local published page',
          storage: 'published',
          source: 'tool',
          toolName: 'artifact',
          managedId: expired.managedId,
          url: expired.url,
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    await expect(store.recordSnapshot()).resolves.toEqual([]);

    const payload = snapshots.at(-1);
    expect(payload?.tombstonedIds).not.toContain(expired.id);
    expect(
      (payload?.markerArtifacts ?? []).filter((artifact) =>
        artifact.url?.startsWith('file:'),
      ),
    ).toEqual([]);
  });

  it('keeps a live local published page across rewind restore', async () => {
    const sessionId = 's11-rewind-keeps-live-local-published';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      const url = pathToFileURL(path.join(outside, 'page.html')).href;
      await fs.writeFile(path.join(outside, 'page.html'), '<html>ok</html>');
      const created = await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local published page',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId: 'a582c3d4-6666-4666-8666-666666666666',
            url,
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      const pageId = created.changes[0]!.artifactId;
      stderr.mockClear();

      const warnings = await store.restore(
        {
          v: 2,
          sessionId,
          sequence: 2,
          artifacts: [
            persistedLocalPublishedPage(
              sessionId,
              'a582c3d4-6666-4666-8666-666666666666',
            ),
            persistedLocalPublishedPage(
              sessionId,
              'a582c3d4-6666-4666-8666-666666666667',
            ),
          ],
          tombstonedIds: [],
          stickyEphemeralIds: [],
          warnings: [],
        },
        { preserveLiveEphemeral: true },
      );

      expect(warnings).toEqual([]);
      const otherId = stableSessionArtifactId(
        sessionId,
        'managed:a582c3d4-6666-4666-8666-666666666667',
      );
      expect(
        stderr.mock.calls.map((call) => String(call[0])).join(''),
      ).not.toContain(
        `action=legacy_local_published_dropped artifactId=${pageId}`,
      );
      expect(
        stderr.mock.calls.map((call) => String(call[0])).join(''),
      ).toContain(
        `action=legacy_local_published_dropped artifactId=${otherId}`,
      );
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            id: pageId,
            retention: 'ephemeral',
            url,
          }),
        ],
      });
    } finally {
      stderr.mockRestore();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('still rolls back a forged-id Artifact-shaped local published page', async () => {
    const sessionId = 's11-restore-forged-id-local-published';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const live = await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live' },
    ]);
    const liveId = live.changes[0]!.artifactId;
    const forged = {
      ...persistedLocalPublishedPage(
        sessionId,
        'a582c3d4-7777-4777-8777-777777777777',
      ),
      id: 'tampered-published-file',
    };

    const warnings = await store.restore({
      v: 2,
      sessionId,
      sequence: 8,
      artifacts: [forged],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual([
      'artifact snapshot restore failed; kept existing live artifacts',
    ]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ id: liveId, title: 'Live' }],
    });
  });

  it('still rolls back when a legacy local page is mixed with a forged file url', async () => {
    const sessionId = 's11-restore-mixed-legacy-and-forged-file';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const live = await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live' },
    ]);
    const liveId = live.changes[0]!.artifactId;
    const expired = persistedLocalPublishedPage(
      sessionId,
      'a582c3d4-8888-4888-8888-888888888888',
    );

    const warnings = await store.restore({
      v: 2,
      sessionId,
      sequence: 4,
      artifacts: [
        expired,
        {
          id: 'tampered-published-file',
          kind: 'link',
          storage: 'published',
          source: 'client',
          status: 'available',
          title: 'Tampered',
          url: 'file:///tmp/secret.html',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-07-04T00:00:00.000Z',
          updatedAt: '2026-07-04T00:00:00.000Z',
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual([
      'artifact snapshot restore failed; kept existing live artifacts',
    ]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ id: liveId, title: 'Live' }],
    });
  });

  it('does not let a later upsert promote a local published page back to restorable', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-no-promote-local-published',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const url = pathToFileURL(path.join(outside, 'page.html')).href;
      await fs.writeFile(path.join(outside, 'page.html'), '<html>ok</html>');
      const managedId = 'a582c3d4-9999-4999-8999-999999999999';
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local published page',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url,
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      events.length = 0;

      await store.upsertMany(
        [{ managedId, title: 'keep', retention: 'restorable' }],
        { strict: true },
      );

      expect(events).toEqual([]);
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            storage: 'published',
            retention: 'ephemeral',
            url,
          }),
        ],
      });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('does not journal a published file url after a failed workspace persist', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    let failNext = true;
    const store = new SessionArtifactStore({
      sessionId: 's11-no-journal-after-persist-fail',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          if (failNext) {
            failNext = false;
            throw new Error('disk full');
          }
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    const artifactPath = path.join(workspace, 'reports/dashboard.html');
    await fs.writeFile(artifactPath, 'hello');

    await store.upsertMany([
      { title: 'Draft', workspacePath: 'reports/dashboard.html' },
    ]);
    await store.upsertMany(
      [
        {
          kind: 'html',
          title: 'Published dashboard',
          storage: 'published',
          source: 'tool',
          toolName: 'artifact',
          managedId: managedIdForWorkspacePath('reports/dashboard.html'),
          url: pathToFileURL(artifactPath).href,
        },
      ],
      { strict: true, trustedPublisher: true },
    );

    expect(
      events.flatMap((payload) =>
        payload.changes
          .map((change) => change.artifact?.url)
          .filter((url): url is string => url?.startsWith('file:') === true),
      ),
    ).toEqual([]);
  });

  it('quietly drops an upgraded write_file local published page during restore', async () => {
    const sessionId = 's11-restore-upgraded-write-file-local-published';
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'reports/dashboard.html'), 'hello');
    const snapshotUuid = 'c93b4bad-1e90-4f17-b8ef-2ccc89d5a97b';
    const snapshot = await writePersistedSnapshot(
      sessionId,
      workspace,
      snapshotUuid,
    );
    const workspaceArtifact = persistedWorkspaceFile(
      sessionId,
      'reports/dashboard.html',
    );
    const expired = persistedLocalPublishedPage(
      sessionId,
      managedIdForWorkspacePath('reports/dashboard.html'),
      { source: 'tool', toolName: 'write_file' },
    );
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: workspace,
    });

    try {
      const warnings = await store.restore({
        v: 2,
        sessionId,
        sequence: 4,
        artifacts: [workspaceArtifact, expired, snapshot],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      });

      expect(warnings).toEqual([]);
      expect(
        stderr.mock.calls.map((call) => String(call[0])).join(''),
      ).toContain('action=legacy_local_published_dropped');
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            id: workspaceArtifact.id,
            storage: 'workspace',
          }),
          expect.objectContaining({
            id: snapshot.id,
            storage: 'published',
          }),
        ],
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it('clears a tombstone when a workspace record is upgraded to a local published page', async () => {
    const sessionId = 's11-upgrade-clears-local-published-tombstone';
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    const artifactPath = path.join(workspace, 'reports/dashboard.html');
    await fs.writeFile(artifactPath, 'hello');
    const managedId = managedIdForWorkspacePath('reports/dashboard.html');
    const pageId = stableSessionArtifactId(sessionId, `managed:${managedId}`);

    await store.restore({
      v: 2,
      sessionId,
      sequence: 5,
      artifacts: [],
      tombstonedIds: [pageId],
      stickyEphemeralIds: [],
      markerArtifacts: [
        persistedLocalPublishedPage(sessionId, managedId, {
          source: 'tool',
          toolName: 'write_file',
        }),
      ],
      warnings: [],
    });

    await store.upsertMany([
      { title: 'Draft', workspacePath: 'reports/dashboard.html' },
    ]);
    await store.upsertMany(
      [
        {
          kind: 'html',
          title: 'Published dashboard',
          storage: 'published',
          source: 'tool',
          toolName: 'artifact',
          managedId,
          url: pathToFileURL(artifactPath).href,
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    await expect(store.recordSnapshot()).resolves.toEqual([]);

    const payload = snapshots.at(-1);
    expect(payload?.tombstonedIds).not.toContain(pageId);
    expect(
      (payload?.markerArtifacts ?? []).filter((artifact) =>
        artifact.url?.startsWith('file:'),
      ),
    ).toEqual([]);
  });

  it('does not unpin a hosted page when republishing the same path locally', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-no-unpin-hosted-to-local',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const managedId = managedIdForWorkspacePath('report.html');
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Hosted report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url: 'https://cdn.example.com/pages/report.html',
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      events.length = 0;

      const url = pathToFileURL(path.join(outside, 'report.html')).href;
      await fs.writeFile(path.join(outside, 'report.html'), '<html>ok</html>');
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url,
          },
        ],
        { strict: true, trustedPublisher: true },
      );

      expect(
        events.flatMap((payload) =>
          payload.changes.filter(
            (change) => change.reason === 'unpin_to_ephemeral',
          ),
        ),
      ).toEqual([]);
      await expect(store.recordSnapshot()).resolves.toEqual([]);
      expect(
        (snapshots.at(-1)?.markerArtifacts ?? []).filter((artifact) =>
          artifact.url?.startsWith('file:'),
        ),
      ).toEqual([]);

      events.length = 0;
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Hosted report v2',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url: 'https://cdn.example.com/pages/report-v2.html',
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            retention: 'restorable',
            url: 'https://cdn.example.com/pages/report-v2.html',
          }),
        ],
      });
      expect(
        events.flatMap((payload) =>
          payload.changes.map((change) => change.artifact?.url),
        ),
      ).toContain('https://cdn.example.com/pages/report-v2.html');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('lets a later https publish of the same identity stay restorable', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-https-after-local-stays-restorable',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const managedId = managedIdForWorkspacePath('report.html');
      const url = pathToFileURL(path.join(outside, 'report.html')).href;
      await fs.writeFile(path.join(outside, 'report.html'), '<html>ok</html>');
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url,
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      events.length = 0;

      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Hosted report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url: 'https://cdn.example.com/pages/report.html',
          },
        ],
        { strict: true, trustedPublisher: true },
      );

      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            retention: 'restorable',
            url: 'https://cdn.example.com/pages/report.html',
          }),
        ],
      });
      expect(
        events.flatMap((payload) =>
          payload.changes.map((change) => change.artifact?.url),
        ),
      ).toContain('https://cdn.example.com/pages/report.html');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('does not journal a published file url when removing an upgraded page', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const sessionId = 's11-no-journal-remove-upgraded-page';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    await fs.mkdir(path.join(workspace, 'reports'), { recursive: true });
    const artifactPath = path.join(workspace, 'reports/dashboard.html');
    await fs.writeFile(artifactPath, 'hello');
    const managedId = managedIdForWorkspacePath('reports/dashboard.html');

    await store.upsertMany([
      { title: 'Draft', workspacePath: 'reports/dashboard.html' },
    ]);
    const published = await store.upsertMany(
      [
        {
          kind: 'html',
          title: 'Published dashboard',
          storage: 'published',
          source: 'tool',
          toolName: 'artifact',
          managedId,
          url: pathToFileURL(artifactPath).href,
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    const publishedId = published.changes[0]!.artifactId;
    await store.remove(publishedId);
    await expect(store.recordSnapshot()).resolves.toEqual([]);

    expect(
      events.flatMap((payload) =>
        payload.changes
          .map((change) => change.artifact?.url)
          .filter((url): url is string => url?.startsWith('file:') === true),
      ),
    ).toEqual([]);
    expect(
      (snapshots.at(-1)?.markerArtifacts ?? []).filter((artifact) =>
        artifact.url?.startsWith('file:'),
      ),
    ).toEqual([]);

    const snapshot = snapshots.at(-1)!;
    const restored = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    await expect(
      restored.restore({
        v: snapshot.v,
        sessionId: snapshot.sessionId,
        sequence: snapshot.sequence,
        artifacts: snapshot.artifacts,
        tombstonedIds: snapshot.tombstonedIds ?? [],
        stickyEphemeralIds: snapshot.stickyEphemeralIds ?? [],
        markerArtifacts: snapshot.markerArtifacts,
        warnings: [],
      }),
    ).resolves.toEqual([]);
  });

  it('does not log a committed drop when restore rolls back', async () => {
    const sessionId = 's11-rollback-does-not-log-committed-drop';
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const managedId = 'a582c3d4-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const url = pathToFileURL(path.join(outside, 'page.html')).href;
      await fs.writeFile(path.join(outside, 'page.html'), '<html>ok</html>');
      const created = await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local published page',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url,
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      const pageId = created.changes[0]!.artifactId;

      const warnings = await store.restore(
        {
          v: 2,
          sessionId,
          sequence: 4,
          artifacts: [
            persistedLocalPublishedPage(sessionId, managedId),
            {
              id: 'tampered-published-file',
              kind: 'link',
              storage: 'published',
              source: 'client',
              status: 'available',
              title: 'Tampered',
              url: 'file:///tmp/secret.html',
              retention: 'restorable',
              clientRetained: false,
              createdAt: '2026-07-04T00:00:00.000Z',
              updatedAt: '2026-07-04T00:00:00.000Z',
            },
          ],
          tombstonedIds: [],
          stickyEphemeralIds: [],
          warnings: [],
        },
        { preserveLiveEphemeral: true },
      );

      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(warnings).toEqual([
        'artifact snapshot restore failed; kept existing live artifacts',
      ]);
      expect(logged).not.toContain('action=legacy_local_published_dropped');
      expect(logged).toContain(
        'action=legacy_local_published_drop_rolled_back',
      );
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            id: pageId,
            retention: 'ephemeral',
            url,
          }),
        ],
      });
    } finally {
      stderr.mockRestore();
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('tombstones a hosted page deleted after it is republished locally', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const sessionId = 's11-tombstone-hosted-after-local';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const managedId = managedIdForWorkspacePath('report.html');
      const created = await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Hosted report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url: 'https://cdn.example.com/pages/report.html',
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      const pageId = created.changes[0]!.artifactId;
      const url = pathToFileURL(path.join(outside, 'report.html')).href;
      await fs.writeFile(path.join(outside, 'report.html'), '<html>ok</html>');
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url,
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      await store.remove(pageId);

      expect(
        events.flatMap((payload) =>
          payload.changes
            .map((change) => change.artifact?.url)
            .filter((url) => url?.startsWith('file:')),
        ),
      ).toEqual([]);

      const rebuilt = rebuildSessionArtifactSnapshot(
        events.map((systemPayload) => ({
          type: 'system' as const,
          subtype: 'session_artifact_event' as const,
          systemPayload,
        })),
        sessionId,
      )!;
      const restored = new SessionArtifactStore({
        sessionId,
        workspaceCwd: workspace,
      });
      await expect(restored.restore(rebuilt)).resolves.toEqual([]);
      await expect(restored.list()).resolves.toMatchObject({ artifacts: [] });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('keeps the live local page when rewind rebuilds a superseded hosted record', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const sessionId = 's11-rewind-keeps-local-over-hosted';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const managedId = managedIdForWorkspacePath('report.html');
      const hostedUrl = 'https://cdn.example.com/pages/report.html';
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Hosted report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url: hostedUrl,
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      const url = pathToFileURL(path.join(outside, 'report.html')).href;
      await fs.writeFile(path.join(outside, 'report.html'), '<html>ok</html>');
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url,
          },
        ],
        { strict: true, trustedPublisher: true },
      );

      const rebuilt = rebuildSessionArtifactSnapshot(
        events.map((systemPayload) => ({
          type: 'system' as const,
          subtype: 'session_artifact_event' as const,
          systemPayload,
        })),
        sessionId,
      )!;
      const warnings = await store.restore(rebuilt, {
        preserveLiveEphemeral: true,
      });
      expect(warnings).toEqual([]);
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            title: 'Local report',
            url,
            retention: 'ephemeral',
          }),
        ],
      });
      expect(
        (await store.list()).artifacts.some((artifact) =>
          artifact.url?.startsWith('https://cdn.example.com/'),
        ),
      ).toBe(false);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('does not unpin when a journaled page is republished locally with explicit retention', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const sessionId = 's11-explicit-retention-local-republish';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const managedId = managedIdForWorkspacePath('report.html');
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Hosted report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            retention: 'restorable',
            url: 'https://cdn.example.com/pages/report.html',
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      const url = pathToFileURL(path.join(outside, 'report.html')).href;
      await fs.writeFile(path.join(outside, 'report.html'), '<html>ok</html>');
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Local report',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            retention: 'restorable',
            url,
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      await expect(store.recordSnapshot()).resolves.toEqual([]);

      expect(
        events.flatMap((payload) =>
          payload.changes.filter(
            (change) => change.reason === 'unpin_to_ephemeral',
          ),
        ),
      ).toEqual([]);
      const pageId = stableSessionArtifactId(sessionId, `managed:${managedId}`);
      expect(snapshots.at(-1)?.stickyEphemeralIds ?? []).not.toContain(pageId);

      events.length = 0;
      await store.upsertMany(
        [
          {
            kind: 'html',
            title: 'Hosted report again',
            storage: 'published',
            source: 'tool',
            toolName: 'artifact',
            managedId,
            url: 'https://cdn.example.com/pages/report-v2.html',
          },
        ],
        { strict: true, trustedPublisher: true },
      );
      await expect(store.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            retention: 'restorable',
            url: 'https://cdn.example.com/pages/report-v2.html',
          }),
        ],
      });
      expect(
        events.flatMap((payload) =>
          payload.changes.map((change) => change.artifact?.url),
        ),
      ).toContain('https://cdn.example.com/pages/report-v2.html');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('coerces a same-batch published file merge back to ephemeral', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId: 's11-batch-published-file-merge',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const managedId = managedIdForWorkspacePath('report.html');
      const fileUrl = pathToFileURL(path.join(outside, 'report.html')).href;
      await fs.writeFile(path.join(outside, 'report.html'), '<html>ok</html>');
      const publishedFile = {
        kind: 'html' as const,
        title: 'Local report',
        storage: 'published' as const,
        source: 'tool' as const,
        toolName: 'artifact',
        managedId,
        url: fileUrl,
      };
      const hosted = {
        kind: 'html' as const,
        title: 'Hosted report',
        storage: 'published' as const,
        source: 'tool' as const,
        toolName: 'artifact',
        managedId,
        url: 'https://cdn.example.com/pages/report.html',
      };

      const fileFirst = await store.upsertMany([publishedFile, hosted], {
        strict: true,
        trustedPublisher: true,
      });
      expect(fileFirst.changes).toEqual([
        expect.objectContaining({
          artifact: expect.objectContaining({
            retention: 'ephemeral',
            url: fileUrl,
          }),
        }),
      ]);

      const upgrade = new SessionArtifactStore({
        sessionId: 's11-batch-managed-published-upgrade',
        workspaceCwd: workspace,
        persistence: {
          recordEvent: async (payload) => {
            events.push(payload);
          },
          recordSnapshot: async (payload) => {
            snapshots.push(payload);
          },
        },
      });
      const upgraded = await upgrade.upsertMany(
        [
          {
            title: 'Managed report',
            storage: 'managed',
            managedId,
            retention: 'restorable',
          },
          publishedFile,
        ],
        { strict: true, trustedPublisher: true },
      );
      expect(upgraded.changes.at(-1)?.artifact).toMatchObject({
        storage: 'published',
        retention: 'ephemeral',
        url: fileUrl,
      });
      await expect(store.recordSnapshot()).resolves.toEqual([]);
      await expect(upgrade.recordSnapshot()).resolves.toEqual([]);
      expect(
        events.flatMap((payload) =>
          payload.changes
            .map((change) => change.artifact?.url)
            .filter((url): url is string => url?.startsWith('file:') === true),
        ),
      ).toEqual([]);
      expect(
        snapshots.flatMap((payload) =>
          (payload.markerArtifacts ?? [])
            .map((artifact) => artifact.url)
            .filter((url) => url?.startsWith('file:')),
        ),
      ).toEqual([]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('clears a sticky ephemeral override after a later durable publish', async () => {
    const store = new SessionArtifactStore({
      sessionId: 's11-clear-sticky-after-durable-publish',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });
    const managedId = 'a582c3d4-cccc-4ccc-8ccc-cccccccccccc';
    const published = {
      kind: 'html' as const,
      title: 'Hosted report',
      storage: 'published' as const,
      source: 'tool' as const,
      toolName: 'artifact',
      managedId,
    };
    await store.upsertMany(
      [
        {
          ...published,
          retention: 'restorable',
          url: 'https://cdn.example.com/pages/report.html',
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    await store.upsertMany(
      [
        {
          ...published,
          retention: 'ephemeral',
          url: 'https://cdn.example.com/pages/report.html',
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    await store.upsertMany(
      [
        {
          ...published,
          retention: 'restorable',
          url: 'https://cdn.example.com/pages/report-v2.html',
        },
      ],
      { strict: true, trustedPublisher: true },
    );
    await store.upsertMany(
      [
        {
          ...published,
          url: 'https://cdn.example.com/pages/report-v3.html',
        },
      ],
      { strict: true, trustedPublisher: true },
    );

    const listed = await store.list();
    expect(listed.artifacts[0]).toMatchObject({
      retention: 'restorable',
      url: 'https://cdn.example.com/pages/report-v3.html',
    });
    expect(listed.artifacts[0]?.persistenceWarning).not.toBe(
      'sticky_override_active',
    );
  });

  it('keeps a sticky unpin when the page is recreated and removed', async () => {
    const sessionId = 's11-sticky-survives-recreate';
    const snapshots: SessionArtifactSnapshotRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          snapshots.push(payload);
        },
      },
    });
    const managedId = 'a582c3d4-eeee-4eee-8eee-eeeeeeeeeeee';
    const url = 'https://cdn.example.com/pages/sticky-recreate.html';
    const published = {
      kind: 'html' as const,
      storage: 'published' as const,
      source: 'tool' as const,
      toolName: 'artifact',
      managedId,
      url,
    };
    const created = await store.upsertMany(
      [{ ...published, title: 'Hosted report', retention: 'restorable' }],
      { strict: true, trustedPublisher: true },
    );
    const pageId = created.changes[0]!.artifactId;
    await store.upsertMany(
      [{ ...published, title: 'Hosted report', retention: 'ephemeral' }],
      { strict: true, trustedPublisher: true },
    );
    await expect(store.recordSnapshot()).resolves.toEqual([]);
    expect(snapshots.at(-1)?.stickyEphemeralIds).toContain(pageId);

    const again: SessionArtifactSnapshotRecordPayload[] = [];
    const restored = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async (payload) => {
          again.push(payload);
        },
      },
    });
    const recorded = snapshots.at(-1)!;
    await restored.restore({
      ...recorded,
      tombstonedIds: recorded.tombstonedIds ?? [],
      stickyEphemeralIds: recorded.stickyEphemeralIds ?? [],
      warnings: [],
    });
    await restored.upsertMany(
      [{ ...published, title: 'Hosted report renamed' }],
      { strict: true, trustedPublisher: true },
    );
    await restored.remove(pageId);
    await expect(restored.recordSnapshot()).resolves.toEqual([]);
    expect(again.at(-1)?.stickyEphemeralIds).toContain(pageId);
  });

  it('rolls back a forged non-html published file whose id matches its identity', async () => {
    const sessionId = 's11-restore-forged-link-matching-id';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const live = await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live' },
    ]);
    const liveId = live.changes[0]!.artifactId;
    const managedId = 'a582c3d4-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const warnings = await store.restore({
      v: 2,
      sessionId,
      sequence: 4,
      artifacts: [
        {
          id: stableSessionArtifactId(sessionId, `managed:${managedId}`),
          kind: 'link',
          storage: 'published',
          source: 'client',
          status: 'available',
          title: 'Tampered',
          managedId,
          url: 'file:///tmp/secret.html',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-07-04T00:00:00.000Z',
          updatedAt: '2026-07-04T00:00:00.000Z',
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual([
      'artifact snapshot restore failed; kept existing live artifacts',
    ]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [{ id: liveId, title: 'Live' }],
    });
  });

  it('logs a rolled-back drop when restore hits a completeness warning', async () => {
    const sessionId = 's11-completeness-rollback-logs-drop';
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    await store.upsertMany([
      { title: 'Live', url: 'https://example.com/live' },
    ]);
    const kept = {
      id: stableSessionArtifactId(sessionId, 'url:https://example.com/kept'),
      kind: 'link' as const,
      storage: 'external_url' as const,
      source: 'tool' as const,
      status: 'available' as const,
      title: 'Kept',
      url: 'https://example.com/kept',
      retention: 'restorable' as const,
      clientRetained: false,
      createdAt: '2026-09-17T16:53:00.000Z',
      updatedAt: '2026-09-17T16:53:00.000Z',
      persistedAt: '2026-09-17T16:53:00.000Z',
    };

    try {
      const warnings = await store.restore({
        v: 2,
        sessionId,
        sequence: 4,
        artifacts: [
          persistedLocalPublishedPage(
            sessionId,
            'a582c3d4-dddd-4ddd-8ddd-dddddddddddd',
          ),
          kept,
        ],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: ['skipped artifact restore: title is required'],
      });
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');

      expect(warnings).toContain(
        'artifact snapshot restore partially failed; kept existing live artifacts',
      );
      expect(logged).toContain(
        'action=legacy_local_published_drop_rolled_back',
      );
      expect(logged).not.toContain('action=legacy_local_published_dropped');
    } finally {
      stderr.mockRestore();
    }
  });

  it('marks a legacy-only restore on the store', async () => {
    const sessionId = 's11-legacy-only-restore-replay';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const warnings = await store.restore({
      v: 2,
      sessionId,
      sequence: 2,
      artifacts: [
        persistedLocalPublishedPage(
          sessionId,
          'a582c3d4-eeee-4eee-8eee-eeeeeeeeeeee',
        ),
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });

    expect(warnings).toEqual([]);
    expect(store.consumeLegacyOnlyRestore()).toBe(true);
    expect(store.consumeLegacyOnlyRestore()).toBe(false);
  });

  it('prunes over-limit restored artifacts and records eviction tombstones', async () => {
    const sourceEvents: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId: 's11-restore-prune',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          sourceEvents.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    await source.upsertMany(
      [
        { title: 'One', url: 'https://example.com/one' },
        { title: 'Two', url: 'https://example.com/two' },
      ],
      { strict: true },
    );
    const prunedEvents: SessionArtifactEventRecordPayload[] = [];
    const restored = new SessionArtifactStore({
      sessionId: 's11-restore-prune',
      workspaceCwd: workspace,
      maxArtifacts: 1,
      persistence: {
        recordEvent: async (payload) => {
          prunedEvents.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const snapshot: RebuiltSessionArtifactSnapshot = {
      v: 2,
      sessionId: 's11-restore-prune',
      sequence: 1,
      artifacts: sourceEvents[0]!.changes.map((change) => change.artifact!),
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    };

    await expect(restored.restore(snapshot)).resolves.toContain(
      'restored artifact list pruned to live limit',
    );

    await expect(restored.list()).resolves.toMatchObject({
      artifacts: [{ title: 'Two' }],
    });
    expect(prunedEvents[0]?.changes).toContainEqual(
      expect.objectContaining({
        action: 'removed',
        artifactId: sourceEvents[0]?.changes[0]?.artifactId,
        reason: 'eviction',
      }),
    );
  });

  it('downgrades legacy pinned content refs to metadata-only restore', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const source = new SessionArtifactStore({
      sessionId: 's11-restore-legacy-pinned',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
    const created = await source.upsertMany(
      [{ title: 'Legacy pinned', url: 'https://example.com/legacy-pinned' }],
      { strict: true },
    );
    const artifactId = created.changes[0]!.artifactId;
    const persisted = {
      ...events[0]!.changes[0]!.artifact!,
      retention: 'pinned' as const,
      contentRef: {
        kind: 'managed_copy' as const,
        contentId: `${'e'.repeat(64)}-${'f'.repeat(16)}`,
        sha256: 'e'.repeat(64),
        sizeBytes: 12,
        createdAt: '2026-07-04T00:00:00.000Z',
      },
      expiresAt: '2026-08-01T00:00:00.000Z',
    };
    const snapshot: RebuiltSessionArtifactSnapshot = {
      v: 2,
      sessionId: 's11-restore-legacy-pinned',
      sequence: 2,
      artifacts: [persisted],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    };
    const restored = new SessionArtifactStore({
      sessionId: 's11-restore-legacy-pinned',
      workspaceCwd: workspace,
    });

    await expect(restored.restore(snapshot)).resolves.toEqual([
      `pinned artifact ${artifactId} downgraded to restorable; runtime does not support pinned retention`,
    ]);

    await expect(restored.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({
          id: artifactId,
          retention: 'restorable',
          restoreState: 'restored',
          status: 'available',
        }),
      ],
    });
    const restoredArtifact = (await restored.list()).artifacts[0];
    expect(restoredArtifact).not.toHaveProperty('contentRef');
    expect(restoredArtifact).not.toHaveProperty('expiresAt');
  });

  it('restores workspace metadata near the user budget without replacing the persisted hash', async () => {
    const sessionId = 's11-restore-workspace-baseline';
    const workspacePath = 'baseline.txt';
    await fs.writeFile(path.join(workspace, workspacePath), 'HELLO');
    const persistedSha = createHash('sha256').update('hello').digest('hex');
    const metadata = {
      payload: 'x'.repeat(4096),
      'qwen.workspace.sha256': persistedSha,
      'qwen.workspace.mtimeMs': 0,
    };
    while (
      Buffer.byteLength(JSON.stringify({ payload: metadata.payload }), 'utf8') >
      4096
    ) {
      metadata.payload = metadata.payload.slice(0, -1);
    }
    const artifactId = stableSessionArtifactId(
      sessionId,
      `workspace:${workspacePath}`,
    );
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });

    await expect(
      store.restore({
        v: 2,
        sessionId,
        sequence: 1,
        artifacts: [
          {
            id: artifactId,
            kind: 'file',
            storage: 'workspace',
            source: 'tool',
            status: 'available',
            title: 'Baseline',
            workspacePath,
            sizeBytes: 5,
            metadata,
            retention: 'restorable',
            clientRetained: false,
            createdAt: '2026-07-04T00:00:00.000Z',
            updatedAt: '2026-07-04T00:00:00.000Z',
          },
        ],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      }),
    ).resolves.toEqual([]);

    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        {
          id: artifactId,
          status: 'changed',
          metadata: {
            payload: metadata.payload,
            'qwen.workspace.sha256': persistedSha,
            'qwen.workspace.mtimeMs': 0,
          },
        },
      ],
    });
  });
});

describe('SessionArtifactStore workspace auto-record lifecycle', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifacts-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(workspace, { recursive: true, force: true });
  });

  const sha256 = (content: string) =>
    createHash('sha256').update(content).digest('hex');

  function createStore(sessionId: string) {
    return new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async () => {},
        recordSnapshot: async () => {},
      },
    });
  }

  async function writeWorkspaceFile(workspacePath: string, content: string) {
    const filePath = path.join(workspace, workspacePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
  }

  function fileWrite(
    workspacePath: string,
    toolName: string,
    toolCallId: string,
    extra: Partial<SessionArtifactInput> = {},
  ): SessionArtifactInput {
    return {
      title: path.basename(workspacePath),
      storage: 'workspace',
      workspacePath,
      source: 'tool',
      toolName,
      toolCallId,
      ...extra,
    };
  }

  it('drops an update-only write for an unknown file without inspecting it', async () => {
    const store = createStore('auto-record-update-only-unknown');
    await writeWorkspaceFile('src/index.ts', 'export {};\n');
    const lstat = vi.spyOn(fs, 'lstat');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    const result = await store.upsertMany([
      fileWrite('src/index.ts', 'edit', 'call-1', { updateOnly: true }),
    ]);

    expect(
      lstat.mock.calls.some(([entry]) => String(entry).endsWith('index.ts')),
    ).toBe(false);
    expect(result.changes).toEqual([]);
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('reason="unmatched workspace update"'),
    );
    await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
  });

  it('refreshes a recorded file through an update-only write', async () => {
    const store = createStore('auto-record-update-only-known');
    await writeWorkspaceFile('src/main.py', 'print(1)\n');
    const recorded = await store.upsertMany([
      fileWrite('src/main.py', 'record_artifact', 'record-1', {
        title: 'Main script',
      }),
    ]);
    const artifactId = recorded.changes[0]!.artifactId;

    await writeWorkspaceFile('src/main.py', 'print(2)\n');
    const result = await store.upsertMany([
      fileWrite('src/main.py', 'edit', 'edit-1', { updateOnly: true }),
    ]);

    expect(result.changes).toEqual([
      expect.objectContaining({
        action: 'updated',
        artifactId,
        artifact: expect.objectContaining({
          title: 'Main script',
          status: 'available',
          toolName: 'record_artifact',
          toolCallId: 'edit-1',
          metadata: expect.objectContaining({
            'qwen.workspace.sha256': sha256('print(2)\n'),
          }),
        }),
      }),
    ]);
  });

  it('keeps one artifact when write_file creates a file and edit changes it', async () => {
    const store = createStore('auto-record-write-then-edit');
    await writeWorkspaceFile('report.html', '<p>v1</p>');
    const created = await store.upsertMany([
      fileWrite('report.html', 'write_file', 'write-1'),
    ]);
    const artifactId = created.changes[0]!.artifactId;

    await writeWorkspaceFile('report.html', '<p>v2</p>');
    const edited = await store.upsertMany([
      fileWrite('report.html', 'edit', 'edit-1', { title: 'ignored.html' }),
    ]);

    expect(edited.changes).toEqual([
      expect.objectContaining({
        action: 'updated',
        artifactId,
        artifact: expect.objectContaining({
          title: 'report.html',
          toolName: 'write_file',
          toolCallId: 'edit-1',
          status: 'available',
          metadata: expect.objectContaining({
            'qwen.workspace.sha256': sha256('<p>v2</p>'),
          }),
        }),
      }),
    ]);
    await expect(
      store.upsertMany([fileWrite('report.html', 'edit', 'edit-1')]),
    ).resolves.toMatchObject({ changes: [] });
  });

  it('attributes a batched create and edit of one file to the edit', async () => {
    const store = createStore('auto-record-batched-write-then-edit');
    await writeWorkspaceFile('report.html', '<p>v2</p>');

    const result = await store.upsertMany([
      fileWrite('report.html', 'write_file', 'write-1'),
      fileWrite('report.html', 'edit', 'edit-1', { title: 'ignored.html' }),
    ]);

    expect(result.changes).toEqual([
      expect.objectContaining({
        action: 'created',
        artifact: expect.objectContaining({
          title: 'report.html',
          toolName: 'write_file',
          toolCallId: 'edit-1',
        }),
      }),
    ]);
  });

  it('serializes concurrent writes to one file into a single artifact', async () => {
    const store = createStore('auto-record-concurrent');
    await writeWorkspaceFile('orders.csv', 'id\n1\n');

    const [first, second] = await Promise.all([
      store.upsertMany([fileWrite('orders.csv', 'write_file', 'write-1')]),
      store.upsertMany([fileWrite('orders.csv', 'edit', 'edit-1')]),
    ]);

    expect(first.changes.map((change) => change.action)).toEqual(['created']);
    expect(second.changes.map((change) => change.action)).toEqual(['updated']);
    const listed = await store.list();
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0]).toMatchObject({
      toolCallId: 'edit-1',
      status: 'available',
    });
  });

  it.each([
    ['hook', { source: 'hook', hookEventName: 'PostToolUse' }],
    ['anonymous client', { source: 'client' }],
  ] as const)(
    're-baselines a %s artifact when an agent writes the file',
    async (_label, owner) => {
      const store = createStore(`auto-record-cross-source-${owner.source}`);
      await writeWorkspaceFile('data.json', '{"v":1}');
      const recorded = await store.upsertMany([
        {
          title: 'Dataset',
          workspacePath: 'data.json',
          toolName: 'write_file',
          metadata: { owner: 'original' },
          ...owner,
        },
      ]);
      const artifactId = recorded.changes[0]!.artifactId;

      await writeWorkspaceFile('data.json', '{"v":2}');
      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.now() + 6_000));
      const result = await store.upsertMany([
        fileWrite('data.json', 'edit', 'edit-1', {
          metadata: { owner: 'agent', note: 'from the edit' },
        }),
      ]);

      expect(result.changes).toEqual([
        expect.objectContaining({ action: 'updated', artifactId }),
      ]);
      vi.setSystemTime(new Date(Date.now() + 6_000));
      const [artifact] = (await store.list()).artifacts;
      expect(artifact).toMatchObject({
        title: 'Dataset',
        source: owner.source,
        status: 'available',
        toolCallId: 'edit-1',
        metadata: {
          owner: 'original',
          'qwen.workspace.sha256': sha256('{"v":2}'),
        },
      });
      expect(artifact?.metadata).not.toHaveProperty('note');
    },
  );

  it('syncs only the content of a client-owned artifact the agent edits', async () => {
    const store = createStore('auto-record-client-owned');
    await writeWorkspaceFile('upload/data.csv', 'a\n1\n');
    const recorded = await store.upsertMany([
      {
        title: 'Uploaded data',
        workspacePath: 'upload/data.csv',
        source: 'client',
        clientId: 'client-a',
        retention: 'ephemeral',
      },
    ]);
    const artifactId = recorded.changes[0]!.artifactId;

    await writeWorkspaceFile('upload/data.csv', 'a,b\n1,2\n');
    const edited = await store.upsertMany([
      fileWrite('upload/data.csv', 'edit', 'edit-1'),
    ]);

    expect(edited.warnings).toBeUndefined();
    expect(edited.changes).toEqual([
      expect.objectContaining({
        action: 'updated',
        artifactId,
        artifact: expect.objectContaining({
          title: 'Uploaded data',
          source: 'client',
          clientRetained: true,
          retention: 'ephemeral',
          status: 'available',
          toolCallId: 'edit-1',
          sizeBytes: 8,
          metadata: expect.objectContaining({
            'qwen.workspace.sha256': sha256('a,b\n1,2\n'),
          }),
        }),
      }),
    ]);

    const recordedByTool = await store.upsertMany([
      fileWrite('upload/data.csv', 'record_artifact', 'record-1', {
        title: 'Hijacked',
      }),
    ]);
    expect(recordedByTool.changes).toEqual([]);
    expect(recordedByTool.warnings).toEqual([
      `artifact ${artifactId} is owned by a different client`,
    ]);

    await writeWorkspaceFile('upload/data.csv', 'a,b,c\n1,2,3\n');
    const hooked = await store.upsertMany([
      fileWrite('upload/data.csv', 'edit', 'hook-1', {
        source: 'hook',
        hookEventName: 'PostToolUse',
      }),
    ]);
    expect(hooked.changes).toEqual([]);
    expect(hooked.warnings).toEqual([
      `artifact ${artifactId} is owned by a different client`,
    ]);
    await expect(store.list()).resolves.toMatchObject({
      artifacts: [
        expect.objectContaining({
          title: 'Uploaded data',
          metadata: expect.objectContaining({
            'qwen.workspace.sha256': sha256('a,b\n1,2\n'),
          }),
        }),
      ],
    });
  });

  it('does not resurrect a deleted auto-recorded artifact on later writes', async () => {
    const store = createStore('auto-record-no-resurrection');
    await writeWorkspaceFile('notes.md', '# v1\n');
    const created = await store.upsertMany([
      fileWrite('notes.md', 'write_file', 'write-1'),
    ]);
    const artifactId = created.changes[0]!.artifactId;
    await expect(store.remove(artifactId)).resolves.toMatchObject({
      changes: [{ action: 'removed', reason: 'explicit' }],
    });

    await writeWorkspaceFile('notes.md', '# v2\n');
    for (const toolName of ['write_file', 'edit', 'notebook_edit']) {
      await expect(
        store.upsertMany([fileWrite('notes.md', toolName, `${toolName}-2`)]),
      ).resolves.toMatchObject({ changes: [] });
    }
    await expect(store.list()).resolves.toMatchObject({ artifacts: [] });

    const rerecorded = await store.upsertMany([
      fileWrite('notes.md', 'record_artifact', 'record-1'),
    ]);
    expect(rerecorded.changes).toEqual([
      expect.objectContaining({ action: 'created', artifactId }),
    ]);
  });

  it.each(['edit', 'notebook_edit'])(
    'forgets an artifact created by %s after its file is deleted',
    async (toolName) => {
      const store = createStore(`auto-record-vanish-${toolName}`);
      await writeWorkspaceFile('analysis.ipynb', '{"cells":[]}');
      const created = await store.upsertMany([
        fileWrite('analysis.ipynb', toolName, 'call-1'),
      ]);
      expect(created.changes[0]?.artifactId).toEqual(expect.any(String));

      await fs.rm(path.join(workspace, 'analysis.ipynb'));

      await expect(store.list()).resolves.toMatchObject({ artifacts: [] });
    },
  );

  it('keeps restored artifacts and updates the one the agent edits again', async () => {
    const sessionId = 'auto-record-v2-compat';
    await writeWorkspaceFile('edited.csv', 'old\n');
    await writeWorkspaceFile('external.csv', 'external change\n');
    const persisted = (workspacePath: string, content: string) => ({
      id: stableSessionArtifactId(sessionId, `workspace:${workspacePath}`),
      kind: 'file' as const,
      storage: 'workspace' as const,
      source: 'tool' as const,
      status: 'available' as const,
      title: workspacePath,
      workspacePath,
      sizeBytes: Buffer.byteLength(content),
      metadata: {
        'qwen.workspace.sha256': sha256(content),
        'qwen.workspace.mtimeMs': 0,
        'qwen.workspace.sizeBytes': Buffer.byteLength(content),
      },
      retention: 'restorable' as const,
      clientRetained: false,
      createdAt: '2026-07-04T00:00:00.000Z',
      updatedAt: '2026-07-04T00:00:00.000Z',
      persistedAt: '2026-07-04T00:00:00.000Z',
      toolCallId: 'write-0',
      toolName: 'write_file',
    });
    const artifacts = [
      persisted('edited.csv', 'old\n'),
      persisted('external.csv', 'original\n'),
    ];
    const store = createStore(sessionId);
    await store.restore({
      v: 2,
      sessionId,
      sequence: 1,
      artifacts,
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
    expect((await store.list()).artifacts.map((a) => a.id)).toEqual(
      artifacts.map((a) => a.id),
    );

    await writeWorkspaceFile('edited.csv', 'new\n');
    const edited = await store.upsertMany([
      fileWrite('edited.csv', 'edit', 'edit-1'),
    ]);

    expect(edited.changes).toEqual([
      expect.objectContaining({
        action: 'updated',
        artifactId: artifacts[0]!.id,
        artifact: expect.objectContaining({
          status: 'available',
          toolCallId: 'edit-1',
        }),
      }),
    ]);
    expect((await store.list()).artifacts).toEqual([
      expect.objectContaining({ id: artifacts[0]!.id, status: 'available' }),
      expect.objectContaining({ id: artifacts[1]!.id, status: 'changed' }),
    ]);
  });

  it('tracks explicit turnId and cross-turn actions without overwriting earlier turns, and filters by turnId/turnIds', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'sess-turns',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.md'), 'v1\n', 'utf8');

    // Turn 1: create workspace file via write_file with explicit turnId
    const turn1Create = await store.upsertMany([
      {
        title: 'report.md',
        workspacePath: 'report.md',
        source: 'tool',
        toolName: 'write_file',
        toolCallId: 'call-1',
        turnId: 'turn-1',
      },
    ]);
    expect(turn1Create.changes[0]?.artifact).toMatchObject({
      turnId: 'turn-1',
      revision: 1,
      toolCallId: 'call-1',
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-1',
          action: 'created',
          revision: 1,
          toolCallId: 'call-1',
          toolName: 'write_file',
          source: 'tool',
        }),
      ],
    });

    // Turn 1: explicit record_artifact refines title within the same turn -> stays 'created', revision 2
    const turn1Refine = await store.upsertMany([
      {
        title: 'Q1 Report',
        workspacePath: 'report.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-2',
        turnId: 'turn-1',
      },
    ]);
    expect(turn1Refine.changes[0]?.artifact).toMatchObject({
      title: 'Q1 Report',
      turnId: 'turn-1',
      revision: 2,
      toolCallId: 'call-2',
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-1',
          action: 'created',
          revision: 2,
          toolCallId: 'call-2',
          toolName: 'record_artifact',
        }),
      ],
    });

    // Turn 2: edit updates the same workspace file -> latest turnId/toolCallId advance while Turn 1 attribution stays intact
    await fs.writeFile(
      path.join(workspace, 'report.md'),
      'v2 updated\n',
      'utf8',
    );
    const turn2Edit = await store.upsertMany([
      {
        title: 'report.md',
        workspacePath: 'report.md',
        source: 'tool',
        toolName: 'edit',
        toolCallId: 'call-3',
        turnId: 'turn-2',
      },
    ]);
    expect(turn2Edit.changes[0]?.artifact).toMatchObject({
      title: 'Q1 Report',
      turnId: 'turn-2',
      revision: 3,
      toolCallId: 'call-3',
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-1',
          action: 'created',
          revision: 2,
          toolCallId: 'call-2',
        }),
        expect.objectContaining({
          turnId: 'turn-2',
          action: 'updated',
          revision: 3,
          toolCallId: 'call-3',
          toolName: 'edit',
        }),
      ],
    });

    // Managed artifact created in Turn 1, re-recorded unchanged in Turn 3 -> 'referenced' without bumping revision,
    // and idempotent replay in Turn 3 produces no spurious change.
    const managedCreate = await store.upsertMany([
      {
        title: 'Task #101',
        storage: 'managed',
        managedId: 'task-101',
        source: 'hook',
        hookEventName: 'PostToolUse',
        toolCallId: 'call-m1',
        turnId: 'turn-1',
      },
    ]);
    expect(managedCreate.changes[0]?.artifact?.revision).toBe(1);

    const managedRef = await store.upsertMany([
      {
        title: 'Task #101',
        storage: 'managed',
        managedId: 'task-101',
        source: 'hook',
        hookEventName: 'PostToolUse',
        toolCallId: 'call-m2',
        turnId: 'turn-3',
      },
    ]);
    expect(managedRef.changes).toHaveLength(1);
    expect(managedRef.changes[0]?.artifact).toMatchObject({
      turnId: 'turn-3',
      revision: 1,
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-1',
          action: 'created',
          revision: 1,
          toolCallId: 'call-m1',
        }),
        expect.objectContaining({
          turnId: 'turn-3',
          action: 'referenced',
          revision: 1,
          toolCallId: 'call-m2',
          hookEventName: 'PostToolUse',
        }),
      ],
    });

    const managedReplay = await store.upsertMany([
      {
        title: 'Task #101',
        storage: 'managed',
        managedId: 'task-101',
        source: 'hook',
        hookEventName: 'PostToolUse',
        toolCallId: 'call-m2',
        turnId: 'turn-3',
      },
    ]);
    expect(managedReplay.changes).toEqual([]);

    // Querying by Turn 1 returns BOTH artifacts (even though Turn 2 updated report.md and Turn 3 referenced task-101)
    const turn1List = await store.list({ turnId: 'turn-1' });
    expect(turn1List.artifacts.map((a) => a.title)).toEqual([
      'Q1 Report',
      'Task #101',
    ]);
    const turn2List = await store.list({ turnId: 'turn-2' });
    expect(turn2List.artifacts.map((a) => a.title)).toEqual(['Q1 Report']);
    const batchList = await store.list({ turnIds: ['turn-2', 'turn-3'] });
    expect(batchList.artifacts.map((a) => a.title)).toEqual([
      'Q1 Report',
      'Task #101',
    ]);
    const emptyList = await store.list({ turnId: 'turn-missing' });
    expect(emptyList.artifacts).toEqual([]);

    await expect(
      store.list({ turnId: 'bad\u0000turn' }),
    ).rejects.toBeInstanceOf(SessionArtifactValidationError);

    // Removal with explicit turnId records 'removed' turn attribution on the emitted change
    const reportId = turn1Create.changes[0]!.artifactId;
    const removed = await store.remove(reportId, { turnId: 'turn-4' });
    expect(removed.changes[0]?.artifact).toMatchObject({
      turnId: 'turn-4',
      revision: 4,
      turnAttributions: expect.arrayContaining([
        expect.objectContaining({ turnId: 'turn-1', action: 'created' }),
        expect.objectContaining({ turnId: 'turn-2', action: 'updated' }),
        expect.objectContaining({
          turnId: 'turn-4',
          action: 'removed',
          revision: 4,
        }),
      ]),
    });
  });

  it('never infers turnId from ambient promptIdContext and prevents delayed earlier-turn upserts from regressing latest turnId', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'sess-turn-isolation',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'summary.md'), 'v1\n', 'utf8');

    // While a foreground prompt ID is bound in ambient promptIdContext, an
    // unattributed write or remove must NOT inherit the foreground prompt ID.
    const unattributed = await promptIdContext.run('fg-prompt-1', () =>
      store.upsertMany([
        {
          title: 'Ambient Unattributed',
          storage: 'external_url',
          url: 'https://example.com/unattributed',
          source: 'client',
        },
      ]),
    );
    expect(unattributed.changes[0]?.artifact?.turnId).toBeUndefined();
    expect(unattributed.changes[0]?.artifact?.turnAttributions).toBeUndefined();

    const removedUnattributed = await promptIdContext.run('fg-prompt-1', () =>
      store.remove(unattributed.changes[0]!.artifactId),
    );
    expect(removedUnattributed.changes).toHaveLength(1);
    expect(removedUnattributed.changes[0]?.artifact?.turnId).toBeUndefined();

    // Explicit background turnId takes effect even while foreground promptIdContext is active.
    const bgCreate = await promptIdContext.run('fg-prompt-1', () =>
      store.upsertMany([
        {
          title: 'Summary',
          workspacePath: 'summary.md',
          source: 'tool',
          toolName: 'write_file',
          toolCallId: 'bg-call-1',
          turnId: 'bg-turn-1',
        },
      ]),
    );
    expect(bgCreate.changes[0]?.artifact?.turnId).toBe('bg-turn-1');

    // Turn 2 updates summary.md -> latest turnId advances to turn-2.
    await fs.writeFile(path.join(workspace, 'summary.md'), 'v2\n', 'utf8');
    const turn2 = await store.upsertMany([
      {
        title: 'Summary v2',
        workspacePath: 'summary.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-t2',
        turnId: 'turn-2',
      },
    ]);
    expect(turn2.changes[0]?.artifact?.turnId).toBe('turn-2');

    // A delayed upsert from already-attributed bg-turn-1 (both single and
    // batched) must NOT regress latest turnId back from turn-2 to bg-turn-1.
    await fs.writeFile(path.join(workspace, 'summary.md'), 'v2b\n', 'utf8');
    const delayed = await store.upsertMany([
      {
        title: 'Summary delayed',
        workspacePath: 'summary.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'bg-call-late',
        turnId: 'bg-turn-1',
      },
    ]);
    expect(delayed.changes[0]?.artifact?.turnId).toBe('turn-2');
    expect(delayed.changes[0]?.artifact?.turnAttributions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ turnId: 'bg-turn-1', action: 'created' }),
        expect.objectContaining({ turnId: 'turn-2', action: 'updated' }),
      ]),
    );

    // Same-batch merge where a later item repeats an earlier turn must keep the
    // newer turnId, preserve the creator as 'created', and mark non-mutating
    // subsequent turns as 'referenced'.
    const batch = await store.upsertMany([
      {
        title: 'Batch Link',
        storage: 'external_url',
        url: 'https://example.com/batch-link',
        source: 'client',
        turnId: 'turn-a',
      },
      {
        title: 'Batch Link',
        storage: 'external_url',
        url: 'https://example.com/batch-link',
        source: 'client',
        turnId: 'turn-b',
      },
      {
        title: 'Batch Link',
        storage: 'external_url',
        url: 'https://example.com/batch-link',
        source: 'client',
        turnId: 'turn-a',
      },
    ]);
    expect(batch.changes).toHaveLength(1);
    expect(batch.changes[0]?.artifact?.turnId).toBe('turn-b');
    expect(batch.changes[0]?.artifact?.revision).toBe(1);
    expect(batch.changes[0]?.artifact?.turnAttributions).toEqual([
      expect.objectContaining({
        turnId: 'turn-a',
        action: 'created',
        revision: 1,
      }),
      expect.objectContaining({
        turnId: 'turn-b',
        action: 'referenced',
        revision: 1,
      }),
    ]);
    expect(
      (await store.list({ turnId: 'turn-a' })).artifacts.map((a) => a.title),
    ).toContain('Batch Link');

    // Same-batch merge with a core field change marks the subsequent turn 'updated'.
    await fs.writeFile(path.join(workspace, 'batch-doc.md'), 'content\n');
    const mutatingBatch = await store.upsertMany([
      {
        title: 'Batch Doc v1',
        workspacePath: 'batch-doc.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-c',
        turnId: 'turn-c',
      },
      {
        title: 'Batch Doc v2',
        workspacePath: 'batch-doc.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-d',
        turnId: 'turn-d',
      },
    ]);
    expect(mutatingBatch.changes[0]?.artifact?.turnId).toBe('turn-d');
    expect(mutatingBatch.changes[0]?.artifact?.turnAttributions).toEqual([
      expect.objectContaining({
        turnId: 'turn-c',
        action: 'created',
      }),
      expect.objectContaining({
        turnId: 'turn-d',
        action: 'updated',
      }),
    ]);

    // Strict client validation rejects invalid turnId explicitly (never silently drops).
    await expect(
      store.upsertMany(
        [
          {
            title: 'Invalid Turn',
            storage: 'external_url',
            url: 'https://example.com/invalid-turn',
            source: 'client',
            turnId: 'bad\u0000turn',
          },
        ],
        { validationStrict: true },
      ),
    ).rejects.toBeInstanceOf(SessionArtifactValidationError);
  });

  it('preserves persisted turn attribution on restore without stamping ambient promptIdContext onto legacy snapshots', async () => {
    const persistedEvents: SessionArtifactEventRecordPayload[] = [];
    const writer = new SessionArtifactStore({
      sessionId: 'sess-restore-turns',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          persistedEvents.push(payload);
        },
        recordSnapshot: async () => undefined,
      },
    });
    await writer.upsertMany([
      {
        title: 'Attributed Link',
        url: 'https://example.com/attributed',
        turnId: 'turn-persisted',
        source: 'tool',
        toolCallId: 'call-persisted',
      },
    ]);
    const snapshot = rebuildSessionArtifactSnapshot(
      persistedEvents.map((systemPayload) => ({
        type: 'system',
        subtype: 'session_artifact_event',
        sessionId: 'sess-restore-turns',
        systemPayload,
      })),
    );
    // Append a legacy persisted artifact without turnId/revision/turnAttributions
    const legacyId = stableSessionArtifactId(
      'sess-restore-turns',
      'url:https://example.com/legacy',
    );
    snapshot!.artifacts.push({
      id: legacyId,
      kind: 'link',
      storage: 'external_url',
      source: 'tool',
      status: 'available',
      title: 'Legacy Link',
      url: 'https://example.com/legacy',
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    });

    const reader = new SessionArtifactStore({
      sessionId: 'sess-restore-turns',
      workspaceCwd: workspace,
    });
    await promptIdContext.run('unrelated-ambient-turn', () =>
      reader.restore(snapshot),
    );

    const listed = (await reader.list()).artifacts;
    const restoredAttributed = listed.find(
      (a) => a.title === 'Attributed Link',
    );
    const restoredLegacy = listed.find((a) => a.title === 'Legacy Link');
    expect(restoredAttributed).toMatchObject({
      turnId: 'turn-persisted',
      revision: 1,
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-persisted',
          action: 'created',
          revision: 1,
          toolCallId: 'call-persisted',
        }),
      ],
    });
    expect(restoredLegacy).toBeDefined();
    expect(restoredLegacy?.turnId).toBeUndefined();
    expect(restoredLegacy?.revision).toBeUndefined();
    expect(restoredLegacy?.turnAttributions).toBeUndefined();
  });

  it('keeps newer latest turnId when a delayed unattributed older turn references an unchanged artifact', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'sess-turn-order',
      workspaceCwd: workspace,
    });

    // Explicit monotonic turnOrder: turn-2 creates, then delayed turn-1
    // (never previously attributed on this artifact) references identical content.
    const created = await store.upsertMany([
      {
        title: 'Ordered Report',
        storage: 'external_url',
        url: 'https://example.com/ordered-report',
        source: 'hook',
        hookEventName: 'PostToolUse',
        turnId: 'turn-2',
        turnOrder: 2,
      },
    ]);
    expect(created.changes[0]?.artifact?.turnId).toBe('turn-2');
    expect(created.changes[0]?.artifact?.revision).toBe(1);

    const delayedRef = await store.upsertMany([
      {
        title: 'Ordered Report',
        storage: 'external_url',
        url: 'https://example.com/ordered-report',
        source: 'hook',
        hookEventName: 'PostToolUse',
        turnId: 'turn-1',
        turnOrder: 1,
      },
    ]);
    expect(delayedRef.changes).toHaveLength(1);
    expect(delayedRef.changes[0]?.artifact?.turnId).toBe('turn-2');
    expect(delayedRef.changes[0]?.artifact?.revision).toBe(1);
    expect(delayedRef.changes[0]?.artifact?.turnAttributions).toEqual([
      expect.objectContaining({
        turnId: 'turn-2',
        action: 'created',
        revision: 1,
      }),
      expect.objectContaining({
        turnId: 'turn-1',
        action: 'referenced',
        revision: 1,
      }),
    ]);
    expect(
      (await store.list({ turnId: 'turn-1' })).artifacts.map((a) => a.title),
    ).toEqual(['Ordered Report']);

    // Session-wide turn ordering without explicit turnOrder on the delayed upsert.
    const earlyOrder = store.resolveTurnOrder('turn-early');
    const laterOrder = store.resolveTurnOrder('turn-later');
    expect(earlyOrder).toBeLessThan(laterOrder);

    await store.upsertMany([
      {
        title: 'Session Ordered Link',
        storage: 'external_url',
        url: 'https://example.com/session-ordered',
        source: 'tool',
        turnId: 'turn-later',
      },
    ]);
    const delayedBySessionOrder = await store.upsertMany([
      {
        title: 'Session Ordered Link',
        storage: 'external_url',
        url: 'https://example.com/session-ordered',
        source: 'tool',
        turnId: 'turn-early',
      },
    ]);
    expect(delayedBySessionOrder.changes[0]?.artifact?.turnId).toBe(
      'turn-later',
    );
    expect(delayedBySessionOrder.changes[0]?.artifact?.revision).toBe(1);
    expect(
      delayedBySessionOrder.changes[0]?.artifact?.turnAttributions,
    ).toEqual([
      expect.objectContaining({
        turnId: 'turn-later',
        action: 'created',
        revision: 1,
      }),
      expect.objectContaining({
        turnId: 'turn-early',
        action: 'referenced',
        revision: 1,
      }),
    ]);
  });
});
