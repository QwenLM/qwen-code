/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import type { WebShellSessionArtifact } from './session-artifact-contract';
import {
  getArtifactsByTurn,
  getFileChangesByTurn,
} from './turnOutputSelectors';

type ToolGroupMessage = Extract<Message, { role: 'tool_group' }>;

const SHA_V1 = '1'.repeat(64);
const SHA_V2 = '2'.repeat(64);

function userMessage(id: string, content: string, promptId?: string): Message {
  return { id, role: 'user', content, ...(promptId ? { promptId } : {}) };
}

function toolGroup(id: string, tools: ACPToolCall[]): ToolGroupMessage {
  return { id, role: 'tool_group', tools };
}

function workspaceHtml(
  overrides: Partial<DaemonSessionArtifact> & {
    id: string;
    workspacePath: string;
  },
): DaemonSessionArtifact {
  const { metadata, ...rest } = overrides;
  return {
    kind: 'html',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: overrides.workspacePath.split('/').at(-1) ?? 'report.html',
    toolName: 'write_file',
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-12-22T02:00:00.000Z',
    updatedAt: '2026-12-22T02:00:00.000Z',
    ...rest,
    ...(metadata ? { metadata } : {}),
  };
}

function linkedSnapshot(
  overrides: Partial<WebShellSessionArtifact> & {
    id: string;
    publishedUrl: string;
    sourceWorkspacePath?: string;
    sourceArtifactId?: string;
    sourceSha256?: string;
    sourceRevision?: number;
  },
): WebShellSessionArtifact {
  const {
    publishedUrl,
    sourceWorkspacePath,
    sourceArtifactId,
    sourceSha256,
    sourceRevision,
    metadata,
    ...rest
  } = overrides;
  return {
    kind: 'html',
    storage: 'published',
    source: 'tool',
    status: 'available',
    title: 'Report',
    toolName: 'artifact',
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-12-22T02:00:01.000Z',
    updatedAt: '2026-12-22T02:00:01.000Z',
    url: `file:///runtime/artifacts/snapshots/${overrides.id}/index.html`,
    ...rest,
    metadata: {
      artifactType: 'web_preview_snapshot',
      publishedUrl,
      ...(sourceWorkspacePath
        ? { 'qwen.published.sourceWorkspacePath': sourceWorkspacePath }
        : {}),
      ...(sourceArtifactId
        ? { 'qwen.published.sourceArtifactId': sourceArtifactId }
        : {}),
      ...(sourceSha256 ? { 'qwen.published.sourceSha256': sourceSha256 } : {}),
      ...(sourceRevision !== undefined
        ? { 'qwen.published.sourceRevision': sourceRevision }
        : {}),
      ...metadata,
    },
  };
}

describe('getArtifactsByTurn explicit source-to-snapshot grouping', () => {
  it('groups one workspace HTML file and its explicitly linked saved preview into one turn output without mutating inputs', () => {
    const publishedUrl = 'file:///runtime/artifacts/report-1/index.html';
    const messages = [
      userMessage('u1', 'Create report.html and preview it', 'turn-1'),
      toolGroup('tg1', [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: '/ws/report.html', content: '<h1>v1</h1>' },
        },
        { callId: 'pub-1', toolName: 'artifact', status: 'completed' },
      ]),
    ];
    const source = workspaceHtml({
      id: 'ws-report',
      workspacePath: 'report.html',
      turnId: 'turn-1',
      revision: 1,
      toolCallId: 'write-1',
      metadata: { 'qwen.workspace.sha256': SHA_V1 },
    });
    const localPublished: DaemonSessionArtifact = {
      id: 'pub-local',
      kind: 'html',
      storage: 'published',
      source: 'tool',
      status: 'available',
      title: 'Report',
      toolCallId: 'pub-1',
      toolName: 'artifact',
      turnId: 'turn-1',
      url: publishedUrl,
      retention: 'ephemeral',
      clientRetained: false,
      createdAt: '2026-12-22T02:00:01.000Z',
      updatedAt: '2026-12-22T02:00:01.000Z',
    };
    const snapshot = linkedSnapshot({
      id: 'snap-report',
      turnId: 'turn-1',
      toolCallId: 'pub-1',
      publishedUrl,
      sourceWorkspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      sourceSha256: SHA_V1,
      sourceRevision: 1,
    });

    const byTurn = getArtifactsByTurn(
      messages,
      [source, localPublished, snapshot],
      '/ws',
    );
    const items = byTurn.get('u1') ?? [];
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe('snap-report');
    expect(items[0]?.linkedSource).toEqual({
      artifact: source,
      workspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      sourceRevision: 1,
      sourceSha256: SHA_V1,
      state: 'current',
    });
    // Input objects remain untouched.
    expect('linkedSource' in snapshot).toBe(false);

    // File-change selector still recognizes report.html as an artifact.
    const changes = getFileChangesByTurn(messages, byTurn, '/ws').get('u1');
    expect(changes?.[0]?.isArtifact).toBe(true);
  });

  it('marks earlier turn source state as changed after a later-turn edit and republish while keeping each turn preview distinct', () => {
    const publishedUrl = 'file:///runtime/artifacts/report-1/index.html';
    const messages = [
      userMessage('u1', 'Create report.html', 'turn-1'),
      toolGroup('tg1', [
        { callId: 'write-1', toolName: 'write_file', status: 'completed' },
        { callId: 'pub-1', toolName: 'artifact', status: 'completed' },
      ]),
      userMessage('u2', 'Update report.html', 'turn-2'),
      toolGroup('tg2', [
        { callId: 'edit-2', toolName: 'edit', status: 'completed' },
        { callId: 'pub-2', toolName: 'artifact', status: 'completed' },
      ]),
    ];
    const source = workspaceHtml({
      id: 'ws-report',
      workspacePath: 'report.html',
      revision: 2,
      turnAttributions: [
        {
          turnId: 'turn-1',
          action: 'created',
          revision: 1,
          updatedAt: '2026-12-22T02:00:00.000Z',
        },
        {
          turnId: 'turn-2',
          action: 'updated',
          revision: 2,
          updatedAt: '2026-12-22T02:05:00.000Z',
        },
      ],
      metadata: { 'qwen.workspace.sha256': SHA_V2 },
    });
    const snap1 = linkedSnapshot({
      id: 'snap-v1',
      turnId: 'turn-1',
      toolCallId: 'pub-1',
      publishedUrl,
      sourceWorkspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      sourceSha256: SHA_V1,
      sourceRevision: 1,
    });
    const snap2 = linkedSnapshot({
      id: 'snap-v2',
      turnId: 'turn-2',
      toolCallId: 'pub-2',
      publishedUrl,
      sourceWorkspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      sourceSha256: SHA_V2,
      sourceRevision: 2,
    });

    const byTurn = getArtifactsByTurn(messages, [source, snap1, snap2]);
    const turn1Items = byTurn.get('u1') ?? [];
    const turn2Items = byTurn.get('u2') ?? [];
    expect(turn1Items.map((item) => item.id)).toEqual(['snap-v1']);
    expect(turn1Items[0]?.linkedSource?.state).toBe('changed');
    expect(turn2Items.map((item) => item.id)).toEqual(['snap-v2']);
    expect(turn2Items[0]?.linkedSource?.state).toBe('current');
  });

  it('marks linked source as missing when the workspace file is missing or vanished while keeping the saved preview', () => {
    const publishedUrl = 'file:///runtime/artifacts/report-1/index.html';
    const messages = [userMessage('u1', 'Publish report.html', 'turn-1')];
    const snap = linkedSnapshot({
      id: 'snap-1',
      turnId: 'turn-1',
      publishedUrl,
      sourceWorkspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      sourceSha256: SHA_V1,
      sourceRevision: 1,
    });

    // Case 1: workspace record still listed with status === 'missing'
    const missingSource = workspaceHtml({
      id: 'ws-report',
      workspacePath: 'report.html',
      turnId: 'turn-1',
      status: 'missing',
    });
    const withMissingRecord = getArtifactsByTurn(messages, [
      missingSource,
      snap,
    ]).get('u1');
    expect(withMissingRecord).toHaveLength(1);
    expect(withMissingRecord?.[0]?.id).toBe('snap-1');
    expect(withMissingRecord?.[0]?.linkedSource).toMatchObject({
      artifact: missingSource,
      workspacePath: 'report.html',
      state: 'missing',
    });

    // Case 2: auto-recorded workspace record vanished/evicted from artifacts list
    const withVanishedRecord = getArtifactsByTurn(messages, [snap]).get('u1');
    expect(withVanishedRecord).toHaveLength(1);
    expect(withVanishedRecord?.[0]?.id).toBe('snap-1');
    expect(withVanishedRecord?.[0]?.linkedSource).toMatchObject({
      workspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      state: 'missing',
    });
    expect(withVanishedRecord?.[0]?.linkedSource?.artifact).toBeUndefined();
  });

  it('keeps two distinct files in one turn as two separate cards even with identical contents and titles', () => {
    const messages = [userMessage('u1', 'Create two reports', 'turn-1')];
    const sourceA = workspaceHtml({
      id: 'ws-a',
      title: 'report.html',
      workspacePath: 'a/report.html',
      turnId: 'turn-1',
      metadata: { 'qwen.workspace.sha256': SHA_V1 },
    });
    const sourceB = workspaceHtml({
      id: 'ws-b',
      title: 'report.html',
      workspacePath: 'b/report.html',
      turnId: 'turn-1',
      metadata: { 'qwen.workspace.sha256': SHA_V1 },
    });
    const snapA = linkedSnapshot({
      id: 'snap-a',
      title: 'Report',
      turnId: 'turn-1',
      publishedUrl: 'file:///runtime/artifacts/a/index.html',
      sourceWorkspacePath: 'a/report.html',
      sourceArtifactId: 'ws-a',
      sourceSha256: SHA_V1,
      sourceRevision: 1,
    });
    const snapB = linkedSnapshot({
      id: 'snap-b',
      title: 'Report',
      turnId: 'turn-1',
      publishedUrl: 'file:///runtime/artifacts/b/index.html',
      sourceWorkspacePath: 'b/report.html',
      sourceArtifactId: 'ws-b',
      sourceSha256: SHA_V1,
      sourceRevision: 1,
    });

    const items = getArtifactsByTurn(messages, [
      sourceA,
      sourceB,
      snapA,
      snapB,
    ]).get('u1');
    expect(items).toHaveLength(2);
    expect(items?.map((item) => item.id)).toEqual(['snap-a', 'snap-b']);
    expect(items?.[0]?.linkedSource?.artifact?.id).toBe('ws-a');
    expect(items?.[1]?.linkedSource?.artifact?.id).toBe('ws-b');
  });

  it('leaves failed-publish sources accessible, unregistered snapshots standalone, and legacy unlinked records separate', () => {
    const messages = [userMessage('u1', 'Reports', 'turn-1')];
    const failedSource = workspaceHtml({
      id: 'ws-failed',
      workspacePath: 'failed.html',
      turnId: 'turn-1',
    });
    const unregisteredSnap = linkedSnapshot({
      id: 'snap-unregistered',
      title: 'Temp',
      turnId: 'turn-1',
      publishedUrl: 'file:///runtime/artifacts/tmp/index.html',
      // Written with record_as_artifact: false -> no sourceArtifactId and no ws record
      sourceWorkspacePath: 'tmp.html',
      sourceSha256: SHA_V1,
    });
    const legacySource = workspaceHtml({
      id: 'ws-legacy',
      workspacePath: 'legacy.html',
      turnId: 'turn-1',
    });
    const legacySnap = linkedSnapshot({
      id: 'snap-legacy',
      title: 'legacy.html',
      turnId: 'turn-1',
      publishedUrl: 'file:///runtime/artifacts/legacy/index.html',
    });

    const items = getArtifactsByTurn(messages, [
      failedSource,
      unregisteredSnap,
      legacySource,
      legacySnap,
    ]).get('u1');

    expect(items?.map((item) => item.id)).toEqual([
      'ws-failed',
      'snap-unregistered',
      'ws-legacy',
      'snap-legacy',
    ]);
    expect(items?.every((item) => item.linkedSource === undefined)).toBe(true);
  });

  it('keeps incomplete or mismatched links separate even when paths match', () => {
    const messages = [userMessage('u1', 'Publish', 'turn-1')];
    const source = workspaceHtml({
      id: 'ws-report',
      workspacePath: 'report.html',
      turnId: 'turn-1',
    });
    const snapshot = {
      id: 'snap',
      turnId: 'turn-1',
      publishedUrl: 'file:///runtime/artifacts/r/index.html',
      sourceWorkspacePath: 'report.html',
      sourceSha256: SHA_V1,
    };
    for (const preview of [
      linkedSnapshot(snapshot),
      linkedSnapshot({ ...snapshot, sourceArtifactId: source.id }),
      linkedSnapshot({
        ...snapshot,
        sourceArtifactId: source.id,
        sourceRevision: 1,
        sourceWorkspacePath: 'other.html',
      }),
      linkedSnapshot({
        ...snapshot,
        sourceArtifactId: source.id,
        sourceRevision: 1,
        sessionId: 'other',
      }),
    ]) {
      expect(getArtifactsByTurn(messages, [source, preview]).get('u1')).toEqual(
        [source, preview],
      );
    }
  });

  it('does not borrow a workspace source from a different turn', () => {
    const messages = [
      userMessage('u1', 'Write report.html', 'turn-1'),
      userMessage('u2', 'Publish report.html', 'turn-2'),
    ];
    const source = workspaceHtml({
      id: 'ws-report',
      workspacePath: 'report.html',
      turnId: 'turn-1',
      revision: 1,
      metadata: { 'qwen.workspace.sha256': SHA_V1 },
    });
    const snap = linkedSnapshot({
      id: 'snap-t2',
      turnId: 'turn-2',
      publishedUrl: 'file:///runtime/artifacts/r/index.html',
      sourceWorkspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      sourceSha256: SHA_V1,
      sourceRevision: 1,
    });

    const byTurn = getArtifactsByTurn(messages, [source, snap]);
    expect(byTurn.get('u1')?.map((item) => item.id)).toEqual(['ws-report']);
    expect(byTurn.get('u2')?.map((item) => item.id)).toEqual(['snap-t2']);
    expect(byTurn.get('u2')?.[0]?.linkedSource).toBeUndefined();
  });

  it('shows separate entries when multiple snapshots in one turn ambiguously target the same workspace source', () => {
    const publishedUrl = 'file:///runtime/artifacts/report-ambig/index.html';
    const messages = [userMessage('u1', 'Publish report.html', 'turn-1')];
    const source = workspaceHtml({
      id: 'ws-report',
      workspacePath: 'report.html',
      turnId: 'turn-1',
      revision: 1,
      metadata: { 'qwen.workspace.sha256': SHA_V1 },
    });
    const retainedSnap = linkedSnapshot({
      id: 'snap-retained',
      turnId: 'turn-1',
      clientRetained: true,
      publishedUrl,
      sourceWorkspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      sourceSha256: SHA_V1,
      sourceRevision: 1,
    });
    const latestSnap = linkedSnapshot({
      id: 'snap-latest',
      turnId: 'turn-1',
      publishedUrl,
      sourceWorkspacePath: 'report.html',
      sourceArtifactId: 'ws-report',
      sourceSha256: SHA_V1,
      sourceRevision: 1,
    });

    const items =
      getArtifactsByTurn(messages, [source, retainedSnap, latestSnap]).get(
        'u1',
      ) ?? [];
    expect(items.map((item) => item.id)).toEqual([
      'ws-report',
      'snap-retained',
      'snap-latest',
    ]);
    expect(items.every((item) => item.linkedSource === undefined)).toBe(true);
  });
});
