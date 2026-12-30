/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonEvent, DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages.js';
import {
  DaemonSessionProvider,
  useDaemonTranscriptStore,
  useDaemonTranscriptHistory,
  useDaemonTurnNavigationStore,
} from './DaemonSessionProvider.js';

const load = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/sdk/daemon')>()),
  DaemonSessionClient: class {
    static load = load;
  },
  DaemonClient: class {
    capabilities = async () => ({
      workspaceCwd,
      features: ['session_transcript_pagination', 'session_turn_navigation'],
    });
    brand = async () => ({});
    workspaceByCwd = () => this;
    ensureRuntime = async () => ({ ok: true });
    runtimeStatus = async () => ({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    });
    workspaceProviders = async () => ({ initialized: true, providers: [] });
    workspaceGit = async () => ({ branch: 'main' });
    workspaceConfigSkills = async () => ({ skills: [] });
    workspaceRuntimeSkills = async () => ({ skills: [] });
    listWorkspaceSessions = async () => [];
    getPendingPrompts = async () => ({ pendingPrompts: [] });
    getSessionTranscriptPage = async () => page;
    dispose = vi.fn();
  },
}));

const workspaceCwd = '/mock-workspace';
const sessionId = 'timing';
const promptId = 'prompt';
const timing = {
  kind: 'tool',
  callId: 'call',
  toolName: 'run_shell_command',
  startedAt: 1700000000000,
  durationMs: 15434,
};
function update(id: number, data: Record<string, unknown>): DaemonEvent {
  return { v: 1, id, type: 'session_update', promptId, data: { update: data } };
}
function user(id: number, recordId: string) {
  return update(id, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: recordId },
    _meta: {
      'qwen.session.recordId': recordId,
      qwenTranscript: { sourceRecordIds: [recordId] },
    },
  });
}
const tool = {
  toolCallId: timing.callId,
  _meta: { toolName: timing.toolName },
};
const events = [
  user(1, 'turn'),
  update(2, { ...tool, sessionUpdate: 'tool_call', status: 'in_progress' }),
  update(3, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: { timing },
  }),
  update(4, {
    ...tool,
    sessionUpdate: 'tool_call_update',
    status: 'completed',
  }),
];
const page = {
  v: 1,
  sessionId,
  events,
  hasMore: false,
  targetRecordId: 'turn',
  hasOlder: false,
};
const terminal: DaemonEvent = {
  v: 1,
  id: 6,
  type: 'turn_complete',
  promptId,
  data: { promptId, stopReason: 'end_turn' },
};

function queueSession(
  compactedReplay: DaemonEvent[],
  liveJournal: DaemonEvent[] = [],
  stream: DaemonEvent[] = [],
) {
  load.mockImplementationOnce(async (client: unknown) => ({
    client,
    sessionId,
    workspaceCwd,
    clientId: 'client',
    state: {},
    eventEpoch: 'epoch',
    session: { sessionId, workspaceCwd, sourceType: 'default' },
    hasActivePrompt: stream.length > 0,
    historyHasMore: compactedReplay.length > 0,
    supportedCommands: async () => undefined,
    lastEventId: liveJournal.at(-1)?.id ?? compactedReplay.at(-1)?.id ?? 0,
    replaySnapshot: { compactedReplay, liveJournal },
    replaySnapshotComplete: true,
    replayDegraded: false,
    consumeReplaySnapshot: () => ({ compactedReplay, liveJournal }),
    heartbeat: async () => ({ ok: true }),
    async *events ({ signal }: { signal: AbortSignal }) {
      yield* stream;
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
    },
    setLastEventId: vi.fn(),
    context: async () => ({ v: 1, sessionId, workspaceCwd, state: {} }),
    goal: async () => ({ snapshot: { v: 2, goal: null, activity: 'idle' } }),
    getContextUsage: async () => undefined,
    getPendingPrompts: async () => ({ pendingPrompts: [] }),
    getMidTurnMessages: async () => ({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    }),
    getTurnIndexPage: async () => ({
      v: 1,
      sessionId,
      snapshot: 's',
      totalTurns: 1,
      start: 0,
      turns: [{ ordinal: 0, turnId: 'turn', kind: 'prompt', label: 'turn' }],
    }),
    getTranscriptPage: async () => page,
    detach: async () => undefined,
  }));
}

let root: Root;
let store: ReturnType<typeof useDaemonTranscriptStore>;
let history: ReturnType<typeof useDaemonTranscriptHistory>;
let navigation: ReturnType<typeof useDaemonTurnNavigationStore>;
function Harness() {
  store = useDaemonTranscriptStore();
  history = useDaemonTranscriptHistory();
  navigation = useDaemonTurnNavigationStore();
  return null;
}
async function render() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(null, { status: 204 }),
  );
  root = createRoot(document.createElement('div'));
  await act(async () =>
    root.render(
      <DaemonSessionProvider
        baseUrl="http://127.0.0.1:4170"
        autoConnect
        sessionId={sessionId}
      >
        <Harness />
      </DaemonSessionProvider>,
    ),
  );
}
afterEach(() => {
  act(() => root.unmount());
  load.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function projected(
  source: readonly DaemonTranscriptBlock[] = store.getSnapshot().blocks,
) {
  return transcriptBlocksToDaemonMessages(source).flatMap((message) =>
    'tools' in message ? message.tools : [],
  );
}
const recorded = [
  {
    callId: timing.callId,
    status: 'completed',
    startTime: timing.startedAt,
    durationMs: timing.durationMs,
  },
];

it('projects recorded timing when resuming a session', async () => {
  queueSession(events);
  await render();
  expect(projected()).toMatchObject(recorded);
});
it('projects recorded timing when repairing a truncated live journal', async () => {
  queueSession(
    [],
    [
      events[0]!,
      {
        v: 1,
        type: 'history_truncated',
        promptId,
        data: {
          reason: 'replay_window_exceeded',
          scope: 'live_journal',
          truncatedEvents: 3,
          retainedEvents: 1,
          maxEvents: 10000,
          maxBytes: 2097152,
          fullTranscriptAvailable: true,
        },
      },
      update(5, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'tail' },
      }),
    ],
    [terminal],
  );
  queueSession([...events, terminal]);
  await render();
  await act(async () =>
    vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2)),
  );
  expect(projected()).toMatchObject(recorded);
});
it('projects recorded timing when prepending an earlier history page', async () => {
  queueSession([user(7, 'latest')]);
  await render();
  await act(async () => history.loadMore());
  expect(projected()).toMatchObject(recorded);
});
it('projects recorded timing in an isolated navigation page', async () => {
  queueSession([user(7, 'latest')]);
  await render();
  await act(async () => {
    await vi.waitFor(() => expect(navigation.getSnapshot().mode).toBe('ready'));
    await navigation.locateOrdinal(0);
  });
  const [historical] = navigation.getSnapshot().historicalPages.values();
  expect(historical).toBeDefined();
  expect(projected(historical!.blocks)).toMatchObject(recorded);
});
it('does not join replay timing on live SSE events', async () => {
  queueSession([], [], events);
  await render();
  await act(async () =>
    vi.waitFor(() =>
      expect(projected()).toMatchObject([
        { callId: timing.callId, status: 'completed' },
      ]),
    ),
  );
  expect(projected()[0]?.startTime).toBeUndefined();
  expect(projected()[0]?.durationMs).toBeUndefined();
});
