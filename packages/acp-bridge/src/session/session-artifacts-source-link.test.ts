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
import { pathToFileURL } from 'node:url';
import {
  PUBLISHED_CONTENT_SHA256_METADATA_KEY,
  PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY,
  PUBLISHED_SOURCE_REVISION_METADATA_KEY,
  PUBLISHED_SOURCE_SHA256_METADATA_KEY,
  PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
  rebuildSessionArtifactSnapshot,
  type SessionArtifactEventRecordPayload,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import {
  SessionArtifactStore,
  type SessionArtifactInput,
} from './sessionArtifacts.js';

vi.mock('@xterm/headless', () => ({
  Terminal: class Terminal {},
  default: { Terminal: class Terminal {} },
}));

describe('SessionArtifactStore explicit source-to-snapshot linking', () => {
  let workspace: string;
  let runtime: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-source-link-ws-'),
    );
    runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-source-link-rt-'));
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(runtime, { recursive: true, force: true });
  });

  function managedIdForWorkspacePath(workspacePath: string): string {
    return createHash('sha1')
      .update(path.resolve(workspace, workspacePath))
      .digest('hex')
      .slice(0, 16);
  }

  async function buildPublishBatch(options: {
    sessionId: string;
    workspacePath: string;
    sourceHtml: string;
    turnId: string;
    title?: string;
    toolCallId?: string;
  }): Promise<SessionArtifactInput[]> {
    const uuid = randomUUID();
    const dir = path.join(runtime, 'artifacts', 'snapshots', uuid);
    const refsDir = path.join(dir, 'references');
    await fs.mkdir(refsDir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'index.html'),
      options.sourceHtml,
      'utf8',
    );
    await fs.writeFile(
      path.join(
        refsDir,
        createHash('sha256').update(options.sessionId).digest('hex'),
      ),
      '',
    );
    const managedId = managedIdForWorkspacePath(options.workspacePath);
    const publishedUrl = pathToFileURL(
      path.join(runtime, 'artifacts', managedId, 'index.html'),
    ).href;
    const sha256 = createHash('sha256')
      .update(options.sourceHtml, 'utf8')
      .digest('hex');
    const snapshotUrl = pathToFileURL(path.join(dir, 'index.html')).href;
    const toolCallId = options.toolCallId ?? `pub-${uuid}`;
    return [
      {
        kind: 'html',
        storage: 'published',
        source: 'tool',
        toolName: 'artifact',
        toolCallId,
        turnId: options.turnId,
        title: options.title ?? 'Report',
        managedId,
        url: publishedUrl,
        mimeType: 'text/html',
        sizeBytes: Buffer.byteLength(options.sourceHtml, 'utf8'),
        metadata: {
          [PUBLISHED_CONTENT_SHA256_METADATA_KEY]: sha256,
        },
      },
      {
        kind: 'html',
        storage: 'published',
        source: 'tool',
        toolName: 'artifact',
        toolCallId,
        turnId: options.turnId,
        title: options.title ?? 'Report',
        managedId: `preview-${uuid}`,
        url: snapshotUrl,
        mimeType: 'text/html',
        sizeBytes: Buffer.byteLength(options.sourceHtml, 'utf8'),
        metadata: {
          artifactType: 'web_preview_snapshot',
          'qwen.snapshot.references': 1,
          publishedUrl,
          [PUBLISHED_CONTENT_SHA256_METADATA_KEY]: sha256,
          [PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY]: options.workspacePath,
          [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: sha256,
        },
      },
    ];
  }

  it('keeps workspace source and saved snapshot separate, stamps sourceArtifactId/revision, and preserves the link across restore and cross-turn republish', async () => {
    const sessionId = 'session-linked-report';
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: runtime,
      persistence: {
        recordEvent: async (payload) => {
          events.push(payload);
        },
        recordSnapshot: async () => {},
      },
    });

    const v1 = '<!doctype html><html><body><h1>V1</h1></body></html>';
    const reportFile = path.join(workspace, 'report.html');
    await fs.writeFile(reportFile, v1, 'utf8');

    // Turn 1: write + publish report.html
    await store.upsertMany([
      {
        title: 'report.html',
        kind: 'html',
        storage: 'workspace',
        workspacePath: 'report.html',
        source: 'tool',
        toolName: 'write_file',
        toolCallId: 'write-1',
        turnId: 'turn-1',
      },
    ]);
    await store.upsertMany(
      await buildPublishBatch({
        sessionId,
        workspacePath: 'report.html',
        sourceHtml: v1,
        turnId: 'turn-1',
        toolCallId: 'pub-1',
      }),
      { trustedPublisher: true },
    );

    const afterTurn1 = (await store.list()).artifacts;
    const wsAfterTurn1 = afterTurn1.find((a) => a.storage === 'workspace');
    const snap1 = afterTurn1.find(
      (a) => a.metadata?.['artifactType'] === 'web_preview_snapshot',
    );
    expect(wsAfterTurn1).toBeDefined();
    expect(wsAfterTurn1?.workspacePath).toBe('report.html');
    expect(snap1).toBeDefined();
    expect(snap1?.metadata).toMatchObject({
      [PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY]: 'report.html',
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: wsAfterTurn1!.id,
      [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 1,
      [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: createHash('sha256')
        .update(v1, 'utf8')
        .digest('hex'),
    });

    // Turn 2: edit + republish report.html
    const v2 = '<!doctype html><html><body><h1>V2 updated</h1></body></html>';
    await fs.writeFile(reportFile, v2, 'utf8');
    await store.upsertMany([
      {
        title: 'report.html',
        kind: 'html',
        storage: 'workspace',
        workspacePath: 'report.html',
        source: 'tool',
        toolName: 'edit',
        toolCallId: 'edit-2',
        turnId: 'turn-2',
      },
    ]);
    await store.upsertMany(
      await buildPublishBatch({
        sessionId,
        workspacePath: 'report.html',
        sourceHtml: v2,
        turnId: 'turn-2',
        toolCallId: 'pub-2',
      }),
      { trustedPublisher: true },
    );

    // Reopen conversation by rebuilding persisted events into a fresh store.
    const rebuilt = rebuildSessionArtifactSnapshot(
      events.map((payload) => ({
        type: 'system',
        subtype: 'session_artifact_event',
        sessionId,
        systemPayload: payload,
      })),
    );
    const restoredStore = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: runtime,
    });
    expect(await restoredStore.restore(rebuilt)).toEqual([]);

    const restored = (await restoredStore.list()).artifacts;
    const restoredWs = restored.find((a) => a.storage === 'workspace');
    const restoredSnapshots = restored.filter(
      (a) => a.metadata?.['artifactType'] === 'web_preview_snapshot',
    );
    expect(restoredWs).toMatchObject({
      id: wsAfterTurn1!.id,
      workspacePath: 'report.html',
      revision: 2,
      status: 'available',
    });
    expect(restoredWs?.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY]).toBe(
      createHash('sha256').update(v2, 'utf8').digest('hex'),
    );
    expect(restoredSnapshots).toHaveLength(2);
    const restoredSnap1 = restoredSnapshots.find((s) => s.turnId === 'turn-1');
    const restoredSnap2 = restoredSnapshots.find((s) => s.turnId === 'turn-2');
    expect(restoredSnap1?.metadata).toMatchObject({
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: wsAfterTurn1!.id,
      [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 1,
      [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: createHash('sha256')
        .update(v1, 'utf8')
        .digest('hex'),
    });
    expect(restoredSnap2?.metadata).toMatchObject({
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: wsAfterTurn1!.id,
      [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 2,
      [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: createHash('sha256')
        .update(v2, 'utf8')
        .digest('hex'),
    });
  });

  it('saves the snapshot without a link when the file is unregistered, concurrently edited, or written in a different turn', async () => {
    const sessionId = 'session-unverified-links';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: runtime,
    });

    // 1. Unregistered temporary file (record_as_artifact: false)
    const tmpHtml = '<p>temp fragment</p>';
    await fs.writeFile(
      path.join(workspace, 'tmp_fragment.html'),
      tmpHtml,
      'utf8',
    );
    await store.upsertMany(
      await buildPublishBatch({
        sessionId,
        workspacePath: 'tmp_fragment.html',
        sourceHtml: tmpHtml,
        turnId: 'turn-1',
      }),
      { trustedPublisher: true },
    );

    // 2. Concurrent edit: registered content differs from published source bytes
    const reportPath = path.join(workspace, 'concurrent.html');
    await fs.writeFile(reportPath, '<p>recorded</p>', 'utf8');
    await store.upsertMany([
      {
        title: 'concurrent.html',
        kind: 'html',
        storage: 'workspace',
        workspacePath: 'concurrent.html',
        source: 'tool',
        toolName: 'write_file',
        turnId: 'turn-2',
      },
    ]);
    await store.upsertMany(
      await buildPublishBatch({
        sessionId,
        workspacePath: 'concurrent.html',
        sourceHtml: '<p>edited concurrently</p>',
        turnId: 'turn-2',
      }),
      { trustedPublisher: true },
    );

    // 3. Different turn: source registered in turn-3, published in turn-4
    const olderHtml = '<p>older turn</p>';
    await fs.writeFile(path.join(workspace, 'older.html'), olderHtml, 'utf8');
    await store.upsertMany([
      {
        title: 'older.html',
        kind: 'html',
        storage: 'workspace',
        workspacePath: 'older.html',
        source: 'tool',
        toolName: 'write_file',
        turnId: 'turn-3',
      },
    ]);
    await store.upsertMany(
      await buildPublishBatch({
        sessionId,
        workspacePath: 'older.html',
        sourceHtml: olderHtml,
        turnId: 'turn-4',
      }),
      { trustedPublisher: true },
    );

    const snapshots = (await store.list()).artifacts.filter(
      (a) => a.metadata?.['artifactType'] === 'web_preview_snapshot',
    );
    expect(snapshots).toHaveLength(3);
    for (const snapshot of snapshots) {
      expect(snapshot.metadata).not.toHaveProperty(
        PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY,
      );
      expect(snapshot.metadata).not.toHaveProperty(
        PUBLISHED_SOURCE_REVISION_METADATA_KEY,
      );
      expect(snapshot.metadata).not.toHaveProperty(
        PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY,
      );
      expect(snapshot.metadata).not.toHaveProperty(
        PUBLISHED_SOURCE_SHA256_METADATA_KEY,
      );
    }
  });

  it('keeps a preview unlinked if the file changes after the publisher read', async () => {
    const sessionId = 'source-race';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: runtime,
    });
    const workspacePath = 'report.html';
    const file = path.join(workspace, workspacePath);
    const sourceHtml = '<p>v1</p>';
    await fs.writeFile(file, sourceHtml);
    await store.upsertMany([
      {
        title: workspacePath,
        kind: 'html',
        storage: 'workspace',
        workspacePath,
        source: 'tool',
        toolName: 'write_file',
        turnId: 'one',
      },
    ]);
    const batch = await buildPublishBatch({
      sessionId,
      workspacePath,
      sourceHtml,
      turnId: 'one',
    });
    await fs.writeFile(file, '<p>v2</p>');
    await store.upsertMany(batch, { trustedPublisher: true });
    const { artifacts } = await store.list();
    expect(artifacts.some((a) => a.storage === 'workspace')).toBe(true);
    const snapshot = artifacts.find(
      (a) => a.metadata?.['artifactType'] === 'web_preview_snapshot',
    );
    expect(snapshot?.metadata).toBeDefined();
    expect(snapshot?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY,
    );
  });

  it('can register and link a file after an earlier standalone preview', async () => {
    const sessionId = 'standalone-first';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: runtime,
    });
    const workspacePath = 'report.html';
    const sourceHtml = '<p>report</p>';
    await fs.writeFile(path.join(workspace, workspacePath), sourceHtml);
    const report = { sessionId, workspacePath, sourceHtml };
    await store.upsertMany(
      await buildPublishBatch({ ...report, turnId: 'one' }),
      { trustedPublisher: true },
    );
    await store.upsertMany([
      {
        title: workspacePath,
        kind: 'html',
        storage: 'workspace',
        workspacePath,
        source: 'tool',
        toolName: 'write_file',
        turnId: 'two',
      },
    ]);
    await store.upsertMany(
      await buildPublishBatch({ ...report, turnId: 'two' }),
      { trustedPublisher: true },
    );
    const { artifacts } = await store.list();
    const source = artifacts.find((a) => a.storage === 'workspace');
    expect(source).toBeDefined();
    const previews = artifacts.filter(
      (a) => a.metadata?.['artifactType'] === 'web_preview_snapshot',
    );
    expect(previews).toHaveLength(2);
    expect(
      previews.find((p) => p.turnId === 'one')?.metadata,
    ).not.toHaveProperty(PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY);
    expect(
      previews.find((p) => p.turnId === 'two')?.metadata?.[
        PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY
      ],
    ).toBe(source?.id);
  });

  it('strips spoofed source-link metadata from untrusted callers and strips store-owned keys from tool input', async () => {
    const sessionId = 'session-trust-boundary';
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      runtimeBaseDir: runtime,
    });
    await fs.writeFile(
      path.join(workspace, 'report.html'),
      '<p>v1</p>',
      'utf8',
    );

    // Untrusted client artifact attempting to spoof source-link metadata
    const clientRes = await store.upsertMany(
      [
        {
          title: 'Spoofed link',
          kind: 'html',
          storage: 'external_url',
          url: 'https://example.com/spoof',
          source: 'client',
          metadata: {
            [PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY]: 'report.html',
            [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: 'b'.repeat(64),
            [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: 'forged-id',
            [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 99,
          },
        },
      ],
      { strict: true },
    );
    const clientArtifact = clientRes.changes[0]?.artifact;
    expect(clientArtifact?.metadata).toBeUndefined();

    // Even a trusted publisher cannot inject store-owned sourceArtifactId/sourceRevision
    const batch = await buildPublishBatch({
      sessionId,
      workspacePath: 'report.html',
      sourceHtml: '<p>v1</p>',
      turnId: 'turn-1',
    });
    batch[1]!.metadata = {
      ...batch[1]!.metadata,
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: 'forged-id',
      [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 99,
    };
    await store.upsertMany(batch, { trustedPublisher: true });
    const snapshot = (await store.list()).artifacts.find(
      (a) => a.metadata?.['artifactType'] === 'web_preview_snapshot',
    );
    // No workspace artifact was registered, so forged store-owned keys must not survive.
    expect(snapshot?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY,
    );
    expect(snapshot?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_REVISION_METADATA_KEY,
    );
  });
});
