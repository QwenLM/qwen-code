/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  deleteArtifactSnapshot,
  readArtifactSnapshot,
  rebuildSessionArtifactSnapshot,
  retainArtifactSnapshot,
  stableSessionArtifactId,
  type PersistedSessionArtifact,
  type RebuiltSessionArtifactSnapshot,
  type SessionArtifactEventRecordPayload,
} from '@qwen-code/qwen-code-core';
import {
  SessionArtifactStore,
  type SessionArtifactInput,
} from '../../sessionArtifacts.js';

vi.mock('@xterm/headless', () => ({
  Terminal: class Terminal {},
  default: { Terminal: class Terminal {} },
}));

describe('SessionArtifactStore same-turn web_preview_snapshot superseding', () => {
  let workspace: string;
  let runtime: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-same-turn-snap-ws-'),
    );
    runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-same-turn-snap-rt-'),
    );
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(runtime, { recursive: true, force: true });
  });

  async function writeSnapshotInput(options: {
    sessionId: string;
    html: string;
    publishedUrl?: string;
    turnId?: string;
    title?: string;
    toolCallId?: string;
  }): Promise<{
    input: SessionArtifactInput;
    uuid: string;
    dir: string;
    url: string;
    sha256: string;
  }> {
    const uuid = randomUUID();
    const dir = path.join(runtime, 'artifacts', 'snapshots', uuid);
    const refsDir = path.join(dir, 'references');
    await fs.mkdir(refsDir, { recursive: true });
    await fs.writeFile(path.join(dir, 'index.html'), options.html, 'utf8');
    await fs.writeFile(
      path.join(
        refsDir,
        createHash('sha256').update(options.sessionId).digest('hex'),
      ),
      '',
    );
    const url = pathToFileURL(path.join(dir, 'index.html')).href;
    const sha256 = createHash('sha256').update(options.html).digest('hex');
    const publishedUrl =
      options.publishedUrl ??
      'file:///runtime/artifacts/166873ab91b6c8e1/index.html';
    return {
      uuid,
      dir,
      url,
      sha256,
      input: {
        kind: 'html',
        storage: 'published',
        source: 'tool',
        toolName: 'artifact',
        toolCallId: options.toolCallId ?? `call-${uuid}`,
        title: options.title ?? 'Saved page',
        managedId: `preview-${uuid}`,
        url,
        sizeBytes: Buffer.byteLength(options.html),
        ...(options.turnId ? { turnId: options.turnId } : {}),
        metadata: {
          artifactType: 'web_preview_snapshot',
          'qwen.snapshot.references': 1,
          publishedUrl,
          'qwen.published.sha256': sha256,
        },
      },
    };
  }

  function makePersistedEventsStore(
    sessionId: string,
    events: SessionArtifactEventRecordPayload[],
    options?: {
      maxArtifacts?: number;
      shouldFail?: () => boolean;
    },
  ): SessionArtifactStore {
    return new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: runtime,
      maxArtifacts: options?.maxArtifacts,
      persistence: {
        recordEvent: async (payload) => {
          if (options?.shouldFail?.()) throw new Error('disk full');
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });
  }

  it('supersedes an earlier same-turn snapshot for the same publishedUrl and reclaims its bytes', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-1', events);

    const draft = await writeSnapshotInput({
      sessionId: 'sess-1',
      html: '<html>draft v1</html>',
      turnId: 'turn-1',
      toolCallId: 'call-1',
    });
    const final = await writeSnapshotInput({
      sessionId: 'sess-1',
      html: '<html>final v2</html>',
      turnId: 'turn-1',
      toolCallId: 'call-2',
    });

    await store.upsertMany([draft.input], { trustedPublisher: true });
    const second = await store.upsertMany([final.input], {
      trustedPublisher: true,
    });

    expect(second.warnings).toBeUndefined();
    expect(second.changes.map((c) => c.action)).toEqual(['removed', 'created']);
    expect(second.changes[0]?.reason).toBe('explicit');
    expect(second.changes[0]?.artifact?.managedId).toBe(
      `preview-${draft.uuid}`,
    );
    expect(second.changes[1]?.artifact?.managedId).toBe(
      `preview-${final.uuid}`,
    );
    expect(second.changes[1]?.artifact?.toolCallId).toBe('call-2');

    const listed = await store.list();
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0]?.managedId).toBe(`preview-${final.uuid}`);

    // Replaying the persisted event log restores only the final snapshot.
    const rebuilt = rebuildSessionArtifactSnapshot(
      events.map((systemPayload) => ({
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload,
      })),
    )!;
    expect(rebuilt.artifacts).toHaveLength(1);
    expect(rebuilt.artifacts[0]?.managedId).toBe(`preview-${final.uuid}`);
    expect(events.at(-1)?.artifactCount).toBe(1);

    // Superseded draft bytes are reclaimed; final snapshot stays readable.
    await expect(fs.stat(draft.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readArtifactSnapshot(listed.artifacts[0]!, runtime),
    ).resolves.toBe('<html>final v2</html>');
  });

  it('reclaims every superseded draft across repeated same-turn republishes', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-repeat', events);

    const v1 = await writeSnapshotInput({
      sessionId: 'sess-repeat',
      html: 'v1',
      turnId: 'turn-1',
    });
    const v2 = await writeSnapshotInput({
      sessionId: 'sess-repeat',
      html: 'v2',
      turnId: 'turn-1',
    });
    const v3 = await writeSnapshotInput({
      sessionId: 'sess-repeat',
      html: 'v3',
      turnId: 'turn-1',
    });

    await store.upsertMany([v1.input], { trustedPublisher: true });
    await store.upsertMany([v2.input], { trustedPublisher: true });
    await store.upsertMany([v3.input], { trustedPublisher: true });

    const listed = await store.list();
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0]?.managedId).toBe(`preview-${v3.uuid}`);
    await expect(fs.stat(v1.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(v2.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readArtifactSnapshot(listed.artifacts[0]!, runtime),
    ).resolves.toBe('v3');
  });

  it('collapses same-batch duplicate same-turn snapshots and reclaims the superseded one on both commit and rollback', async () => {
    let failWrites = false;
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-batch', events, {
      shouldFail: () => failWrites,
    });

    const first = await writeSnapshotInput({
      sessionId: 'sess-batch',
      html: 'batch-1',
      turnId: 'turn-1',
    });
    const second = await writeSnapshotInput({
      sessionId: 'sess-batch',
      html: 'batch-2',
      turnId: 'turn-1',
    });

    const committed = await store.upsertMany([first.input, second.input], {
      trustedPublisher: true,
    });
    expect(committed.changes.map((c) => c.action)).toEqual(['created']);
    expect(committed.changes[0]?.artifact?.managedId).toBe(
      `preview-${second.uuid}`,
    );
    await expect(fs.stat(first.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readArtifactSnapshot(committed.changes[0]!.artifact!, runtime),
    ).resolves.toBe('batch-2');

    // Rollback case: both snapshots created in a failing strict batch are released.
    const third = await writeSnapshotInput({
      sessionId: 'sess-batch',
      html: 'batch-3',
      turnId: 'turn-2',
    });
    const fourth = await writeSnapshotInput({
      sessionId: 'sess-batch',
      html: 'batch-4',
      turnId: 'turn-2',
    });
    failWrites = true;
    await expect(
      store.upsertMany([third.input, fourth.input], {
        strict: true,
        trustedPublisher: true,
      }),
    ).rejects.toThrow('disk full');
    await expect(fs.stat(third.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(fourth.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.list()).artifacts).toHaveLength(1);
  });

  it('keeps cross-turn snapshots, distinct publishedUrls, unattributed snapshots, and client-retained snapshots', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-keep', events);

    const turn1PageA = await writeSnapshotInput({
      sessionId: 'sess-keep',
      html: 'turn1-a',
      turnId: 'turn-1',
      publishedUrl: 'file:///runtime/artifacts/page-a/index.html',
    });
    const turn2PageA = await writeSnapshotInput({
      sessionId: 'sess-keep',
      html: 'turn2-a',
      turnId: 'turn-2',
      publishedUrl: 'file:///runtime/artifacts/page-a/index.html',
    });
    const turn1PageB = await writeSnapshotInput({
      sessionId: 'sess-keep',
      html: 'turn1-b',
      turnId: 'turn-1',
      publishedUrl: 'file:///runtime/artifacts/page-b/index.html',
    });
    const noTurn1 = await writeSnapshotInput({
      sessionId: 'sess-keep',
      html: 'noturn-1',
      publishedUrl: 'file:///runtime/artifacts/noturn/index.html',
    });
    const noTurn2 = await writeSnapshotInput({
      sessionId: 'sess-keep',
      html: 'noturn-2',
      publishedUrl: 'file:///runtime/artifacts/noturn/index.html',
    });

    await store.upsertMany([turn1PageA.input], { trustedPublisher: true });
    await store.upsertMany([turn2PageA.input], { trustedPublisher: true });
    await store.upsertMany([turn1PageB.input], { trustedPublisher: true });
    await store.upsertMany([noTurn1.input], { trustedPublisher: true });
    await store.upsertMany([noTurn2.input], { trustedPublisher: true });

    const listed = await store.list();
    expect(listed.artifacts.map((a) => a.managedId)).toEqual([
      `preview-${turn1PageA.uuid}`,
      `preview-${turn2PageA.uuid}`,
      `preview-${turn1PageB.uuid}`,
      `preview-${noTurn1.uuid}`,
      `preview-${noTurn2.uuid}`,
    ]);
    await expect(
      readArtifactSnapshot(listed.artifacts[0]!, runtime),
    ).resolves.toBe('turn1-a');
    await expect(
      readArtifactSnapshot(listed.artifacts[1]!, runtime),
    ).resolves.toBe('turn2-a');
  });

  it('does not supersede a client-retained snapshot in the same turn', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-retained', events);

    const retainedDraft = await writeSnapshotInput({
      sessionId: 'sess-retained',
      html: 'retained-draft',
      turnId: 'turn-1',
    });
    const persistedRetained: PersistedSessionArtifact = {
      id: stableSessionArtifactId(
        'sess-retained',
        `managed:preview-${retainedDraft.uuid}`,
      ),
      kind: 'html',
      storage: 'published',
      source: 'tool',
      status: 'available',
      toolName: 'artifact',
      title: 'Saved page',
      managedId: `preview-${retainedDraft.uuid}`,
      url: retainedDraft.url,
      metadata: retainedDraft.input.metadata,
      retention: 'restorable',
      clientRetained: true,
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T08:00:00.000Z',
      turnId: 'turn-1',
      revision: 1,
    };
    await expect(
      store.restore({
        v: 2,
        sessionId: 'sess-retained',
        sequence: 1,
        artifacts: [persistedRetained],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      }),
    ).resolves.toEqual([]);
    expect((await store.list()).artifacts[0]?.clientRetained).toBe(true);

    const next = await writeSnapshotInput({
      sessionId: 'sess-retained',
      html: 'retained-next',
      turnId: 'turn-1',
    });
    await store.upsertMany([next.input], { trustedPublisher: true });

    const listed = await store.list();
    expect(listed.artifacts.map((a) => a.managedId)).toEqual([
      `preview-${retainedDraft.uuid}`,
      `preview-${next.uuid}`,
    ]);
    await expect(
      readArtifactSnapshot(persistedRetained, runtime),
    ).resolves.toBe('retained-draft');
  });

  it('does not supersede a snapshot whose turnAttributions include an earlier turn', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-multi-turn', events);

    const prior = await writeSnapshotInput({
      sessionId: 'sess-multi-turn',
      html: 'multi-turn-prior',
      turnId: 'turn-2',
    });
    const persistedPrior: PersistedSessionArtifact = {
      id: stableSessionArtifactId(
        'sess-multi-turn',
        `managed:preview-${prior.uuid}`,
      ),
      kind: 'html',
      storage: 'published',
      source: 'tool',
      status: 'available',
      toolName: 'artifact',
      title: 'Saved page',
      managedId: `preview-${prior.uuid}`,
      url: prior.url,
      metadata: prior.input.metadata,
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T08:01:00.000Z',
      turnId: 'turn-2',
      revision: 2,
      turnAttributions: [
        {
          turnId: 'turn-1',
          action: 'created',
          revision: 1,
          updatedAt: '2026-12-18T08:00:00.000Z',
          toolName: 'artifact',
          source: 'tool',
        },
        {
          turnId: 'turn-2',
          action: 'updated',
          revision: 2,
          updatedAt: '2026-12-18T08:01:00.000Z',
          toolName: 'artifact',
          source: 'tool',
        },
      ],
    };
    const snapshot: RebuiltSessionArtifactSnapshot = {
      v: 2,
      sessionId: 'sess-multi-turn',
      sequence: 1,
      artifacts: [persistedPrior],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    };
    await expect(store.restore(snapshot)).resolves.toEqual([]);

    const next = await writeSnapshotInput({
      sessionId: 'sess-multi-turn',
      html: 'turn-2-next',
      turnId: 'turn-2',
    });
    await store.upsertMany([next.input], { trustedPublisher: true });

    expect((await store.list()).artifacts).toHaveLength(2);
    await expect(readArtifactSnapshot(persistedPrior, runtime)).resolves.toBe(
      'multi-turn-prior',
    );
  });

  it.each([false, true] as const)(
    'rolls back live state and preserves prior snapshot bytes when persistence fails (strict=%s)',
    async (strict) => {
      let failWrites = false;
      const events: SessionArtifactEventRecordPayload[] = [];
      const store = makePersistedEventsStore('sess-rollback', events, {
        shouldFail: () => failWrites,
      });

      const prior = await writeSnapshotInput({
        sessionId: 'sess-rollback',
        html: 'durable-prior',
        turnId: 'turn-1',
      });
      await store.upsertMany([prior.input], { trustedPublisher: true });
      const beforeList = (await store.list()).artifacts;

      const replacement = await writeSnapshotInput({
        sessionId: 'sess-rollback',
        html: 'failed-replacement',
        turnId: 'turn-1',
      });
      const replacementToolArtifact = {
        kind: 'html' as const,
        storage: 'published' as const,
        title: 'Saved page',
        managedId: `preview-${replacement.uuid}`,
        url: replacement.url,
        metadata: replacement.input.metadata,
      };
      // Add an external producer reference to verify only this session's ref is released.
      await retainArtifactSnapshot(
        replacementToolArtifact,
        runtime,
        'external-producer',
      );

      failWrites = true;
      const call = store.upsertMany([replacement.input], {
        strict,
        trustedPublisher: true,
      });
      if (strict) {
        await expect(call).rejects.toThrow('disk full');
      } else {
        await expect(call).resolves.toMatchObject({
          changes: [],
          warnings: [
            'artifact durable removal not persisted; live changes rolled back',
          ],
        });
      }

      expect((await store.list()).artifacts).toEqual(beforeList);
      await expect(readArtifactSnapshot(beforeList[0]!, runtime)).resolves.toBe(
        'durable-prior',
      );

      const replacementRefs = await fs.readdir(
        path.join(path.dirname(fileURLToPath(replacement.url)), 'references'),
      );
      expect(replacementRefs).toEqual([
        createHash('sha256').update('external-producer').digest('hex'),
      ]);
      await deleteArtifactSnapshot(
        replacementToolArtifact,
        runtime,
        'external-producer',
      );
      await expect(fs.stat(replacement.dir)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('keeps superseded snapshot bytes readable for a forked session holding its own reference', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const parent = makePersistedEventsStore('parent-sess', events);

    const draft = await writeSnapshotInput({
      sessionId: 'parent-sess',
      html: 'shared-draft',
      turnId: 'turn-1',
    });
    await parent.upsertMany([draft.input], { trustedPublisher: true });
    const draftArtifact = (await parent.list()).artifacts[0]!;

    // Fork retains its own reference to the draft snapshot.
    await retainArtifactSnapshot(draftArtifact, runtime, 'fork-sess');

    const final = await writeSnapshotInput({
      sessionId: 'parent-sess',
      html: 'parent-final',
      turnId: 'turn-1',
    });
    await parent.upsertMany([final.input], { trustedPublisher: true });

    // Parent has only final, while draft remains readable for fork-sess.
    expect((await parent.list()).artifacts).toHaveLength(1);
    await expect(readArtifactSnapshot(draftArtifact, runtime)).resolves.toBe(
      'shared-draft',
    );

    // Once fork-sess releases its reference, the draft directory is deleted.
    await deleteArtifactSnapshot(draftArtifact, runtime, 'fork-sess');
    await expect(fs.stat(draft.dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('supersedes ephemeral drafts in a memory-only store and replaces in place at maxArtifacts=1', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'sess-ephemeral',
      workspaceCwd: workspace,
      runtimeBaseDir: runtime,
      maxArtifacts: 1,
    });

    const draft = await writeSnapshotInput({
      sessionId: 'sess-ephemeral',
      html: 'ephemeral-draft',
      turnId: 'turn-1',
    });
    const final = await writeSnapshotInput({
      sessionId: 'sess-ephemeral',
      html: 'ephemeral-final',
      turnId: 'turn-1',
    });

    await store.upsertMany([draft.input], { trustedPublisher: true });
    const second = await store.upsertMany([final.input], {
      trustedPublisher: true,
    });

    expect(second.changes.map((c) => `${c.action}:${c.reason ?? ''}`)).toEqual([
      'removed:explicit',
      'created:',
    ]);
    const listed = await store.list();
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0]?.managedId).toBe(`preview-${final.uuid}`);
    await expect(fs.stat(draft.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readArtifactSnapshot(listed.artifacts[0]!, runtime),
    ).resolves.toBe('ephemeral-final');
  });

  it('strips an earlier in-batch update to a prior snapshot when a later item supersedes it', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore(
      'sess-update-then-supersede',
      events,
    );

    const draft = await writeSnapshotInput({
      sessionId: 'sess-update-then-supersede',
      html: 'draft-v1',
      turnId: 'turn-1',
      title: 'Draft title',
    });
    await store.upsertMany([draft.input], { trustedPublisher: true });

    const final = await writeSnapshotInput({
      sessionId: 'sess-update-then-supersede',
      html: 'final-v2',
      turnId: 'turn-1',
      title: 'Final title',
    });
    const batch = await store.upsertMany(
      [{ ...draft.input, title: 'Renamed draft' }, final.input],
      { trustedPublisher: true },
    );

    expect(batch.changes.map((c) => c.action)).toEqual(['removed', 'created']);
    expect(batch.changes[0]?.artifact?.managedId).toBe(`preview-${draft.uuid}`);
    expect(batch.changes[1]?.artifact?.managedId).toBe(`preview-${final.uuid}`);
    expect((await store.list()).artifacts).toHaveLength(1);
    await expect(fs.stat(draft.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readArtifactSnapshot((await store.list()).artifacts[0]!, runtime),
    ).resolves.toBe('final-v2');
  });

  it('refuses to let untrusted same-publishedUrl upserts supersede a trusted snapshot', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-untrusted', events);
    const publishedUrl =
      'file:///runtime/artifacts/166873ab91b6c8e1/index.html';

    const trusted = await writeSnapshotInput({
      sessionId: 'sess-untrusted',
      html: 'trusted-html',
      turnId: 'turn-1',
      publishedUrl,
    });
    await store.upsertMany([trusted.input], { trustedPublisher: true });

    const spoofedPublished = await writeSnapshotInput({
      sessionId: 'sess-untrusted',
      html: 'spoofed-published',
      turnId: 'turn-1',
      publishedUrl,
    });
    const res1 = await store.upsertMany([spoofedPublished.input]);
    expect(res1.changes.filter((c) => c.action === 'removed')).toEqual([]);

    const res2 = await store.upsertMany([
      {
        kind: 'html',
        storage: 'external_url',
        source: 'client',
        title: 'Spoofed client link',
        url: 'https://example.com/spoof',
        turnId: 'turn-1',
        metadata: {
          artifactType: 'web_preview_snapshot',
          publishedUrl,
        },
      },
    ]);
    expect(res2.changes.filter((c) => c.action === 'removed')).toEqual([]);

    const listed = await store.list();
    expect(
      listed.artifacts.find((a) => a.managedId === `preview-${trusted.uuid}`),
    ).toBeDefined();
    await expect(
      readArtifactSnapshot(
        listed.artifacts.find(
          (a) => a.managedId === `preview-${trusted.uuid}`,
        )!,
        runtime,
      ),
    ).resolves.toBe('trusted-html');
  });

  it('reclaims a non-durable prior snapshot even when republish commits with persistence warnings', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-nondurable-warn', events, {
      shouldFail: () => true,
    });

    const draft = await writeSnapshotInput({
      sessionId: 'sess-nondurable-warn',
      html: 'ephemeral-prior',
      turnId: 'turn-1',
    });
    const first = await store.upsertMany([draft.input], {
      trustedPublisher: true,
    });
    expect(first.warnings?.length).toBeGreaterThan(0);

    const final = await writeSnapshotInput({
      sessionId: 'sess-nondurable-warn',
      html: 'ephemeral-next',
      turnId: 'turn-1',
    });
    const second = await store.upsertMany([final.input], {
      trustedPublisher: true,
    });

    expect(second.warnings?.length).toBeGreaterThan(0);
    expect(second.changes.map((c) => c.action)).toEqual(['removed', 'created']);
    const listed = await store.list();
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0]?.managedId).toBe(`preview-${final.uuid}`);
    await expect(fs.stat(draft.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readArtifactSnapshot(listed.artifacts[0]!, runtime),
    ).resolves.toBe('ephemeral-next');
  });

  it('keeps a legacy restored turn-1 snapshot without turnAttributions when turn-2 republishes the same publishedUrl', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-legacy-turn', events);

    const turn1 = await writeSnapshotInput({
      sessionId: 'sess-legacy-turn',
      html: 'legacy-turn-1',
      turnId: 'turn-1',
    });
    const legacyRestored: PersistedSessionArtifact = {
      id: stableSessionArtifactId(
        'sess-legacy-turn',
        `managed:preview-${turn1.uuid}`,
      ),
      kind: 'html',
      storage: 'published',
      source: 'tool',
      status: 'available',
      toolName: 'artifact',
      title: 'Saved page',
      managedId: `preview-${turn1.uuid}`,
      url: turn1.url,
      metadata: turn1.input.metadata,
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T08:00:00.000Z',
      turnId: 'turn-1',
    };
    await expect(
      store.restore({
        v: 2,
        sessionId: 'sess-legacy-turn',
        sequence: 1,
        artifacts: [legacyRestored],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      }),
    ).resolves.toEqual([]);

    const turn2 = await writeSnapshotInput({
      sessionId: 'sess-legacy-turn',
      html: 'turn-2-next',
      turnId: 'turn-2',
    });
    await store.upsertMany([turn2.input], { trustedPublisher: true });

    const listed = await store.list();
    expect(listed.artifacts.map((a) => a.managedId)).toEqual([
      `preview-${turn1.uuid}`,
      `preview-${turn2.uuid}`,
    ]);
    await expect(readArtifactSnapshot(legacyRestored, runtime)).resolves.toBe(
      'legacy-turn-1',
    );
  });

  it('does not supersede or get superseded by non-snapshot published artifacts sharing publishedUrl metadata', async () => {
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = makePersistedEventsStore('sess-nonsnap', events);
    const sharedUrl = 'https://example.com/artifacts/live-page';

    // Existing non-snapshot published artifact + incoming snapshot
    await store.upsertMany(
      [
        {
          kind: 'html',
          storage: 'published',
          source: 'tool',
          toolName: 'artifact',
          title: 'Live hosted page',
          managedId: 'hosted-live-1',
          url: sharedUrl,
          turnId: 'turn-1',
          metadata: { publishedUrl: sharedUrl },
        },
      ],
      { trustedPublisher: true },
    );
    const snap = await writeSnapshotInput({
      sessionId: 'sess-nonsnap',
      html: 'snapshot-for-live',
      turnId: 'turn-1',
      publishedUrl: sharedUrl,
    });
    const afterSnap = await store.upsertMany([snap.input], {
      trustedPublisher: true,
    });
    expect(afterSnap.changes.map((c) => c.action)).toEqual(['created']);
    expect((await store.list()).artifacts).toHaveLength(2);

    // Existing snapshot + incoming non-snapshot published artifact
    const afterLive = await store.upsertMany(
      [
        {
          kind: 'html',
          storage: 'published',
          source: 'tool',
          toolName: 'artifact',
          title: 'Second hosted link',
          managedId: 'hosted-live-2',
          url: 'https://example.com/artifacts/live-page-alt',
          turnId: 'turn-1',
          metadata: { publishedUrl: sharedUrl },
        },
      ],
      { trustedPublisher: true },
    );
    expect(afterLive.changes.map((c) => c.action)).toEqual(['created']);
    expect((await store.list()).artifacts).toHaveLength(3);
    await expect(
      readArtifactSnapshot(
        (await store.list()).artifacts.find(
          (a) => a.managedId === `preview-${snap.uuid}`,
        )!,
        runtime,
      ),
    ).resolves.toBe('snapshot-for-live');
  });
});
