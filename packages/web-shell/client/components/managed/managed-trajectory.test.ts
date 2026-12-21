/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { extractToolLifecycle } from '@qwen-code/sdk/daemon';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import { createTrajectoryPageLoader } from '../../trajectory/transcriptPageLoader';
import { createTrajectoryLiveStore } from '../../trajectory/trajectory-live-store';
import type { components } from './generated/managed-agent-api';
import { projectJavaAgentItem } from './java-managed-agent-event-projector';
import type { JavaAgentItem } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentRequestOptions,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import {
  MANAGED_TRAJECTORY_PAGE_LIMIT,
  createManagedTrajectoryLiveFeed,
  createManagedTrajectoryTranscriptClient,
  managedTrajectoryCapabilities,
  managedTrajectoryLiveFrames,
  readManagedTrajectoryBootstrap,
} from './managed-trajectory';

type Schemas = components['schemas'];
type ToolsPage = Schemas['ManagedActivityToolsPage'];
type Invocation = Schemas['ManagedActivityInvocation'];

const REQUEST: ManagedAgentRequestOptions = { clientId: 'client-1' };
const SESSION_ID = '11111111-1111-4111-8111-111111111111';

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data: Record<string, unknown> = {},
  at = 1_000 + id,
): ManagedAgentSessionEvent {
  return { id, at, type, sessionId: SESSION_ID, turnId: 'turn-1', data };
}

function transcript(
  events: ManagedAgentSessionEvent[],
  overrides: Partial<ManagedAgentSessionTranscript> = {},
): ManagedAgentSessionTranscript {
  return {
    events,
    lastEventId: events.length > 0 ? events[events.length - 1]!.id : 0,
    history: 'items',
    ...overrides,
  };
}

function invocation(
  callId: string,
  overrides: Partial<Invocation> = {},
): Invocation {
  return {
    invocationId: `inv-${callId}`,
    assistantMessageId: 'msg-1',
    ordinal: 0,
    toolName: 'read_file',
    functionCallId: callId,
    providerCallId: null,
    executionCallId: `exec-${callId}`,
    taskId: null,
    toolKind: 'builtin',
    serverId: null,
    admission: 'allowed',
    execution: 'success',
    delivery: 'complete',
    capture: 'complete',
    file: null,
    skill: null,
    requestSequence: '5',
    requestedAt: 900,
    ...overrides,
  };
}

function toolsPage(
  items: Invocation[],
  overrides: Partial<ToolsPage> = {},
): ToolsPage {
  return {
    schemaVersion: 1,
    sessionId: SESSION_ID,
    scope: 'self',
    readRevision: '7',
    coverageStartSequence: '1',
    coveredThroughSequence: '100',
    startedAt: 500,
    availability: 'available',
    coverageReasons: [],
    kind: 'tools',
    items,
    hasMore: false,
    nextCursor: null,
    ...overrides,
  };
}

function measured(
  callId: string,
  durationMs: string | null,
  overrides: Partial<Invocation> = {},
): Invocation {
  return invocation(callId, {
    measurements: {
      sourceSequence: '9',
      availability: 'available',
      executionDurationMs: durationMs,
      file: null,
    },
    ...overrides,
  });
}

interface FakeProviderOptions {
  getTranscript?: ManagedAgentProvider['getTranscript'];
  listActivity?: NonNullable<
    ManagedAgentProvider['diagnostics']
  >['listActivity'];
  getStatistics?: NonNullable<
    ManagedAgentProvider['diagnostics']
  >['getStatistics'];
  subscribeEvents?: ManagedAgentProvider['subscribeEvents'];
}

function fakeProvider(options: FakeProviderOptions = {}): ManagedAgentProvider {
  return {
    getTranscript: options.getTranscript ?? vi.fn(async () => transcript([])),
    subscribeEvents:
      options.subscribeEvents ??
      async function* () {
        // No events by default.
      },
    ...(options.listActivity || options.getStatistics
      ? {
          diagnostics: {
            getContextUsage: vi.fn(),
            getStatistics: options.getStatistics ?? vi.fn(),
            getResources: vi.fn(),
            listAgentTrace: vi.fn(),
            ...(options.listActivity
              ? { listActivity: options.listActivity }
              : {}),
          },
        }
      : {}),
  } as unknown as ManagedAgentProvider;
}

function toolEvents(callId: string): ManagedAgentSessionEvent[] {
  return [
    event(5, 'tool_requested', {
      toolCallId: callId,
      toolName: 'read_file',
      title: 'Read file',
      status: 'pending',
    }),
    event(6, 'tool_started', {
      toolCallId: callId,
      toolName: 'read_file',
      status: 'in_progress',
    }),
    event(7, 'tool_completed', {
      toolCallId: callId,
      toolName: 'read_file',
      status: 'completed',
      failed: false,
      cancelled: false,
    }),
  ];
}

describe('managedTrajectoryCapabilities', () => {
  it('declares history and live from the provider surface', () => {
    const capabilities = managedTrajectoryCapabilities(fakeProvider(), {
      capabilities: { canSend: true, canCancel: false },
    });
    expect(capabilities.history).toBe(true);
    expect(capabilities.live).toBe(true);
    expect(capabilities.toolTiming).toBe(false);
  });

  it('gates timing on the session diagnostics capability', () => {
    const provider = fakeProvider({
      listActivity: vi.fn(async () => toolsPage([])),
    });
    const gated = managedTrajectoryCapabilities(provider, {
      capabilities: { canSend: true, canCancel: false, diagnostics: true },
    });
    expect(gated.toolTiming).toBe(true);
    const ungated = managedTrajectoryCapabilities(provider, {
      capabilities: { canSend: true, canCancel: false },
    });
    expect(ungated.toolTiming).toBe(false);
  });
});

describe('createManagedTrajectoryTranscriptClient', () => {
  it('maps a transcript page onto frames the trajectory pipeline consumes', async () => {
    const events = [
      event(1, 'accepted', {
        prompt: [{ type: 'text', text: 'hello' }],
      }),
      event(2, 'assistant_thought', { text: 'thinking' }),
      event(3, 'assistant_delta', { text: 'answer' }),
      ...toolEvents('call-1'),
      event(8, 'completed', { stopReason: 'end_turn' }),
    ];
    const getTranscript = vi.fn(async () => transcript(events));
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({ getTranscript }),
      REQUEST,
      { toolTiming: false },
    );

    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      direction: 'backward',
      limit: 100,
    });

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const kinds = trajectory.rows.map((row) => row.kind);
    expect(kinds).toEqual(['user', 'message', 'message', 'tool']);
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.block.toolCallId).toBe('call-1');
    expect(tool?.kind === 'tool' && tool.block.status).toBe('completed');
    // No request timing or per-round tokens exist on the Managed surface.
    expect(trajectory.rows.some((row) => row.kind === 'request')).toBe(false);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeUndefined();
  });

  it('stamps persisted item identity onto projected tool frames', async () => {
    const events = [
      event(1, 'accepted', {
        itemId: 'item_t_turn-1_input',
        prompt: [{ type: 'text', text: 'check' }],
      }),
      event(2, 'tool_requested', {
        itemId: 'item_t_turn-1_tool_1',
        toolCallId: 'call-read-1',
        toolName: 'read_file',
        status: 'pending',
      }),
      event(3, 'tool_completed', {
        itemId: 'item_t_turn-1_tool_1',
        toolCallId: 'call-read-1',
        toolName: 'read_file',
        status: 'completed',
      }),
    ];
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => transcript(events)),
      }),
      REQUEST,
      { toolTiming: false },
    );
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.block.sourceRecordIds).toEqual([
      'item_t_turn-1_tool_1',
    ]);
    expect(tool?.kind === 'tool' && tool.block.segmentId).toBe(
      'item_t_turn-1_tool_1',
    );
  });

  it('projects a user shell command into a trajectory row with stable identity', async () => {
    const events = [
      event(1, 'user_shell', {
        itemId: 'cmd-1',
        id: 'cmd-1',
        command: 'make test',
        output: 'test failed',
        exitCode: 7,
        timedOut: false,
        aborted: false,
        truncated: true,
      }),
      event(2, 'user_shell', {
        itemId: 'cmd-2',
        id: 'cmd-2',
        command: 'sleep 10',
        output: '',
        exitCode: 124,
        timedOut: true,
        aborted: false,
        truncated: false,
      }),
      event(3, 'user_shell', {
        itemId: 'cmd-invalid',
        command: 'echo ignored',
        output: null,
        exitCode: 0,
      }),
    ];
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => transcript(events)),
      }),
      REQUEST,
      { toolTiming: false },
    );
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.rows).toHaveLength(2);
    const shellBlock = (key: string) => {
      const row = trajectory.rows.find((candidate) => candidate.key === key);
      if (row?.kind !== 'other' || row.block.kind !== 'user_shell') {
        throw new Error(`expected a user_shell row for ${key}`);
      }
      return row.block;
    };
    expect(shellBlock('other:cmd-1')).toMatchObject({
      kind: 'user_shell',
      command: 'make test',
      text: 'test failed',
      status: 'failed',
      exitCode: 7,
      truncated: true,
      executionId: 'cmd-1',
      segmentId: 'cmd-1',
    });
    expect(shellBlock('other:cmd-2')).toMatchObject({
      command: 'sleep 10',
      text: '',
      status: 'timed_out',
      exitCode: 124,
      executionId: 'cmd-2',
    });
  });

  it('projects a context compaction into an assistant block with compression metadata', async () => {
    const compression = {
      phase: 'done',
      originalTokenCount: 200,
      newTokenCount: 80,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
      warning: 'summary shortened',
    };
    const events = [
      event(1, 'context_compacted', {
        itemId: 'context_compaction_1',
        compactionRevision: 42,
        contextCompression: compression,
      }),
      event(2, 'context_compacted', {
        itemId: 'context_compaction_bad',
        compactionRevision: 43,
        contextCompression: { phase: 'done', originalTokenCount: -1 },
      }),
    ];
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => transcript(events)),
      }),
      REQUEST,
      { toolTiming: false },
    );
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const update = (page.events[0]!.data as { update: Record<string, unknown> })
      .update;
    expect(update['_meta']).toEqual({
      'qwen.session.recordId': 'context_compaction_1',
      qwenTranscript: {
        segmentId: 'context_compaction_1',
        sourceRecordIds: ['context_compaction_1'],
      },
      contextCompression: compression,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.rows).toHaveLength(1);
    const row = trajectory.rows[0];
    if (row?.kind !== 'message' || row.block.kind !== 'assistant') {
      throw new Error('expected a compaction assistant row');
    }
    expect(row.block.text).toBe(
      'Context compressed (200 -> ~80).\n⚠️ summary shortened',
    );
    expect(row.block.meta?.['contextCompression']).toEqual(compression);
  });

  it('clamps the page limit to the server hard cap', async () => {
    const getTranscript = vi.fn(async () => transcript([]));
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({ getTranscript }),
      REQUEST,
      { toolTiming: false },
    );
    await client.getSessionTranscriptPage(SESSION_ID, { limit: 250 });
    expect(getTranscript).toHaveBeenLastCalledWith(SESSION_ID, {
      ...REQUEST,
      limit: MANAGED_TRAJECTORY_PAGE_LIMIT,
    });
    await client.getSessionTranscriptPage(SESSION_ID, { limit: 0 });
    expect(getTranscript).toHaveBeenLastCalledWith(SESSION_ID, {
      ...REQUEST,
      limit: 1,
    });
  });

  it('walks older pages by cursor and never sends direction alongside it', async () => {
    const getTranscript = vi.fn(async () =>
      transcript([], { olderCursor: 'older-2' }),
    );
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({ getTranscript }),
      REQUEST,
      { toolTiming: false },
    );
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
      cursor: 'older-1',
    });
    expect(getTranscript).toHaveBeenCalledWith(SESSION_ID, {
      ...REQUEST,
      before: 'older-1',
      limit: 100,
    });
    expect(page.nextCursor).toBe('older-2');
    expect(page.hasMore).toBe(true);
  });

  it('keeps loader identity stable through createTrajectoryPageLoader', async () => {
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider(),
      REQUEST,
      { toolTiming: false },
    );
    const loader = createTrajectoryPageLoader(client, SESSION_ID, 'scope');
    expect(createTrajectoryPageLoader(client, SESSION_ID, 'scope')).toBe(
      loader,
    );
  });

  it.each([
    ['invalid_message_cursor', 'invalid_transcript_cursor'],
    ['cursor_expired', 'invalid_transcript_cursor'],
    ['message_projection_changed', 'invalid_transcript_cursor'],
    ['message_projection_pending', 'transcript_projection_pending'],
  ])('maps %s onto the window failure code %s', async (code, expected) => {
    const failure = Object.assign(new Error('read failed'), { code });
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => {
          throw failure;
        }),
      }),
      REQUEST,
      { toolTiming: false },
    );
    await expect(
      client.getSessionTranscriptPage(SESSION_ID, { limit: 100 }),
    ).rejects.toMatchObject({ body: { code: expected } });
  });

  it('propagates unrelated read errors unchanged', async () => {
    const failure = Object.assign(new Error('gone'), {
      code: 'session_not_found',
    });
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => {
          throw failure;
        }),
      }),
      REQUEST,
      { toolTiming: false },
    );
    await expect(
      client.getSessionTranscriptPage(SESSION_ID, { limit: 100 }),
    ).rejects.toBe(failure);
  });
});

describe('row identity', () => {
  const identified = (
    id: number,
    type: ManagedAgentSessionEvent['type'],
    itemId: string,
    contentPartId: string | undefined,
    text: string,
  ) =>
    event(id, type, {
      itemId,
      ...(contentPartId !== undefined ? { contentPartId } : {}),
      text,
    });

  async function pageOf(events: ManagedAgentSessionEvent[]) {
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({ getTranscript: vi.fn(async () => transcript(events)) }),
      REQUEST,
      { toolTiming: false },
    );
    return client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });
  }

  it('stamps record and segment identity from the materialized item', async () => {
    const page = await pageOf([
      identified(
        3,
        'assistant_delta',
        'item_turn-1_assistant',
        'part_turn-1_output_text',
        'answer',
      ),
    ]);
    const update = (page.events[0]!.data as { update: Record<string, unknown> })
      .update;
    const meta = update['_meta'] as Record<string, unknown>;
    expect(meta['qwen.session.recordId']).toBe('item_turn-1_assistant');
    expect(meta['qwenTranscript']).toEqual({
      segmentId: 'part_turn-1_output_text',
      sourceRecordIds: ['item_turn-1_assistant'],
    });
  });

  it('keeps row keys stable when an older page is prepended', async () => {
    const latest = [
      event(3, 'accepted', {
        itemId: 'umsg_3',
        prompt: [{ type: 'text', text: 'hello' }],
      }),
      identified(
        5,
        'assistant_delta',
        'item_turn-1_assistant',
        'part_turn-1_output_text',
        'answer',
      ),
      ...toolEvents('call-1'),
    ];
    const older = [
      event(1, 'accepted', {
        itemId: 'umsg_1',
        prompt: [{ type: 'text', text: 'earlier' }],
      }),
      identified(
        2,
        'assistant_delta',
        'item_turn-0_assistant',
        'part_turn-0_output_text',
        'earlier answer',
      ),
    ];
    const latestKeys = buildTrajectory(
      projectTrajectoryWindow((await pageOf(latest)).events),
    ).rows.map((row) => row.key);
    const combinedKeys = buildTrajectory(
      projectTrajectoryWindow([
        ...(await pageOf(older)).events,
        ...(await pageOf(latest)).events,
      ]),
    ).rows.map((row) => row.key);
    expect(combinedKeys.slice(-latestKeys.length)).toEqual(latestKeys);
    expect(combinedKeys).toHaveLength(latestKeys.length + 2);
  });

  // contentPartId is the live-delta shape; materialized history items carry
  // only itemId, so production takes the itemId fallback (pinned by the
  // real-link prepend-key assertion). This case pins adapter behaviour, not
  // producer coverage.
  it('merges same-part deltas and separates distinct parts', async () => {
    const page = await pageOf([
      identified(3, 'assistant_delta', 'item_a', 'part_a', 'one '),
      identified(4, 'assistant_delta', 'item_a', 'part_a', 'two'),
      identified(5, 'assistant_delta', 'item_a', 'part_b', 'other'),
    ]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const messages = trajectory.rows.filter((row) => row.kind === 'message');
    expect(messages).toHaveLength(2);
    expect(messages[0]?.kind === 'message' && messages[0].block.text).toBe(
      'one two',
    );
    expect(messages[0]?.key).not.toBe(messages[1]?.key);
  });

  it('merges a multi-block prompt into one user row with newline separation', async () => {
    const page = await pageOf([
      event(1, 'accepted', {
        itemId: 'umsg_1',
        prompt: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
      }),
    ]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const users = trajectory.rows.filter((row) => row.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.kind === 'user' && users[0].block.text).toBe(
      'first\nsecond',
    );
  });

  it('stamps no identity when the item id is empty', async () => {
    const page = await pageOf([
      event(3, 'assistant_delta', { itemId: '', text: 'answer' }),
    ]);
    const update = (page.events[0]!.data as { update: Record<string, unknown> })
      .update;
    expect('_meta' in update).toBe(false);
  });

  it('emits no frame for empty assistant text', async () => {
    const page = await pageOf([
      event(3, 'assistant_delta', { itemId: 'item_a', text: '' }),
    ]);
    expect(page.events).toHaveLength(0);
  });
});

describe('attachment-only prompts', () => {
  async function pageOf(events: ManagedAgentSessionEvent[]) {
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({ getTranscript: vi.fn(async () => transcript(events)) }),
      REQUEST,
      { toolTiming: false },
    );
    return client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });
  }

  const imageBlock = {
    type: 'image',
    data: 'aGk=',
    mimeType: 'image/png',
  };
  const fileBlock = {
    type: 'resource',
    resource: {
      uri: 'managed-input:///notes.md',
      mimeType: 'text/markdown',
      text: 'file body',
    },
  };

  it('opens the turn for an image-only prompt', async () => {
    const page = await pageOf([
      event(1, 'accepted', { itemId: 'umsg_1', prompt: [imageBlock] }),
      event(2, 'assistant_delta', { text: 'answer' }),
    ]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const users = trajectory.rows.filter((row) => row.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.kind === 'user' && users[0].block.text).toBe('[image]');
    expect(trajectory.turns).toHaveLength(1);
    const message = trajectory.rows.find((row) => row.kind === 'message');
    expect(message?.turnIndex).toBe(users[0]?.turnIndex);
    const update = (page.events[0]!.data as { update: Record<string, unknown> })
      .update;
    expect(update['_meta']).toEqual({
      'qwen.session.recordId': 'umsg_1',
      qwenTranscript: {
        segmentId: 'umsg_1#0',
        sourceRecordIds: ['umsg_1'],
      },
    });
  });

  it('names a file-only prompt from the recorded resource uri', async () => {
    const page = await pageOf([
      event(1, 'accepted', { itemId: 'umsg_1', prompt: [fileBlock] }),
    ]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const users = trajectory.rows.filter((row) => row.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.kind === 'user' && users[0].block.text).toBe(
      '[file: notes.md]',
    );
  });

  it('merges multiple attachments into one user row with newline separation', async () => {
    const page = await pageOf([
      event(1, 'accepted', {
        itemId: 'umsg_1',
        prompt: [imageBlock, fileBlock],
      }),
    ]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const users = trajectory.rows.filter((row) => row.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.kind === 'user' && users[0].block.text).toBe(
      '[image]\n[file: notes.md]',
    );
  });

  it('keeps text blocks authoritative when a prompt mixes text and attachments', async () => {
    const page = await pageOf([
      event(1, 'accepted', {
        itemId: 'umsg_1',
        prompt: [{ type: 'text', text: 'look' }, imageBlock],
      }),
    ]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const users = trajectory.rows.filter((row) => row.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.kind === 'user' && users[0].block.text).toBe('look');
  });

  it('falls back to the bare label for a malformed resource uri', async () => {
    const page = await pageOf([
      event(1, 'accepted', {
        itemId: 'umsg_1',
        prompt: [
          {
            type: 'resource',
            resource: {
              uri: 'managed-input:///%E0%A4%A',
              mimeType: 'text/plain',
            },
          },
        ],
      }),
    ]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const users = trajectory.rows.filter((row) => row.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.kind === 'user' && users[0].block.text).toBe('[file]');
  });

  it('never decodes a foreign resource uri into a file name', async () => {
    const page = await pageOf([
      event(1, 'accepted', {
        itemId: 'umsg_1',
        prompt: [
          {
            type: 'resource',
            resource: {
              uri: 'https://example.com/a.md',
              mimeType: 'text/markdown',
            },
          },
          { type: 'resource', resource: { uri: 'managed-input:///' } },
        ],
      }),
    ]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const users = trajectory.rows.filter((row) => row.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.kind === 'user' && users[0].block.text).toBe(
      '[file]\n[file]',
    );
  });
});

describe('tool timing join', () => {
  async function readPageWithTimings(
    listActivity: NonNullable<
      ManagedAgentProvider['diagnostics']
    >['listActivity'],
    options: { toolTiming?: boolean } = {},
  ) {
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => transcript(toolEvents('call-1'))),
        listActivity,
      }),
      REQUEST,
      options,
    );
    return client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });
  }

  it('attaches a measured duration and recorded start timestamp to the tool row', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([measured('call-1', '1234')]),
    );
    const page = await readPageWithTimings(listActivity);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing).toEqual({
      durationMs: 1234,
      startedAt: 900,
    });
    expect(tool?.kind === 'tool' && tool.toolStatus).toBe('success');
    expect(listActivity).toHaveBeenCalledWith(SESSION_ID, {
      ...REQUEST,
      kind: 'tools',
      limit: 100,
    });
    const timingFrame = page.events.find(
      (frame) =>
        frame.type === 'session_update' &&
        JSON.stringify(frame.data).includes('"timing"'),
    );
    expect(JSON.stringify(timingFrame?.data)).toContain('"startedAt":900');
  });

  it('joins padded activity and transcript call ids by their trimmed value', async () => {
    const events = [
      event(1, 'accepted', {
        itemId: 'item_u1',
        prompt: [{ type: 'text', text: 'check' }],
      }),
      event(2, 'tool_started', {
        itemId: 'item_tool_1',
        toolCallId: '  call-1  ',
        toolName: 'read_file',
        status: 'in_progress',
      }),
    ];
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => transcript(events)),
        listActivity: vi.fn(async () =>
          toolsPage([measured(' call-1 ', '4321')]),
        ),
      }),
      REQUEST,
      { toolTiming: true },
    );
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.block.toolCallId).toBe('call-1');
    expect(tool?.kind === 'tool' && tool.timing?.durationMs).toBe(4321);
  });

  it('joins a title-only tool item without promoting its title to a tool name', async () => {
    const titleOnly: JavaAgentItem = {
      itemId: 'item-titleonly',
      sessionId: SESSION_ID,
      turnId: 'turn-1',
      type: 'tool_call',
      role: 'assistant',
      status: 'completed',
      content: [],
      attributes: {
        toolCallId: 'call-1',
        title: 'Read spec.md',
        status: 'completed',
      },
      firstSequence: 6,
      lastSequence: 6,
      createdAt: 1_006,
      updatedAt: 1_783,
    };
    const projected = projectJavaAgentItem(titleOnly);
    const projectedData = (projected[0]?.data ?? {}) as Record<string, unknown>;
    expect(projectedData['title']).toBe('Read spec.md');
    expect(projectedData['toolName']).toBeUndefined();
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => transcript(projected)),
        listActivity: vi.fn(async () => toolsPage([measured('call-1', '777')])),
      }),
      REQUEST,
    );
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const update = (page.events[0]!.data as { update: Record<string, unknown> })
      .update;
    expect(update['toolName']).toBe('read_file');
    expect(update['title']).toBe('Read spec.md');
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.block.toolName).toBe('read_file');
    expect(tool?.kind === 'tool' && tool.block.title).toBe('Read spec.md');
    expect(tool?.kind === 'tool' && tool.timing).toEqual({
      durationMs: 777,
      startedAt: 900,
    });
  });

  it('keeps an unmeasured title-only tool from adopting its title as its name', async () => {
    const titleOnly: JavaAgentItem = {
      itemId: 'item-titleonly',
      sessionId: SESSION_ID,
      turnId: 'turn-1',
      type: 'tool_call',
      role: 'assistant',
      status: 'completed',
      content: [],
      attributes: {
        toolCallId: 'call-1',
        title: 'Open draft.md',
        status: 'completed',
      },
      firstSequence: 6,
      lastSequence: 6,
      createdAt: 1_006,
      updatedAt: 1_783,
    };
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () =>
          transcript(projectJavaAgentItem(titleOnly)),
        ),
        listActivity: vi.fn(async () => toolsPage([])),
      }),
      REQUEST,
    );
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const update = (page.events[0]!.data as { update: Record<string, unknown> })
      .update;
    expect(update['toolName']).toBeUndefined();
    expect(update['title']).toBe('Open draft.md');
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.block.toolName).toBeUndefined();
    expect(tool?.kind === 'tool' && tool.block.title).toBe('Open draft.md');
    expect(tool?.kind === 'tool' && tool.timing).toBeUndefined();
  });

  it.each([
    ['null duration', measured('call-1', null)],
    ['non-numeric duration', measured('call-1', 'soon')],
    ['foreign call id', measured('call-other', '1234')],
  ])('skips %s', async (_name, item) => {
    const page = await readPageWithTimings(
      vi.fn(async () => toolsPage([item])),
    );
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing).toBeUndefined();
  });

  it('degrades to an untimed page when the activity read fails', async () => {
    const page = await readPageWithTimings(
      vi.fn(async () => {
        throw Object.assign(new Error('forbidden'), { status: 403 });
      }),
    );
    expect(page.events.length).toBeGreaterThan(0);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing).toBeUndefined();
    expect(page.partial).toBeUndefined();
  });

  it('walks activity pages within the budget until every call is covered', async () => {
    const listActivity = vi
      .fn()
      .mockResolvedValueOnce(
        toolsPage([measured('call-other', '5')], {
          hasMore: true,
          nextCursor: 'page-2',
        }),
      )
      .mockResolvedValueOnce(toolsPage([measured('call-1', '7')]));
    const page = await readPageWithTimings(listActivity);
    expect(listActivity).toHaveBeenCalledTimes(2);
    expect(listActivity).toHaveBeenLastCalledWith(SESSION_ID, {
      ...REQUEST,
      kind: 'tools',
      limit: 100,
      cursor: 'page-2',
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing?.durationMs).toBe(7);
  });

  it('stops walking once every call is covered even if more pages exist', async () => {
    const listActivity = vi
      .fn()
      .mockResolvedValueOnce(
        toolsPage([measured('call-other', '5')], {
          hasMore: true,
          nextCursor: 'page-2',
        }),
      )
      .mockResolvedValueOnce(
        toolsPage([measured('call-1', '7')], {
          hasMore: true,
          nextCursor: 'page-3',
        }),
      );
    const page = await readPageWithTimings(listActivity);
    expect(listActivity).toHaveBeenCalledTimes(2);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing?.durationMs).toBe(7);
  });

  it('places each timing frame right after its own tool when a page carries four', async () => {
    const events: ManagedAgentSessionEvent[] = [];
    const items: Invocation[] = [];
    for (let k = 0; k < 4; k += 1) {
      const callId = `call-${k}`;
      events.push(
        event(10 + k * 3, 'tool_requested', {
          toolCallId: callId,
          toolName: 'read_file',
          status: 'pending',
        }),
        event(11 + k * 3, 'tool_started', {
          toolCallId: callId,
          toolName: 'read_file',
          status: 'in_progress',
        }),
        event(12 + k * 3, 'tool_completed', {
          toolCallId: callId,
          toolName: 'read_file',
          status: 'completed',
        }),
      );
      items.push(measured(callId, String((k + 1) * 10)));
    }
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => transcript(events)),
        listActivity: vi.fn(async () => toolsPage(items)),
      }),
      REQUEST,
    );
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const entries = projectTrajectoryWindow(page.events);
    expect(entries).toHaveLength(8);
    for (let k = 0; k < 4; k += 1) {
      const blockEntry = entries[k * 2]!;
      const timingEntry = entries[k * 2 + 1]!;
      expect(blockEntry.kind).toBe('block');
      expect(
        blockEntry.kind === 'block' &&
          blockEntry.block.kind === 'tool' &&
          blockEntry.block.toolCallId,
      ).toBe(`call-${k}`);
      expect(timingEntry.kind).toBe('timing');
      expect(timingEntry.kind === 'timing' && timingEntry.timing.callId).toBe(
        `call-${k}`,
      );
      expect(
        timingEntry.kind === 'timing' && timingEntry.timing.durationMs,
      ).toBe((k + 1) * 10);
    }
    // Raw insertion position: each timing frame sits directly after its own
    // tool's last frame. The projection pairs by callId either way, so only
    // a frame-layer assertion discriminates the splice index.
    for (let k = 0; k < 4; k += 1) {
      const callId = `call-${k}`;
      const lastIndex = page.events.reduce((acc, frame, i) => {
        const update = (frame.data as { update?: Record<string, unknown> })
          .update;
        return update?.['toolCallId'] === callId ? i : acc;
      }, -1);
      const next = page.events[lastIndex + 1]!;
      expect(JSON.stringify(next.data)).toContain('"timing"');
      expect(JSON.stringify(next.data)).toContain(`"callId":"${callId}"`);
    }
  });

  it('keeps the executor-measured duration on a partial measurement', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([
        measured('call-1', '1234', {
          measurements: {
            sourceSequence: '9',
            availability: 'partial',
            executionDurationMs: '1234',
            file: null,
          },
        }),
      ]),
    );
    const page = await readPageWithTimings(listActivity);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing?.durationMs).toBe(1234);
  });

  it('drops an unavailable measurement that carries no duration', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([
        measured('call-1', null, {
          measurements: {
            sourceSequence: '9',
            availability: 'unavailable',
            executionDurationMs: null,
            file: null,
          },
        }),
      ]),
    );
    const page = await readPageWithTimings(listActivity);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing).toBeUndefined();
  });

  it('stops at the default page budget when calls remain uncovered', async () => {
    let reads = 0;
    const listActivity = vi.fn(async () => {
      reads += 1;
      return toolsPage([measured(`foreign-call-${reads}`, '99')], {
        hasMore: true,
        nextCursor: `cursor-${reads}`,
      });
    });
    const page = await readPageWithTimings(listActivity);
    expect(listActivity).toHaveBeenCalledTimes(4);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing).toBeUndefined();
  });

  it('never reads activity when toolTiming is disabled', async () => {
    const listActivity = vi.fn();
    await readPageWithTimings(listActivity, { toolTiming: false });
    expect(listActivity).not.toHaveBeenCalled();
  });

  it('stops after one read when the only call is seen but unmeasurable', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([invocation('call-1', { execution: 'running' })], {
        hasMore: true,
        nextCursor: 'page-2',
      }),
    );
    const page = await readPageWithTimings(listActivity);
    expect(listActivity).toHaveBeenCalledTimes(1);
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.timing).toBeUndefined();
  });
});

describe('guard pins (verify round-2 survivors)', () => {
  async function pageWith(
    events: ManagedAgentSessionEvent[],
    listActivity: NonNullable<
      ManagedAgentProvider['diagnostics']
    >['listActivity'],
  ) {
    const client = createManagedTrajectoryTranscriptClient(
      fakeProvider({
        getTranscript: vi.fn(async () => transcript(events)),
        listActivity,
      }),
      REQUEST,
    );
    return client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });
  }

  const completion = (status: string, extra: Record<string, unknown> = {}) => [
    event(5, 'tool_requested', {
      toolCallId: 'call-1',
      toolName: 'read_file',
      status: 'pending',
    }),
    event(6, 'tool_started', {
      toolCallId: 'call-1',
      toolName: 'read_file',
      status: 'in_progress',
    }),
    event(7, 'tool_completed', {
      toolCallId: 'call-1',
      toolName: 'read_file',
      status,
      ...extra,
    }),
  ];

  const toolRow = (events: readonly DaemonEvent[]) => {
    const row = buildTrajectory(projectTrajectoryWindow([...events])).rows.find(
      (candidate) => candidate.kind === 'tool',
    );
    return row?.kind === 'tool' ? row : undefined;
  };

  // One violated condition per row: a `completed` status string leaves the
  // boolean flag as the only signal, and a flag-free row leaves the status
  // string as the only signal, so removing either branch turns a row red.
  it.each([
    ['cancelled', 'completed', { cancelled: true }],
    ['failed', 'completed', { failed: true }],
    ['failed', 'failed', {}],
    ['failed', 'error', {}],
    ['cancelled', 'cancelled', {}],
    ['cancelled', 'canceled', {}],
    ['completed', 'completed', {}],
  ])(
    'settles a history completion as %s (status %s)',
    async (expected, status, extra) => {
      const page = await pageWith(
        completion(status, extra),
        vi.fn(async () => toolsPage([])),
      );
      expect(toolRow(page.events)?.block.status).toBe(expected);
    },
  );

  it('omits an empty tool name instead of carrying it', async () => {
    const page = await pageWith(
      [
        event(6, 'tool_started', {
          toolCallId: 'call-1',
          toolName: '',
          status: 'in_progress',
        }),
      ],
      vi.fn(async () => toolsPage([])),
    );
    const update = (page.events[0]!.data as { update: Record<string, unknown> })
      .update;
    expect('toolName' in update).toBe(false);
  });

  it.each([['-5'], [String(Number.MAX_SAFE_INTEGER + 1)]])(
    'refuses a %s duration measurement at the frame layer',
    async (duration) => {
      const page = await pageWith(
        completion('completed'),
        vi.fn(async () => toolsPage([measured('call-1', duration)])),
      );
      // Assert on the raw frames: the SDK reducer also rejects negative
      // durations downstream, so a panel-level assertion would survive the
      // adapter guard's mutation.
      expect(
        page.events.some((frame) =>
          JSON.stringify(frame.data).includes('"timing"'),
        ),
      ).toBe(false);
    },
  );

  it('carries toolStatus cancelled from a cancelled execution', async () => {
    const page = await pageWith(
      completion('completed'),
      vi.fn(async () =>
        toolsPage([measured('call-1', '12', { execution: 'cancelled' })]),
      ),
    );
    expect(toolRow(page.events)?.toolStatus).toBe('cancelled');
  });

  it('keeps the newest measurement when the same call appears on two pages', async () => {
    // Two timed calls: the first page covers only one, so the walk must read
    // the second page — a single-call fixture would early-stop and never
    // exercise the dedupe guard.
    const events = [
      ...completion('completed'),
      event(8, 'tool_requested', {
        toolCallId: 'call-2',
        toolName: 'grep',
        status: 'pending',
      }),
      event(9, 'tool_started', {
        toolCallId: 'call-2',
        toolName: 'grep',
        status: 'in_progress',
      }),
      event(10, 'tool_completed', {
        toolCallId: 'call-2',
        toolName: 'grep',
        status: 'completed',
      }),
    ];
    const listActivity = vi
      .fn()
      .mockResolvedValueOnce(
        toolsPage([measured('call-1', '77')], {
          hasMore: true,
          nextCursor: 'older',
        }),
      )
      .mockResolvedValueOnce(
        toolsPage([
          measured('call-1', '5'),
          // The measurement's tool name must agree with the transcript block's
          // (buildTrajectory refuses mismatched claims); production derives
          // both from the same tool.
          measured('call-2', '9', { toolName: 'grep' }),
        ]),
      );
    const page = await pageWith(events, listActivity);
    expect(listActivity).toHaveBeenCalledTimes(2);
    const durations = new Map(
      buildTrajectory(projectTrajectoryWindow(page.events)).rows.flatMap(
        (row) =>
          row.kind === 'tool'
            ? [[row.block.toolCallId, row.timing?.durationMs] as const]
            : [],
      ),
    );
    expect(durations.get('call-1')).toBe(77);
    expect(durations.get('call-2')).toBe(9);
  });

  it('stops on a non-tools activity page', async () => {
    const listActivity = vi.fn(
      async (): Promise<Schemas['ManagedDiagnosticActivityPage']> => ({
        ...toolsPage([]),
        kind: 'files',
        items: [],
        hasMore: true,
        nextCursor: 'more',
      }),
    );
    const page = await pageWith(completion('completed'), listActivity);
    expect(listActivity).toHaveBeenCalledTimes(1);
    expect(toolRow(page.events)?.timing).toBeUndefined();
  });

  it('stops at hasMore false even with a stale cursor', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([measured('call-other', '5')], {
        hasMore: false,
        nextCursor: 'stale',
      }),
    );
    const page = await pageWith(completion('completed'), listActivity);
    expect(listActivity).toHaveBeenCalledTimes(1);
    expect(toolRow(page.events)?.timing).toBeUndefined();
  });

  it('stops when hasMore is true but the cursor is missing', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([measured('call-other', '5')], {
        hasMore: true,
        nextCursor: null,
      }),
    );
    await pageWith(completion('completed'), listActivity);
    expect(listActivity).toHaveBeenCalledTimes(1);
  });

  // The projector's normalizeData sets both flags for a cancelled completion
  // (failed is true for failed/cancelled statuses), so the cancelled check
  // must run first — swapping the two flag branches settles this as failed.
  it('settles a both-flags cancelled completion as cancelled, not failed', async () => {
    const page = await pageWith(
      completion('cancelled', { cancelled: true, failed: true }),
      vi.fn(async () => toolsPage([])),
    );
    expect(toolRow(page.events)?.block.status).toBe('cancelled');
  });

  it('omits an empty title instead of carrying it', async () => {
    const page = await pageWith(
      [
        event(6, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
          title: '',
          status: 'in_progress',
        }),
      ],
      vi.fn(async () => toolsPage([])),
    );
    const update = (page.events[0]!.data as { update: Record<string, unknown> })
      .update;
    expect('title' in update).toBe(false);
  });
});

describe('managedTrajectoryLiveFrames', () => {
  it('emits a started tool lifecycle frame the SDK parser accepts', () => {
    const frames = managedTrajectoryLiveFrames(
      event(11, 'tool_started', {
        toolCallId: 'call-1',
        toolName: 'read_file',
        status: 'in_progress',
      }),
    );
    expect(frames).toHaveLength(1);
    const update = (frames[0]!.data as { update: Record<string, unknown> })
      .update;
    const lifecycle = extractToolLifecycle(update);
    expect(lifecycle).toMatchObject({
      kind: 'tool',
      executionId: 'call-1',
      callId: 'call-1',
      toolName: 'read_file',
      phase: 'started',
      executionStatus: 'running',
      startedAt: 1_011,
    });
    expect(frames[0]!.id).toBe(11);
  });

  it('names a title-only live start from its title', () => {
    const frames = managedTrajectoryLiveFrames(
      event(17, 'tool_started', {
        toolCallId: 'call-1',
        title: 'Read spec.md',
      }),
    );
    expect(frames).toHaveLength(1);
    const update = (frames[0]!.data as { update: Record<string, unknown> })
      .update;
    expect(extractToolLifecycle(update)).toMatchObject({
      kind: 'tool',
      callId: 'call-1',
      toolName: 'Read spec.md',
      phase: 'started',
    });
  });

  it('emits nothing for completions, requests, or unnamed tools', () => {
    expect(
      managedTrajectoryLiveFrames(
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
      ),
    ).toEqual([]);
    expect(managedTrajectoryLiveFrames(event(13, 'agent_started'))).toEqual([]);
    expect(
      managedTrajectoryLiveFrames(
        event(14, 'tool_started', { toolCallId: 'call-1' }),
      ),
    ).toEqual([]);
    expect(
      managedTrajectoryLiveFrames(
        event(15, 'tool_started', { toolCallId: 'call-1', toolName: '' }),
      ),
    ).toEqual([]);
    expect(
      managedTrajectoryLiveFrames(
        event(15, 'tool_started', { toolCallId: 'call-1', title: '' }),
      ),
    ).toEqual([]);
  });

  it('maps a stream gap onto state_resync_required', () => {
    expect(managedTrajectoryLiveFrames(event(15, 'stream_gap'))).toEqual([
      { v: 1, type: 'state_resync_required', data: { reason: 'stream_gap' } },
    ]);
  });

  it('emits nothing for a live start with an empty call id', () => {
    expect(
      managedTrajectoryLiveFrames(
        event(16, 'tool_started', { toolCallId: '', toolName: 'read_file' }),
      ),
    ).toEqual([]);
  });

  it('trims a padded live tool call id on the started frame', () => {
    const frames = managedTrajectoryLiveFrames(
      event(18, 'tool_started', {
        toolCallId: '  call-trim  ',
        toolName: 'read_file',
        status: 'in_progress',
      }),
    );
    expect(frames).toHaveLength(1);
    const update = (frames[0]!.data as { update: Record<string, unknown> })
      .update;
    expect(extractToolLifecycle(update)).toMatchObject({
      kind: 'tool',
      executionId: 'call-trim',
      callId: 'call-trim',
      phase: 'started',
    });
  });
});

describe('createManagedTrajectoryLiveFeed', () => {
  function feedProvider(
    events: ManagedAgentSessionEvent[],
    listActivity?: NonNullable<
      ManagedAgentProvider['diagnostics']
    >['listActivity'],
    fail?: Error,
  ) {
    const seen: Array<{ lastEventId?: number; signal?: AbortSignal }> = [];
    const provider = fakeProvider({
      listActivity,
      async *subscribeEvents(_sessionId, opts) {
        seen.push({ lastEventId: opts.lastEventId, signal: opts.signal });
        opts.onEstablished?.();
        for (const item of events) {
          if (opts.signal?.aborted) throw new Error('aborted');
          yield item;
        }
        if (fail) throw fail;
      },
    });
    return { provider, seen };
  }

  async function collect(feed: AsyncIterable<DaemonEvent>) {
    const frames: DaemonEvent[] = [];
    for await (const frame of feed) frames.push(frame);
    return frames;
  }

  it('asks for a window refresh when a user shell command completes', async () => {
    const onTurnSettled = vi.fn();
    const listActivity = vi.fn(async () => toolsPage([]));
    const { provider } = feedProvider(
      [
        event(11, 'user_shell', {
          itemId: 'cmd-1',
          command: 'pwd',
          output: '/workspace\n',
          exitCode: 0,
        }),
      ],
      listActivity,
    );
    await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
        onTurnSettled,
      }),
    );
    expect(listActivity).not.toHaveBeenCalled();
    expect(onTurnSettled).toHaveBeenCalledTimes(1);
    expect(onTurnSettled).toHaveBeenCalledWith({
      resetLiveOverlays: false,
      eventId: 11,
    });
  });

  it('asks for a window refresh when a context compaction completes', async () => {
    const onTurnSettled = vi.fn();
    const listActivity = vi.fn(async () => toolsPage([]));
    const { provider } = feedProvider(
      [
        event(12, 'context_compacted', {
          itemId: 'context_compaction_1',
          compactionRevision: 42,
          contextCompression: {
            phase: 'done',
            originalTokenCount: 200,
            newTokenCount: 80,
            originalTokenCountIsEstimated: false,
            newTokenCountIsEstimated: true,
          },
        }),
      ],
      listActivity,
    );
    await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
        onTurnSettled,
      }),
    );
    expect(listActivity).not.toHaveBeenCalled();
    expect(onTurnSettled).toHaveBeenCalledTimes(1);
    expect(onTurnSettled).toHaveBeenCalledWith({
      resetLiveOverlays: false,
      eventId: 12,
    });
  });

  it('signals establishment, starts tools, and settles them from one activity read', async () => {
    const onTurnSettled = vi.fn();
    const listActivity = vi.fn(async () =>
      toolsPage([measured('call-1', '40')]),
    );
    const { provider, seen } = feedProvider(
      [
        event(11, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(13, 'completed', {}),
      ],
      listActivity,
    );
    const frames = (await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
        lastEventId: 10,
        onTurnSettled,
      }),
    )) as Array<{ type: string; id?: number; data?: unknown }>;

    expect(seen[0]!.lastEventId).toBe(10);
    expect(frames[0]!.type).toBe('replay_complete');
    expect(listActivity).toHaveBeenCalledTimes(1);
    expect(onTurnSettled).toHaveBeenCalledTimes(1);

    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, {
      sessionId: SESSION_ID,
      scope: 'scope',
      epoch: 'epoch-1',
      lastEventId: 10,
      events: [],
      incomplete: false,
    });
    for (const frame of frames) store.ingest(owner, frame as never, 'epoch-1');
    const snapshot = store.getSnapshot();
    expect(snapshot.status).toBe('live');
    const entry = snapshot.tools.entries.get(
      JSON.stringify([SESSION_ID, null, 'call-1']),
    );
    expect(entry?.status).toBe('success');
    expect(
      entry?.event.phase === 'ended' &&
        entry.event.executionStatus !== 'not_started' &&
        entry.event.executionDurationMs,
    ).toBe(40);
  });

  it('settles a title-only live tool with its measured duration', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([measured('call-title', '777')]),
    );
    const { provider } = feedProvider(
      [
        event(11, 'tool_started', {
          toolCallId: 'call-title',
          title: 'Read spec.md',
        }),
        event(12, 'tool_completed', {
          toolCallId: 'call-title',
          title: 'Read spec.md',
        }),
        event(13, 'completed', {}),
      ],
      listActivity,
    );
    const frames = await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    );
    const lifecycle = frames.flatMap((frame) => {
      const update = (
        frame.data as { update?: Record<string, unknown> } | undefined
      )?.update;
      return update ? [extractToolLifecycle(update)] : [];
    });
    expect(lifecycle).toMatchObject([
      { callId: 'call-title', toolName: 'Read spec.md', phase: 'started' },
      {
        callId: 'call-title',
        toolName: 'Read spec.md',
        phase: 'ended',
        executionDurationMs: 777,
      },
    ]);
  });

  it('settles a live tool against a padded activity call id', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([measured(' call-1 ', '40')]),
    );
    const { provider } = feedProvider(
      [
        event(11, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(13, 'completed', {}),
      ],
      listActivity,
    );
    const frames = await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    );
    const lifecycle = frames.flatMap((frame) => {
      const update = (
        frame.data as { update?: Record<string, unknown> } | undefined
      )?.update;
      return update ? [extractToolLifecycle(update)] : [];
    });
    expect(lifecycle).toMatchObject([
      { callId: 'call-1', phase: 'started' },
      { callId: 'call-1', phase: 'ended', executionDurationMs: 40 },
    ]);
  });

  it('leaves the overlay to the window refresh when no measurement exists', async () => {
    const onTurnSettled = vi.fn();
    const { provider } = feedProvider(
      [
        event(11, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(13, 'completed', {}),
      ],
      vi.fn(async () => toolsPage([invocation('call-1')])),
    );
    const frames = (await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
        onTurnSettled,
      }),
    )) as Array<{ type: string; data?: unknown }>;
    expect(onTurnSettled).toHaveBeenCalledTimes(1);
    const lifecycleFrames = frames.filter((frame) =>
      JSON.stringify(frame.data ?? {}).includes('toolLifecycle'),
    );
    expect(lifecycleFrames).toHaveLength(1); // started only
  });

  it('drops settlement frames that would invert recorded time', async () => {
    const { provider } = feedProvider(
      [
        event(
          11,
          'tool_started',
          {
            toolCallId: 'call-1',
            toolName: 'read_file',
          },
          2_000,
        ),
        event(
          12,
          'tool_completed',
          {
            toolCallId: 'call-1',
            toolName: 'read_file',
          },
          1_500,
        ),
        event(13, 'completed', {}),
      ],
      vi.fn(async () => toolsPage([measured('call-1', '40')])),
    );
    const frames = (await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    )) as Array<{ data?: unknown }>;
    const ended = frames.filter((frame) =>
      JSON.stringify(frame.data ?? {}).includes('"phase":"ended"'),
    );
    expect(ended).toHaveLength(0);
  });

  it('ends with state_resync_required on a stream gap', async () => {
    const { provider } = feedProvider([
      event(11, 'tool_started', {
        toolCallId: 'call-1',
        toolName: 'read_file',
      }),
      event(12, 'stream_gap'),
      event(13, 'completed', {}),
    ]);
    const frames = (await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    )) as Array<{ type: string }>;
    expect(frames[frames.length - 1]!.type).toBe('state_resync_required');
    expect(frames.some((frame) => frame.type === 'replay_complete')).toBe(true);
  });

  it('surfaces subscription failures to the consumer', async () => {
    const failure = new Error('stream broke');
    const { provider } = feedProvider([], undefined, failure);
    await expect(
      collect(
        createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
          request: REQUEST,
        }),
      ),
    ).rejects.toBe(failure);
  });

  it('aborts the subscription when the consumer returns early', async () => {
    const { provider, seen } = feedProvider([
      event(11, 'tool_started', {
        toolCallId: 'call-1',
        toolName: 'read_file',
      }),
      event(12, 'completed', {}),
    ]);
    const iterator = createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
      request: REQUEST,
    })[Symbol.asyncIterator]();
    await iterator.next(); // replay_complete
    await iterator.return!();
    expect(seen[0]!.signal?.aborted).toBe(true);
  });

  it.each(['failed', 'cancelled'] as const)(
    'settles overlays and notifies on a %s turn',
    async (turnType) => {
      const onTurnSettled = vi.fn();
      const listActivity = vi.fn(async () =>
        toolsPage([measured('call-1', '40')]),
      );
      const { provider } = feedProvider(
        [
          event(11, 'tool_started', {
            toolCallId: 'call-1',
            toolName: 'read_file',
          }),
          event(12, 'tool_completed', {
            toolCallId: 'call-1',
            toolName: 'read_file',
          }),
          event(13, turnType, {}),
        ],
        listActivity,
      );
      const frames = await collect(
        createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
          request: REQUEST,
          onTurnSettled,
        }),
      );
      expect(onTurnSettled).toHaveBeenCalledTimes(1);
      expect(listActivity).toHaveBeenCalledTimes(1);
      expect(
        frames.filter((frame) =>
          JSON.stringify(frame.data).includes('"phase":"ended"'),
        ),
      ).toHaveLength(1);
    },
  );

  it('ends the feed at a stream gap even when more tool events follow', async () => {
    const { provider } = feedProvider([
      event(11, 'tool_started', {
        toolCallId: 'call-1',
        toolName: 'read_file',
      }),
      event(12, 'stream_gap'),
      event(13, 'tool_started', {
        toolCallId: 'call-2',
        toolName: 'grep',
      }),
    ]);
    const frames = await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    );
    expect(frames.at(-1)?.type).toBe('state_resync_required');
    expect(
      frames.filter((frame) =>
        JSON.stringify(frame.data).includes('"phase":"started"'),
      ),
    ).toHaveLength(1);
  });

  it('aborts the subscription when the outer request signal aborts', async () => {
    const outer = new AbortController();
    const { provider, seen } = feedProvider([
      event(11, 'tool_started', {
        toolCallId: 'call-1',
        toolName: 'read_file',
      }),
      event(12, 'completed', {}),
    ]);
    const iterator = createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
      request: { ...REQUEST, signal: outer.signal },
    })[Symbol.asyncIterator]();
    await iterator.next(); // replay_complete
    outer.abort();
    let ended = false;
    while (!ended) {
      try {
        ended = (await iterator.next()).done === true;
      } catch {
        ended = true;
      }
    }
    expect(seen[0]!.signal?.aborted).toBe(true);
  });

  it('refuses to start when the outer signal is already aborted', async () => {
    const outer = new AbortController();
    outer.abort();
    const { provider, seen } = feedProvider([
      event(11, 'tool_started', {
        toolCallId: 'call-1',
        toolName: 'read_file',
      }),
    ]);
    await expect(
      collect(
        createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
          request: { ...REQUEST, signal: outer.signal },
        }),
      ),
    ).rejects.toThrow('aborted');
    expect(seen[0]!.signal?.aborted).toBe(true);
  });

  it('keeps the feed alive and settles through the refresh when the activity read fails', async () => {
    const onTurnSettled = vi.fn();
    const listActivity = vi.fn(async () => {
      throw Object.assign(new Error('diagnostics down'), { status: 503 });
    });
    const { provider } = feedProvider(
      [
        event(11, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(13, 'completed', {}),
        event(14, 'tool_started', {
          toolCallId: 'call-2',
          toolName: 'grep',
        }),
      ],
      listActivity,
    );
    const frames = await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
        onTurnSettled,
      }),
    );
    expect(onTurnSettled).toHaveBeenCalledTimes(1);
    expect(
      frames.filter((frame) =>
        JSON.stringify(frame.data).includes('"phase":"started"'),
      ),
    ).toHaveLength(2);
    expect(
      frames.some((frame) =>
        JSON.stringify(frame.data).includes('"phase":"ended"'),
      ),
    ).toBe(false);
  });

  it('consumes observed starts even when the settlement read fails', async () => {
    const listActivity = vi
      .fn()
      .mockRejectedValueOnce(new Error('diagnostics down'))
      .mockResolvedValueOnce(toolsPage([measured('call-1', '40')]));
    const { provider } = feedProvider(
      [
        event(11, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(13, 'completed', {}),
        event(14, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(15, 'completed', {}),
      ],
      listActivity,
    );
    const frames = await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    );
    expect(listActivity).toHaveBeenCalledTimes(2);
    expect(
      frames.some((frame) =>
        JSON.stringify(frame.data).includes('"phase":"ended"'),
      ),
    ).toBe(false);
  });

  it('emits one ended frame when a completion is delivered twice', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([measured('call-1', '40')]),
    );
    const { provider } = feedProvider(
      [
        event(11, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(13, 'completed', {}),
        event(14, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(15, 'completed', {}),
      ],
      listActivity,
    );
    const frames = await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    );
    expect(
      frames.filter((frame) =>
        JSON.stringify(frame.data).includes('"phase":"ended"'),
      ),
    ).toHaveLength(1);
  });

  it('never settles a completion whose start was not observed', async () => {
    const listActivity = vi.fn(async () =>
      toolsPage([measured('call-1', '40')]),
    );
    const { provider } = feedProvider(
      [
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(13, 'completed', {}),
      ],
      listActivity,
    );
    const frames = await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    );
    expect(listActivity).toHaveBeenCalledTimes(1);
    expect(
      frames.some((frame) =>
        JSON.stringify(frame.data).includes('"phase":"ended"'),
      ),
    ).toBe(false);
  });

  it('never registers a start for an empty call id', async () => {
    const listActivity = vi.fn(async () => toolsPage([measured('', '40')]));
    const { provider } = feedProvider(
      [
        event(11, 'tool_started', { toolCallId: '', toolName: 'read_file' }),
        event(12, 'tool_completed', { toolCallId: '', toolName: 'read_file' }),
        event(13, 'completed', {}),
      ],
      listActivity,
    );
    const frames = await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    );
    expect(
      frames.filter((frame) =>
        JSON.stringify(frame.data).includes('toolLifecycle'),
      ),
    ).toHaveLength(0);
    expect(listActivity).not.toHaveBeenCalled();
  });

  it('keeps concurrent next() calls reachable', async () => {
    // Gate the subscription so both next() calls park on an empty queue:
    // replay_complete is pushed synchronously at iterator creation, so
    // without the gate the first caller would never wait and a single wake
    // slot could not be observed starving it.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = fakeProvider({
      async *subscribeEvents(_sessionId, opts) {
        opts.onEstablished?.();
        await gate;
        yield event(11, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        });
        yield event(12, 'completed', {});
      },
    });
    const iterator = createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
      request: REQUEST,
    })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({
      type: 'replay_complete',
    });
    const first = iterator.next();
    const second = iterator.next();
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.done).toBe(false);
    expect(JSON.stringify((a.value as { data: unknown }).data)).toContain(
      '"phase":"started"',
    );
    expect(b.done).toBe(true);
    await iterator.return!();
  });

  it('keeps a partial executor measurement on the live settle', async () => {
    const { provider } = feedProvider(
      [
        event(11, 'tool_started', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(12, 'tool_completed', {
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(13, 'completed', {}),
      ],
      vi.fn(async () =>
        toolsPage([
          measured('call-1', '1234', {
            measurements: {
              sourceSequence: '9',
              availability: 'partial',
              executionDurationMs: '1234',
              file: null,
            },
          }),
        ]),
      ),
    );
    const frames = (await collect(
      createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
        request: REQUEST,
      }),
    )) as Array<{ data?: { update?: Record<string, unknown> } }>;
    const ended = frames
      .map((frame) =>
        frame.data?.update ? extractToolLifecycle(frame.data.update) : null,
      )
      .filter((entry) => entry?.phase === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      callId: 'call-1',
      executionDurationMs: 1234,
    });
  });
});

describe('readManagedTrajectoryBootstrap', () => {
  it('returns the latest page with the coverage sequence for live resume', async () => {
    const getTranscript = vi.fn(async () =>
      transcript(toolEvents('call-1'), { olderCursor: 'older' }),
    );
    const bootstrap = await readManagedTrajectoryBootstrap(
      fakeProvider({ getTranscript }),
      SESSION_ID,
      REQUEST,
      { toolTiming: false },
    );
    expect(bootstrap.lastEventId).toBe(7);
    expect(bootstrap.page.hasMore).toBe(true);
    expect(bootstrap.page.nextCursor).toBe('older');
    expect(getTranscript).toHaveBeenCalledWith(SESSION_ID, {
      ...REQUEST,
      limit: MANAGED_TRAJECTORY_PAGE_LIMIT,
    });
  });
});
