import { describe, expect, it } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { getArtifactsByTurn } from './turnOutputSelectors';

type ToolGroupMessage = Extract<Message, { role: 'tool_group' }>;

function userMessage(id: string, content: string, promptId?: string): Message {
  return { id, role: 'user', content, ...(promptId ? { promptId } : {}) };
}

function toolGroup(id: string, tools: ACPToolCall[]): ToolGroupMessage {
  return { id, role: 'tool_group', tools };
}

function savedSnapshot(
  overrides: Partial<DaemonSessionArtifact> & {
    id: string;
    publishedUrl?: string;
  },
): DaemonSessionArtifact {
  const { publishedUrl, metadata, ...rest } = overrides;
  return {
    kind: 'html',
    storage: 'published',
    source: 'tool',
    status: 'available',
    title: 'PR 21104：diff 作用域的生产目录形态守卫',
    toolName: 'artifact',
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-12-18T08:09:42.248Z',
    updatedAt: '2026-12-18T08:09:42.248Z',
    url: `file:///runtime/artifacts/snapshots/${overrides.id}/index.html`,
    ...rest,
    metadata: {
      artifactType: 'web_preview_snapshot',
      ...(publishedUrl !== undefined ? { publishedUrl } : {}),
      ...metadata,
    },
  };
}

describe('getArtifactsByTurn same-turn web_preview_snapshot deduplication', () => {
  it('collapses same-turn republish drafts for the same publishedUrl to the latest snapshot while keeping workspace artifacts', () => {
    const publishedUrl =
      'file:///home/user/.qwen/artifacts/166873ab91b6c8e1/index.html';
    const messages = [
      userMessage('u1', '生成中文 HTML 介绍 PR 21104', 'turn-1'),
      toolGroup('tg1', [
        { callId: 'write-1', toolName: 'write_file', status: 'completed' },
        { callId: 'pub-1', toolName: 'artifact', status: 'completed' },
        { callId: 'pub-2', toolName: 'artifact', status: 'completed' },
      ]),
    ];
    const sourceHtml = {
      id: 'ws-html',
      kind: 'html',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      title: 'pr21104-ste100.html',
      workspacePath: 'pr21104-ste100.html',
      toolCallId: 'write-1',
      toolName: 'write_file',
      turnId: 'turn-1',
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-12-18T08:08:01.000Z',
      updatedAt: '2026-12-18T08:10:23.000Z',
    } as DaemonSessionArtifact;
    const draft = savedSnapshot({
      id: 'snap-draft',
      turnId: 'turn-1',
      toolCallId: 'pub-1',
      publishedUrl,
      sizeBytes: 24316,
      createdAt: '2026-12-18T08:09:42.248Z',
      updatedAt: '2026-12-18T08:09:42.248Z',
    });
    const final = savedSnapshot({
      id: 'snap-final',
      turnId: 'turn-1',
      toolCallId: 'pub-2',
      publishedUrl,
      sizeBytes: 24399,
      createdAt: '2026-12-18T08:10:32.393Z',
      updatedAt: '2026-12-18T08:10:32.393Z',
    });
    const localLatest = {
      id: 'local-latest',
      kind: 'html',
      storage: 'published',
      source: 'tool',
      status: 'available',
      title: 'PR 21104：diff 作用域的生产目录形态守卫',
      toolCallId: 'pub-2',
      toolName: 'artifact',
      turnId: 'turn-1',
      url: publishedUrl,
      retention: 'ephemeral',
      clientRetained: false,
      createdAt: '2026-12-18T08:10:32.393Z',
      updatedAt: '2026-12-18T08:10:32.393Z',
    } as DaemonSessionArtifact;

    const grouped = getArtifactsByTurn(messages, [
      sourceHtml,
      draft,
      final,
      localLatest,
    ]);
    expect(grouped.get('u1')?.map((a) => a.id)).toEqual([
      'ws-html',
      'snap-final',
    ]);
  });

  it('picks the newer timestamp even when artifacts arrive out of order', () => {
    const publishedUrl = 'file:///runtime/artifacts/page/index.html';
    const messages = [
      userMessage('u1', 'build', 'turn-1'),
      toolGroup('tg1', [
        { callId: 'pub-1', toolName: 'artifact', status: 'completed' },
        { callId: 'pub-2', toolName: 'artifact', status: 'completed' },
      ]),
    ];
    const older = savedSnapshot({
      id: 'snap-1',
      turnId: 'turn-1',
      toolCallId: 'pub-1',
      publishedUrl,
      createdAt: '2026-12-18T08:09:00.000Z',
      updatedAt: '2026-12-18T08:09:00.000Z',
    });
    const newer = savedSnapshot({
      id: 'snap-2',
      turnId: 'turn-1',
      toolCallId: 'pub-2',
      publishedUrl,
      createdAt: '2026-12-18T08:10:00.000Z',
      updatedAt: '2026-12-18T08:10:00.000Z',
    });

    const grouped = getArtifactsByTurn(messages, [newer, older]);
    expect(grouped.get('u1')?.map((a) => a.id)).toEqual(['snap-2']);
  });

  it('falls back to message tool-call order when timestamps match', () => {
    const publishedUrl = 'file:///runtime/artifacts/page/index.html';
    const messages = [
      userMessage('u1', 'build', 'turn-1'),
      toolGroup('tg1', [
        { callId: 'pub-1', toolName: 'artifact', status: 'completed' },
      ]),
      toolGroup('tg2', [
        { callId: 'pub-2', toolName: 'artifact', status: 'completed' },
      ]),
    ];
    const sameTs = '2026-12-18T08:10:00.000Z';
    const first = savedSnapshot({
      id: 'snap-1',
      turnId: 'turn-1',
      toolCallId: 'pub-1',
      publishedUrl,
      createdAt: sameTs,
      updatedAt: sameTs,
    });
    const second = savedSnapshot({
      id: 'snap-2',
      turnId: 'turn-1',
      toolCallId: 'pub-2',
      publishedUrl,
      createdAt: sameTs,
      updatedAt: sameTs,
    });

    expect(
      getArtifactsByTurn(messages, [second, first])
        .get('u1')
        ?.map((a) => a.id),
    ).toEqual(['snap-2']);
  });

  it('preserves cross-turn versions, distinct publishedUrls, missing publishedUrl, hosted live links, and client-retained snapshots', () => {
    const messages = [
      userMessage('u1', 'build', 'turn-1'),
      toolGroup('tg1', [
        { callId: 'pub-a1', toolName: 'artifact', status: 'completed' },
        { callId: 'pub-a2', toolName: 'artifact', status: 'completed' },
        { callId: 'pub-b1', toolName: 'artifact', status: 'completed' },
        { callId: 'pub-no-url-1', toolName: 'artifact', status: 'completed' },
        { callId: 'pub-no-url-2', toolName: 'artifact', status: 'completed' },
        { callId: 'pub-ret-1', toolName: 'artifact', status: 'completed' },
        { callId: 'pub-ret-2', toolName: 'artifact', status: 'completed' },
      ]),
      userMessage('u2', 'revise', 'turn-2'),
      toolGroup('tg2', [
        { callId: 'pub-a3', toolName: 'artifact', status: 'completed' },
      ]),
    ];

    const hostedUrl = 'https://example.com/artifacts/page-a';
    const pageBUrl = 'file:///runtime/artifacts/page-b/index.html';
    const retainedUrl = 'file:///runtime/artifacts/retained/index.html';

    const artifacts: DaemonSessionArtifact[] = [
      savedSnapshot({
        id: 't1-a1',
        turnId: 'turn-1',
        toolCallId: 'pub-a1',
        publishedUrl: hostedUrl,
        updatedAt: '2026-12-18T08:01:00.000Z',
      }),
      savedSnapshot({
        id: 't1-a2',
        turnId: 'turn-1',
        toolCallId: 'pub-a2',
        publishedUrl: hostedUrl,
        updatedAt: '2026-12-18T08:02:00.000Z',
      }),
      {
        id: 't1-a-live',
        kind: 'html',
        storage: 'published',
        source: 'tool',
        status: 'available',
        title: 'Live page A',
        toolCallId: 'pub-a2',
        toolName: 'artifact',
        turnId: 'turn-1',
        url: hostedUrl,
        retention: 'restorable',
        clientRetained: false,
        createdAt: '2026-12-18T08:02:00.000Z',
        updatedAt: '2026-12-18T08:02:00.000Z',
      },
      savedSnapshot({
        id: 't1-b1',
        turnId: 'turn-1',
        toolCallId: 'pub-b1',
        publishedUrl: pageBUrl,
        updatedAt: '2026-12-18T08:03:00.000Z',
      }),
      savedSnapshot({
        id: 't1-nourl-1',
        turnId: 'turn-1',
        toolCallId: 'pub-no-url-1',
        updatedAt: '2026-12-18T08:04:00.000Z',
      }),
      savedSnapshot({
        id: 't1-nourl-2',
        turnId: 'turn-1',
        toolCallId: 'pub-no-url-2',
        publishedUrl: '',
        updatedAt: '2026-12-18T08:05:00.000Z',
      }),
      savedSnapshot({
        id: 't1-ret-1',
        turnId: 'turn-1',
        toolCallId: 'pub-ret-1',
        publishedUrl: retainedUrl,
        clientRetained: true,
        updatedAt: '2026-12-18T08:06:00.000Z',
      }),
      savedSnapshot({
        id: 't1-ret-2',
        turnId: 'turn-1',
        toolCallId: 'pub-ret-2',
        publishedUrl: retainedUrl,
        updatedAt: '2026-12-18T08:07:00.000Z',
      }),
      {
        id: 't1-ret-local',
        kind: 'html',
        storage: 'published',
        source: 'tool',
        status: 'available',
        title: 'Retained local',
        toolCallId: 'pub-ret-2',
        toolName: 'artifact',
        turnId: 'turn-1',
        url: retainedUrl,
        retention: 'ephemeral',
        clientRetained: false,
        createdAt: '2026-12-18T08:07:00.000Z',
        updatedAt: '2026-12-18T08:07:00.000Z',
      },
      savedSnapshot({
        id: 't2-a3',
        turnId: 'turn-2',
        toolCallId: 'pub-a3',
        publishedUrl: hostedUrl,
        updatedAt: '2026-12-18T08:10:00.000Z',
      }),
    ];

    const grouped = getArtifactsByTurn(messages, artifacts);
    expect(grouped.get('u1')?.map((a) => a.id)).toEqual([
      't1-a2',
      't1-a-live',
      't1-b1',
      't1-nourl-1',
      't1-nourl-2',
      't1-ret-1',
      't1-ret-2',
    ]);
    expect(grouped.get('u2')?.map((a) => a.id)).toEqual(['t2-a3']);
  });

  it('still omits the local file:// publication card when the only snapshot in the turn is clientRetained', () => {
    const publishedUrl = 'file:///runtime/artifacts/only-retained/index.html';
    const messages = [
      userMessage('u1', 'build', 'turn-1'),
      toolGroup('tg1', [
        { callId: 'pub-1', toolName: 'artifact', status: 'completed' },
      ]),
    ];
    const retained = savedSnapshot({
      id: 'snap-retained',
      turnId: 'turn-1',
      toolCallId: 'pub-1',
      publishedUrl,
      clientRetained: true,
    });
    const localLatest = {
      id: 'local-latest',
      kind: 'html',
      storage: 'published',
      source: 'tool',
      status: 'available',
      title: 'Local',
      toolCallId: 'pub-1',
      toolName: 'artifact',
      turnId: 'turn-1',
      url: publishedUrl,
      retention: 'ephemeral',
      clientRetained: false,
      createdAt: '2026-12-18T08:09:42.248Z',
      updatedAt: '2026-12-18T08:09:42.248Z',
    } as DaemonSessionArtifact;

    expect(
      getArtifactsByTurn(messages, [retained, localLatest])
        .get('u1')
        ?.map((a) => a.id),
    ).toEqual(['snap-retained']);
  });

  it('keeps the timestamped snapshot regardless of input order when the other lacks a valid timestamp', () => {
    const publishedUrl = 'file:///runtime/artifacts/mixed-ts/index.html';
    const messages = [userMessage('u1', 'build', 'turn-1')];
    const timestamped = savedSnapshot({
      id: 'snap-ts',
      turnId: 'turn-1',
      publishedUrl,
      createdAt: '2026-12-18T08:10:00.000Z',
      updatedAt: '2026-12-18T08:10:00.000Z',
    });
    const untimestamped = {
      ...savedSnapshot({
        id: 'snap-no-ts',
        turnId: 'turn-1',
        publishedUrl,
      }),
      createdAt: '',
      updatedAt: '',
    };

    expect(
      getArtifactsByTurn(messages, [timestamped, untimestamped])
        .get('u1')
        ?.map((a) => a.id),
    ).toEqual(['snap-ts']);
    expect(
      getArtifactsByTurn(messages, [untimestamped, timestamped])
        .get('u1')
        ?.map((a) => a.id),
    ).toEqual(['snap-ts']);
  });
});
