import { describe, expect, it } from 'vitest';
import {
  enrichScheduledTasksByTurn,
  getArtifactsByTurn,
  getFileChangesByTurn,
  getScheduledTasksByTurn,
} from './turnOutputSelectors';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import type { ACPToolCall, Message } from '../../adapters/types';
import type {
  DaemonSessionArtifact,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';

type ToolGroupMessage = Extract<Message, { role: 'tool_group' }>;

function userMessage(id: string, content: string): Message {
  return { id, role: 'user', content };
}

function toolGroup(id: string, tools: ACPToolCall[]): ToolGroupMessage {
  return { id, role: 'tool_group', tools };
}

describe('turnOutputSelectors', () => {
  it('associates a slash-command export with its turn through transcript metadata', () => {
    const descriptor = {
      kind: 'html',
      storage: 'workspace',
      title: 'export.html',
      workspacePath: 'export.html',
    };
    const blocks: DaemonTranscriptBlock[] = [
      { id: 'export-user', kind: 'user', text: '/export html' },
      {
        id: 'export-result',
        kind: 'assistant',
        text: 'Session exported to HTML: export.html',
        meta: { source: 'slash_command', sessionArtifacts: [descriptor] },
      },
      { id: 'next-user', kind: 'user', text: 'Next turn' },
    ].map((block) => ({
      ...block,
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    })) as DaemonTranscriptBlock[];
    const messages = transcriptBlocksToDaemonMessages(blocks);
    const artifact: DaemonSessionArtifact = {
      ...descriptor,
      kind: 'html',
      storage: 'workspace',
      id: 'export-artifact',
      source: 'client',
      status: 'available',
      retention: 'ephemeral',
      clientRetained: false,
      createdAt: '2026-09-16',
      updatedAt: '2026-09-16',
    };
    const byTurn = getArtifactsByTurn(messages, [artifact], '/workspace');
    expect(byTurn.get('export-user')).toEqual([artifact]);
    expect(byTurn.has('next-user')).toBe(false);
    expect(getArtifactsByTurn(messages, [], '/workspace').size).toBe(0);
  });

  it('keeps each saved version in its original turn and omits the matching local latest card', () => {
    const latestUrl = 'file:///tmp/publications/latest/index.html';
    const messages = [
      userMessage('u1', 'build'),
      toolGroup('t1', [
        { callId: 'publish-1', toolName: 'Artifact', status: 'completed' },
      ]),
      userMessage('u2', 'update'),
      toolGroup('t2', [
        { callId: 'publish-2', toolName: 'Artifact', status: 'completed' },
      ]),
      userMessage('u3', 'record latest link'),
      toolGroup('t3', [
        {
          callId: 'record',
          toolName: 'record_artifact',
          status: 'completed',
          args: { url: latestUrl },
        },
      ]),
    ];
    const first = {
      id: 'first',
      toolCallId: 'publish-1',
      storage: 'published',
      metadata: {
        artifactType: 'web_preview_snapshot',
        publishedUrl: latestUrl,
      },
    } as DaemonSessionArtifact;
    const second = { ...first, id: 'second', toolCallId: 'publish-2' };
    const latest = {
      id: 'latest',
      toolCallId: 'publish-2',
      storage: 'published',
      url: latestUrl,
    } as DaemonSessionArtifact;
    expect(
      getArtifactsByTurn(messages.slice(0, 4), [first, second, latest]).get(
        'u2',
      ),
    ).toEqual([second]);
    const grouped = getArtifactsByTurn(messages, [first, second, latest]);
    expect(grouped.get('u1')).toEqual([first]);
    expect(grouped.get('u2')).toEqual([second]);
    expect(grouped.get('u3')).toEqual([latest]);
  });

  it('keeps the matching latest card when its published page is browser-openable', () => {
    const messages = [
      userMessage('u1', 'build'),
      toolGroup('t1', [
        { callId: 'publish-1', toolName: 'Artifact', status: 'completed' },
      ]),
      userMessage('u2', 'update'),
      toolGroup('t2', [
        { callId: 'publish-2', toolName: 'Artifact', status: 'completed' },
      ]),
    ];
    const first = {
      id: 'first',
      toolCallId: 'publish-1',
      storage: 'published',
      metadata: {
        artifactType: 'web_preview_snapshot',
        publishedUrl: 'https://example.com/latest',
      },
    } as DaemonSessionArtifact;
    const second = { ...first, id: 'second', toolCallId: 'publish-2' };
    const latest = {
      id: 'latest',
      toolCallId: 'publish-2',
      storage: 'published',
      url: 'https://example.com/latest',
    } as DaemonSessionArtifact;
    const grouped = getArtifactsByTurn(messages, [first, second, latest]);
    expect(grouped.get('u1')).toEqual([first]);
    expect(grouped.get('u2')).toEqual([second, latest]);
  });

  it('attaches expanded directory files to the recorded folder turn', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'scheduler_timeline_daily' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        title: 'day1.xlsx',
        workspacePath: 'scheduler_timeline_daily/day1.xlsx',
      },
      {
        id: 'artifact-2',
        title: 'day2.xlsx',
        workspacePath: 'scheduler_timeline_daily/nested/day2.xlsx',
      },
    ] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('u1')).toEqual(
      artifacts,
    );
  });

  it('does not attach later artifacts under a previously recorded directory', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports' },
        },
      ]),
      userMessage('u2', 'write summary'),
      toolGroup('tg2', [
        {
          callId: 'call-2',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'reports/summary.csv' },
        },
      ]),
    ];
    const expanded = {
      id: 'artifact-1',
      workspacePath: 'reports/day1.xlsx',
      toolCallId: 'call-1',
    };
    const later = {
      id: 'artifact-2',
      workspacePath: 'reports/summary.csv',
      toolCallId: 'call-2',
    };
    const artifacts = [expanded, later] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('u1')).toEqual([
      expanded,
    ]);
    expect(getArtifactsByTurn(messages, artifacts).get('u2')).toEqual([later]);
  });

  it('ignores a failed record_artifact when grouping by directory prefix', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'failed',
          args: { workspacePath: 'reports' },
        },
      ]),
      userMessage('u2', 'write summary'),
      toolGroup('tg2', [
        {
          callId: 'call-2',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'reports/summary.csv' },
        },
      ]),
    ];
    const later = {
      id: 'artifact-2',
      workspacePath: 'reports/summary.csv',
      toolCallId: 'call-2',
    } as DaemonSessionArtifact;

    expect(getArtifactsByTurn(messages, [later]).get('u1')).toBeUndefined();
    expect(getArtifactsByTurn(messages, [later]).get('u2')).toEqual([later]);
  });

  it('does not treat a sibling path as a recorded directory child', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        workspacePath: 'reports-old/summary.xlsx',
      },
    ] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('u1')).toBeUndefined();
  });

  it('groups expanded directory children through the workspace cwd', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: '/workspace/project/reports' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        workspacePath: 'reports/day1.xlsx',
      },
    ] as DaemonSessionArtifact[];

    expect(
      getArtifactsByTurn(messages, artifacts, '/workspace/project').get('u1'),
    ).toEqual(artifacts);
  });

  it('groups artifacts by the turn that recorded them', () => {
    const messages = [
      userMessage('u1', 'make report'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports/a.html' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        title: 'Report',
        workspacePath: 'reports/a.html',
      },
    ] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('u1')).toEqual(
      artifacts,
    );
  });

  it('also shows a recorded workspace artifact in the turn that last wrote it', () => {
    const messages = [
      userMessage('u1', 'record notes'),
      toolGroup('tg1', [
        {
          callId: 'record-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'notes.md' },
        },
      ]),
      userMessage('u2', 'tidy notes'),
      toolGroup('tg2', [
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'notes.md' },
        },
      ]),
    ];
    const artifact = {
      id: 'notes',
      storage: 'workspace',
      workspacePath: 'notes.md',
      toolCallId: 'edit-2',
    } as DaemonSessionArtifact;

    const byTurn = getArtifactsByTurn(messages, [artifact]);
    expect(byTurn.get('u1')).toEqual([artifact]);
    expect(byTurn.get('u2')).toEqual([artifact]);
    expect(getFileChangesByTurn(messages, byTurn).get('u2')).toEqual([
      expect.objectContaining({ path: 'notes.md', isArtifact: true }),
    ]);
  });

  it('keeps a recorded published artifact out of the turn that produced it', () => {
    const messages = [
      userMessage('u1', 'publish'),
      toolGroup('tg1', [
        { callId: 'publish-1', toolName: 'Artifact', status: 'completed' },
      ]),
      userMessage('u2', 'record link'),
      toolGroup('tg2', [
        {
          callId: 'record-2',
          toolName: 'record_artifact',
          status: 'completed',
          args: { url: 'https://example.com/page' },
        },
      ]),
    ];
    const artifact = {
      id: 'page',
      storage: 'published',
      url: 'https://example.com/page',
      toolCallId: 'publish-1',
    } as DaemonSessionArtifact;

    const byTurn = getArtifactsByTurn(messages, [artifact]);
    expect(byTurn.has('u1')).toBe(false);
    expect(byTurn.get('u2')).toEqual([artifact]);
  });

  it('merges multiple edits for the same file in one turn', () => {
    const messages = [
      userMessage('u1', 'edit file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\n',
            newContent: 'one\ntwo\n',
            diffStat: { model_added_lines: 1, model_removed_lines: 0 },
          },
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\ntwo\n',
            newContent: 'one\ntwo\nthree\n',
            diffStat: { model_added_lines: 1, model_removed_lines: 0 },
          },
        },
      ]),
    ];

    const changes = getFileChangesByTurn(messages, new Map()).get('u1');
    expect(changes).toHaveLength(1);
    expect(changes?.[0]).toMatchObject({
      path: 'src/app.ts',
      additions: 2,
      deletions: 0,
    });
    expect(changes?.[0]?.diffs).toEqual([
      {
        oldText: 'one\n',
        newText: 'one\ntwo\nthree\n',
        fullContent: true,
      },
    ]);
  });

  it('uses final full-content diff stats for repeated edits', () => {
    const messages = [
      userMessage('u1', 'edit file twice'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\n',
            newContent: 'one\ntwo\n',
            diffStat: { model_added_lines: 1, model_removed_lines: 0 },
          },
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\ntwo\n',
            newContent: 'one\n',
            diffStat: { model_added_lines: 0, model_removed_lines: 1 },
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      additions: 0,
      deletions: 0,
    });
    expect(change?.diffs).toEqual([
      {
        oldText: 'one\n',
        newText: 'one\n',
        fullContent: true,
      },
    ]);
  });

  it('omits stats for repeated partial diffs without full content', () => {
    const messages = [
      userMessage('u1', 'edit file twice'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\n', newText: 'one\ntwo\n' }],
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\ntwo\n', newText: 'one\n' }],
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.additions).toBeUndefined();
    expect(change?.deletions).toBeUndefined();
    expect(change?.diffs).toEqual([
      { oldText: 'one\n', newText: 'one\ntwo\n' },
      { oldText: 'one\ntwo\n', newText: 'one\n' },
    ]);
  });

  it('keeps an intact unified patch when saved file bodies were truncated', () => {
    const fileDiff =
      '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new';
    const messages = [
      userMessage('u1', 'edit large file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: { fileName: 'src/app.ts', fileDiff },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({ additions: 1, deletions: 1 });
    expect(change?.diffs).toEqual([{ oldText: '', newText: '', fileDiff }]);
  });

  it('counts a saved patch after a full-content write', () => {
    const fileDiff =
      '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-one\n+two';
    const messages = [
      userMessage('u1', 'write then edit a large file'),
      toolGroup('tg1', [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'src/app.ts', content: 'one\n' },
        },
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: { fileName: 'src/app.ts', fileDiff },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({ additions: 2, deletions: 1 });
  });

  it('sums line stats from multiple saved patches', () => {
    const patch = (oldText: string, newText: string) =>
      `--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-${oldText}\n+${newText}`;
    const messages = [
      userMessage('u1', 'edit a large file twice'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            fileName: 'src/app.ts',
            fileDiff: patch('one', 'two'),
          },
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            fileName: 'src/app.ts',
            fileDiff: patch('two', 'three'),
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({ additions: 2, deletions: 2 });
  });

  it('keeps partial diffs after a full-content diff', () => {
    const messages = [
      userMessage('u1', 'write then edit file'),
      toolGroup('tg1', [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'src/app.ts', content: 'one\n' },
        },
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\n', newText: 'two\n' }],
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.additions).toBeUndefined();
    expect(change?.deletions).toBeUndefined();
    expect(change?.diffs).toEqual([
      { oldText: '', newText: 'one\n', fullContent: true },
      { oldText: 'one\n', newText: 'two\n' },
    ]);
  });

  it('uses stats from a final full-content diff after earlier partial diffs', () => {
    const messages = [
      userMessage('u1', 'edit then rewrite file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\n', newText: 'two\n' }],
        },
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'src/app.ts', content: 'two\nthree\n' },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      additions: 2,
      deletions: 0,
    });
    expect(change?.diffs).toEqual([
      { oldText: 'one\n', newText: 'two\n' },
      { oldText: '', newText: 'two\nthree\n', fullContent: true },
    ]);
  });

  it('shows stats for large full-content diffs', () => {
    const oldContent = Array.from({ length: 1001 }, (_, index) => `${index}`)
      .join('\n')
      .concat('\n');
    const newContent = Array.from({ length: 1001 }, (_, index) => `${index}x`)
      .join('\n')
      .concat('\n');
    const messages = [
      userMessage('u1', 'edit large file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: oldContent,
            newContent,
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      additions: 1001,
      deletions: 1001,
    });
    expect(change?.diffs).toEqual([
      { oldText: oldContent, newText: newContent, fullContent: true },
    ]);
  });

  it('shows accurate stats for a large file with a small edit', () => {
    const oldContent = Array.from(
      { length: 2000 },
      (_, index) => `line ${index}`,
    )
      .join('\n')
      .concat('\n');
    const newContent = [
      ...oldContent.split('\n').slice(0, 1000),
      'inserted line',
      ...oldContent.split('\n').slice(1000, -1),
    ]
      .join('\n')
      .concat('\n');
    const messages = [
      userMessage('u1', 'edit large file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: oldContent,
            newContent,
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      additions: 1,
      deletions: 0,
    });
  });

  it('omits stats for unrelated partial diffs', () => {
    const messages = [
      userMessage('u1', 'edit file twice'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\n', newText: 'two\n' }],
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'three\n', newText: 'four\n' }],
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.additions).toBeUndefined();
    expect(change?.deletions).toBeUndefined();
    expect(change?.diffs).toEqual([
      { oldText: 'one\n', newText: 'two\n' },
      { oldText: 'three\n', newText: 'four\n' },
    ]);
  });

  it('does not infer created status from file content text', () => {
    const messages = [
      userMessage('u1', 'edit changelog'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'CHANGELOG.md' },
          rawOutput: {
            originalContent: 'old\n',
            newContent: 'created new file for the API module\n',
            returnDisplay: 'Updated CHANGELOG.md',
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.status).toBe('modified');
  });

  it('keeps file changes when the visible transcript starts with a tool group', () => {
    const messages = [
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\n',
            newContent: 'two\n',
          },
        },
      ]),
    ];

    const changes = getFileChangesByTurn(messages, new Map()).get('tg1');
    expect(changes).toHaveLength(1);
    expect(changes?.[0]).toMatchObject({
      path: 'src/app.ts',
      status: 'modified',
    });
  });

  it('keeps artifacts when the visible transcript starts with a tool group', () => {
    const messages = [
      toolGroup('tg1', [
        {
          callId: 'record-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports/a.html' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        title: 'Report',
        workspacePath: 'reports/a.html',
      },
    ] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('tg1')).toEqual(
      artifacts,
    );
  });

  it('keeps scheduled tasks when the visible transcript starts with a tool group', () => {
    const messages = [
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: 'Scheduled cron_123 (0 9 * * *).',
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('tg1')?.[0]).toMatchObject({
      id: 'cron_123',
      title: 'standup',
    });
  });

  it('does not match two different relative paths by suffix', () => {
    const messages = [
      userMessage('u1', 'edit file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/a/b/c.ts' },
          rawOutput: { diffStat: { model_added_lines: 1 } },
        },
      ]),
    ];
    const artifactsByTurn = new Map([
      [
        'u1',
        [
          { id: 'a1', workspacePath: 'evil/a/b/c.ts' },
        ] as DaemonSessionArtifact[],
      ],
    ]);

    const change = getFileChangesByTurn(messages, artifactsByTurn).get(
      'u1',
    )?.[0];
    expect(change?.isArtifact).toBe(false);
  });

  it('matches artifact paths through the workspace cwd', () => {
    const messages = [
      userMessage('u1', 'make artifact'),
      toolGroup('tg1', [
        {
          callId: 'record-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports/summary.html' },
        },
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: {
            file_path: 'reports/summary.html',
            content: '<html>done</html>',
          },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        workspacePath: '/workspace/project/reports/summary.html',
      },
    ] as DaemonSessionArtifact[];

    const artifactsByTurn = getArtifactsByTurn(
      messages,
      artifacts,
      '/workspace/project',
    );
    expect(artifactsByTurn.get('u1')).toEqual(artifacts);

    const change = getFileChangesByTurn(
      messages,
      artifactsByTurn,
      '/workspace/project',
    ).get('u1')?.[0];
    expect(change).toMatchObject({
      path: 'reports/summary.html',
      isArtifact: true,
    });
  });

  it('extracts write_file changes from args content', () => {
    const messages = [
      userMessage('u1', 'write file'),
      toolGroup('tg1', [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: {
            file_path: 'src/generated.ts',
            content: 'export const value = 1;\nconsole.log(value);\n',
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      path: 'src/generated.ts',
      status: 'created',
      additions: 2,
      deletions: 0,
    });
    expect(change?.diffs).toEqual([
      {
        oldText: '',
        newText: 'export const value = 1;\nconsole.log(value);\n',
        fullContent: true,
      },
    ]);
  });

  it('keeps the complete write_file diff when a preview is also present', () => {
    const rawContent = 'export const value = 1;\nconsole.log(value);\n';
    const blocks: DaemonTranscriptBlock[] = [
      {
        id: 'u1',
        kind: 'user',
        text: 'write file',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'write-block',
        kind: 'tool',
        toolCallId: 'write-1',
        toolName: 'write_file',
        title: 'Write src/generated.ts',
        status: 'completed',
        rawInput: {
          file_path: 'src/generated.ts',
          content: rawContent,
        },
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_PREVIEW\n',
        },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ];

    const messages = transcriptBlocksToDaemonMessages(blocks);
    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      path: 'src/generated.ts',
      additions: 2,
      deletions: 0,
    });
    expect(change?.diffs).toEqual([
      { oldText: '', newText: rawContent, fullContent: true },
    ]);
  });

  it('uses normalized newText only when write_file content is unavailable', () => {
    const messages = [
      userMessage('u1', 'write from preview'),
      toolGroup('tg1', [
        {
          callId: 'write-preview',
          toolName: 'write_file',
          status: 'completed',
          args: {
            path: 'src/preview.ts',
            newText: 'preview only\n',
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.diffs).toEqual([
      { oldText: '', newText: 'preview only\n', fullContent: true },
    ]);
  });

  it('keeps empty and whitespace-only file contents', () => {
    const messages = [
      userMessage('u1', 'write blank files'),
      toolGroup('tg1', [
        {
          callId: 'write-empty',
          toolName: 'write_file',
          status: 'completed',
          args: {
            file_path: 'src/empty.txt',
            content: '',
          },
        },
        {
          callId: 'edit-spaces',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/spaces.txt' },
          rawOutput: {
            originalContent: '',
            newContent: '   ',
          },
        },
      ]),
    ];

    const changes = getFileChangesByTurn(messages, new Map()).get('u1');
    expect(changes?.[0]?.diffs).toEqual([
      { oldText: '', newText: '', fullContent: true },
    ]);
    expect(changes?.[1]?.diffs).toEqual([
      { oldText: '', newText: '   ', fullContent: true },
    ]);
  });

  it('extracts Next Write tool changes both live and after reload (#23547 W1)', () => {
    const liveMessages = [
      userMessage('u1', 'create note'),
      toolGroup('tg1', [
        {
          callId: 'write-live',
          toolName: 'Write',
          status: 'completed',
          args: { file_path: 'note.txt', content: 'hello\n' },
          content: [
            { type: 'diff', path: 'note.txt', oldText: '', newText: 'hello\n' },
          ],
        },
        {
          callId: 'write-overwrite',
          toolName: 'Write',
          status: 'completed',
          args: { file_path: 'existing.txt', content: 'after\n' },
          content: [
            {
              type: 'diff',
              path: 'existing.txt',
              oldText: 'before\n',
              newText: 'after\n',
            },
          ],
        },
      ]),
    ];

    const liveChanges = getFileChangesByTurn(liveMessages, new Map()).get('u1');
    expect(liveChanges).toEqual([
      {
        path: 'note.txt',
        status: 'created',
        toolCallId: 'write-live',
        isArtifact: false,
        additions: 1,
        deletions: 0,
        diffs: [{ oldText: '', newText: 'hello\n', fullContent: true }],
      },
      {
        path: 'existing.txt',
        status: 'modified',
        toolCallId: 'write-overwrite',
        isArtifact: false,
        additions: 1,
        deletions: 1,
        diffs: [{ oldText: 'before\n', newText: 'after\n', fullContent: true }],
      },
    ]);

    const reloadedMessages = [
      userMessage('u2', 'create note'),
      toolGroup('tg2', [
        {
          callId: 'write-reloaded',
          toolName: 'Write',
          status: 'completed',
          args: { file_path: 'note.txt', content: 'hello\n' },
          rawOutput: 'File created successfully at: note.txt',
        },
      ]),
    ];

    const reloadedChanges = getFileChangesByTurn(
      reloadedMessages,
      new Map(),
    ).get('u2');
    expect(reloadedChanges).toEqual([
      {
        path: 'note.txt',
        status: 'created',
        toolCallId: 'write-reloaded',
        isArtifact: false,
        additions: 1,
        deletions: 0,
        diffs: [{ oldText: '', newText: 'hello\n', fullContent: true }],
      },
    ]);
  });

  it('recovers diff lines and stats from Edit args after reload (#23547 W2)', () => {
    const messages = [
      userMessage('u1', 'edit input'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'Edit',
          status: 'completed',
          args: {
            file_path: 'input.txt',
            old_string: 'fixture-581',
            new_string: 'edited-901',
          },
          rawOutput: 'The file input.txt has been updated successfully.',
        },
      ]),
    ];

    const changes = getFileChangesByTurn(messages, new Map()).get('u1');
    expect(changes).toEqual([
      {
        path: 'input.txt',
        status: 'modified',
        toolCallId: 'edit-1',
        isArtifact: false,
        additions: 1,
        deletions: 1,
        diffs: [
          {
            oldText: 'fixture-581',
            newText: 'edited-901',
            fileDiff: '-fixture-581\n+edited-901',
          },
        ],
      },
    ]);

    const multiEditMessages = [
      userMessage('u2', 'edit twice'),
      toolGroup('tg2', [
        {
          callId: 'edit-a',
          toolName: 'Edit',
          status: 'completed',
          args: { file_path: 'input.txt', old_string: 'a', new_string: 'b' },
        },
        {
          callId: 'edit-b',
          toolName: 'Edit',
          status: 'completed',
          args: { file_path: 'input.txt', old_string: 'c', new_string: 'd' },
        },
      ]),
    ];

    const multiChanges = getFileChangesByTurn(multiEditMessages, new Map()).get(
      'u2',
    );
    expect(multiChanges?.[0]).toMatchObject({
      path: 'input.txt',
      additions: 2,
      deletions: 2,
    });
    expect(multiChanges?.[0]?.diffs).toEqual([
      { oldText: 'a', newText: 'b', fileDiff: '-a\n+b' },
      { oldText: 'c', newText: 'd', fileDiff: '-c\n+d' },
    ]);
  });

  it('extracts completed cron_create tasks', () => {
    const messages = [
      userMessage('u1', 'schedule'),
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: {
            llmContent: 'Scheduled recurring job cron_123 (0 9 * * *).',
          },
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('u1')?.[0]).toMatchObject({
      id: 'cron_123',
      title: 'standup',
    });
  });

  it('extracts cron ids from string raw output', () => {
    const messages = [
      userMessage('u1', 'schedule'),
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: 'Scheduled cron_123 (0 9 * * *).',
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('u1')?.[0]).toMatchObject({
      id: 'cron_123',
      title: 'standup',
    });
  });

  it('ignores unrelated scheduled output', () => {
    const messages = [
      userMessage('u1', 'schedule'),
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: {
            llmContent: 'Scheduled cleanup completed.',
          },
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('u1')?.[0]).toMatchObject({
      id: 'cron-call',
      title: 'standup',
    });
  });

  it('does not extract cron ids from nested raw output text', () => {
    const messages = [
      userMessage('u1', 'schedule'),
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: {
            llmContent: 'Scheduled cleanup completed.',
            debug: {
              prompt: 'Scheduled recurring job cron_wrong (0 9 * * *).',
            },
          },
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('u1')?.[0]).toMatchObject({
      id: 'cron-call',
      title: 'standup',
    });
  });
});

describe('live scheduled-task labels', () => {
  const syntheticOnly = {
    id: 'tool-cron-1',
    toolCallId: 'tool-cron-1',
    title: 'poll',
    cron: '*/5 * * * *',
    prompt: 'poll build',
    recurring: true,
    durable: false,
  } as const;
  const knownId = {
    id: 'cron-known',
    toolCallId: 'tool-cron-2',
    title: 'report',
    cron: '0 9 * * *',
    prompt: 'daily report',
    recurring: true,
    durable: false,
  } as const;
  const knownPaused = {
    id: 'durable-paused',
    toolCallId: 'tool-cron-3',
    title: 'weekly report',
    cron: '0 9 * * 1',
    prompt: 'weekly report',
    recurring: true,
    durable: true,
  } as const;
  const byTurn = new Map([['turn-1', [syntheticOnly, knownId, knownPaused]]]);

  it('keeps the historical snapshot for a consumed one-shot rather than calling it cancelled', () => {
    const knownGone = { ...knownId, id: 'cron-gone', recurring: false };
    const merged = enrichScheduledTasksByTurn(
      new Map([
        ['turn-1', [knownId, knownPaused]],
        ['turn-2', [knownGone]],
      ]),
      {
        taskStatusById: new Map([
          ['["session","cron","cron-known"]', 'active'],
          ['["session","wakeup","cron-known"]', 'paused'],
          ['durable-paused', 'paused'],
        ]),
        hasLiveDurableSnapshot: true,
        hasLiveSessionSnapshot: true,
      },
    );
    expect(merged.get('turn-1')?.map((task) => task.liveStatus)).toEqual([
      'active',
      'paused',
    ]);
    expect(merged.get('turn-2')?.[0]?.liveStatus).toBeUndefined();
  });

  it('never infers cancellation from a synthetic tool-call id fallback', () => {
    const merged = enrichScheduledTasksByTurn(byTurn, {
      taskStatusById: new Map(),
      hasLiveDurableSnapshot: true,
      hasLiveSessionSnapshot: true,
    });
    // Known ids are labeled; an unidentifiable historical tool call is not.
    expect(merged.get('turn-1')?.[0]).toEqual(syntheticOnly);
    expect(merged.get('turn-1')?.[0]).not.toHaveProperty('liveStatus');
  });

  it('does not infer cancellation from absence in a session-filtered durable snapshot', () => {
    const unboundOrConsumed = {
      ...knownId,
      durable: true as const,
      recurring: false as const,
    };
    const merged = enrichScheduledTasksByTurn(
      new Map([['turn-unbound', [unboundOrConsumed]]]),
      {
        taskStatusById: new Map(),
        hasLiveDurableSnapshot: true,
        hasLiveSessionSnapshot: false,
      },
    );
    expect(merged.get('turn-unbound')?.[0]?.liveStatus).toBeUndefined();
  });

  it('marks default durable cron_create cards as unboundCreation and omits the flag for current-session or session-only tasks', () => {
    const messages = [
      userMessage('u-cron', 'schedule tasks'),
      toolGroup('tg-cron', [
        {
          callId: 'call-default-durable',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'default durable', durable: true },
          rawOutput: { returnDisplay: 'Created durable job abc12345' },
        },
        {
          callId: 'call-current-durable',
          toolName: 'cron_create',
          status: 'completed',
          args: {
            cron: '0 10 * * *',
            prompt: 'current durable',
            durable: true,
            sessionMode: 'current',
          },
          rawOutput: { returnDisplay: 'Created durable job def67890' },
        },
        {
          callId: 'call-session-only',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '*/5 * * * *', prompt: 'session only', durable: false },
          rawOutput: { returnDisplay: 'Created session job ghi11111' },
        },
      ]),
    ];

    const byTurn = getScheduledTasksByTurn(messages).get('u-cron') ?? [];
    expect(byTurn).toHaveLength(3);
    expect(byTurn[0]?.unboundCreation).toBe(true);
    expect(byTurn[1]?.unboundCreation).toBeUndefined();
    expect(byTurn[2]?.unboundCreation).toBeUndefined();
  });

  it('extracts Next Write tool changes with +N/-0 stats both live and after replay', () => {
    const messages = [
      userMessage('u-write-live', 'create note live'),
      toolGroup('tg-write-live', [
        {
          callId: 'write-live',
          toolName: 'Write',
          status: 'completed',
          args: { file_path: 'note.txt', content: 'hello\n' },
          content: [
            { type: 'diff', path: 'note.txt', oldText: '', newText: 'hello\n' },
          ],
        },
      ]),
      userMessage('u-write-replay', 'create note replay'),
      toolGroup('tg-write-replay', [
        {
          callId: 'write-replay',
          toolName: 'Write',
          status: 'completed',
          args: { file_path: 'note2.txt', content: 'line1\nline2\n' },
          rawOutput: 'File created successfully at: note2.txt',
        },
      ]),
    ];

    const byTurn = getFileChangesByTurn(messages, new Map());
    expect(byTurn.get('u-write-live')?.[0]).toMatchObject({
      path: 'note.txt',
      status: 'created',
      additions: 1,
      deletions: 0,
      diffs: [{ oldText: '', newText: 'hello\n', fullContent: true }],
    });
    expect(byTurn.get('u-write-replay')?.[0]).toMatchObject({
      path: 'note2.txt',
      status: 'created',
      additions: 2,
      deletions: 0,
      diffs: [{ oldText: '', newText: 'line1\nline2\n', fullContent: true }],
    });
  });

  it('extracts Next Edit unified diffs from replayed rawOutput.fileDiff and fenced diff content', () => {
    const hunk = '@@ -1,1 +1,1 @@\n-fixture-581\n+edited-901\n';
    const messages = [
      userMessage('u-edit-replay', 'edit file replay'),
      toolGroup('tg-edit-replay', [
        {
          callId: 'edit-replay',
          toolName: 'Edit',
          status: 'completed',
          args: { file_path: 'input.txt' },
          rawOutput: {
            fileName: 'input.txt',
            fileDiff: hunk,
            returnDisplay: 'Successfully modified file: input.txt',
          },
        },
      ]),
      userMessage('u-edit-fenced', 'edit file replay fenced'),
      toolGroup('tg-edit-fenced', [
        {
          callId: 'edit-fenced',
          toolName: 'Edit',
          status: 'completed',
          args: { file_path: 'input.txt' },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: `\`\`\`diff\n${hunk}\`\`\``,
              },
            },
          ],
        },
      ]),
    ];

    const byTurn = getFileChangesByTurn(messages, new Map());
    expect(byTurn.get('u-edit-replay')?.[0]).toMatchObject({
      path: 'input.txt',
      status: 'modified',
      additions: 1,
      deletions: 1,
      diffs: [{ oldText: '', newText: '', fileDiff: hunk }],
    });
    expect(byTurn.get('u-edit-fenced')?.[0]).toMatchObject({
      path: 'input.txt',
      status: 'modified',
      additions: 1,
      deletions: 1,
      diffs: [{ oldText: '', newText: '', fileDiff: hunk.trimEnd() }],
    });
  });

  it('reads the compact 1.x toolUseResult payload and labels an overwriting Write as modified', () => {
    const hunk = '@@ -1,3 +1,4 @@\n alpha\n-beta\n+BETA\n gamma\n+delta\n';
    const messages = [
      userMessage('u-write-overwrite', 'overwrite note'),
      toolGroup('tg-write-overwrite', [
        {
          callId: 'write-overwrite',
          toolName: 'Write',
          status: 'completed',
          args: { file_path: 'note.txt' },
          rawOutput: {
            success: true,
            file_path: 'note.txt',
            bytesWritten: 24,
            diff: hunk,
            additions: 2,
            deletions: 1,
          },
        },
      ]),
    ];

    const byTurn = getFileChangesByTurn(messages, new Map());
    expect(byTurn.get('u-write-overwrite')?.[0]).toMatchObject({
      path: 'note.txt',
      status: 'modified',
      additions: 2,
      deletions: 1,
      diffs: [{ oldText: '', newText: '', fileDiff: hunk }],
    });
  });
});
