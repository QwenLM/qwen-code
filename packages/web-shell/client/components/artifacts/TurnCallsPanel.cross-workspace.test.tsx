// @vitest-environment jsdom
// Split out of the oversized TurnCallsPanel suite with the same mock seams.

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonSessionTurnIndexEntry } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../../constants/sessions';

const {
  transcript,
  connection,
  client,
  loadCalls,
  fileActions,
  navigation,
  navigationStore,
  prompt,
  workspaceTargetCwds,
} = vi.hoisted(() => ({
  transcript: { blocks: [] as unknown[] },
  connection: {
    sessionId: undefined as string | undefined,
    workspaceCwd: '/workspace',
  },
  client: {
    getSessionTurnIndexPage: vi.fn(),
    getSessionTranscriptPage: vi.fn(),
    getSessionToolCalls: vi.fn(),
    workspaceByCwd: vi.fn(),
  },
  loadCalls: vi.fn(),
  fileActions: { stat: vi.fn() },
  prompt: { status: 'idle' },
  workspaceTargetCwds: [] as (string | undefined)[],
  navigationStore: {
    refreshHead: vi.fn(),
    loadOrdinal: vi.fn(),
    listeners: new Set<() => void>(),
  },
  navigation: {
    mode: 'ready',
    error: undefined as { operation: string; message: string } | undefined,
    totalTurns: 0,
    indexPages: new Map<
      number,
      { snapshot?: string; turns: DaemonSessionTurnIndexEntry[] }
    >(),
    locations: new Map<
      string,
      { turnId: string; blockId: string; view: 'live' | 'historical' }
    >(),
    provisionalTurns: [] as Array<{
      promptId: string;
      provisionalId: string;
      blockId?: string;
      label: string;
    }>,
  },
}));

vi.mock('./loadTurnCalls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./loadTurnCalls')>()),
  loadTurnCalls: loadCalls,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const { useReducer, useEffect } = await import('react');
  return {
    useTranscriptBlocks: () => transcript.blocks,
    useWorkspace: () => ({ client, status: 'connected' }),
    useConnection: () => connection,
    usePromptStatus: () => prompt.status,
    useTurnNavigationState: () => {
      const [, update] = useReducer((n: number) => n + 1, 0);
      useEffect(() => {
        navigationStore.listeners.add(update);
        return () => {
          navigationStore.listeners.delete(update);
        };
      }, []);
      const totalTurns = Math.max(
        navigation.totalTurns,
        ...[...navigation.indexPages.values()].flatMap((page) =>
          page.turns.map((turn) => turn.ordinal + 1),
        ),
      );
      return {
        ...navigation,
        totalTurns,
        effectiveTurnCount: totalTurns + navigation.provisionalTurns.length,
      };
    },
    useTurnNavigationStore: () => navigationStore,
  };
});

vi.mock('../../utils/workspace-context.js', () => ({
  useOptionalWorkspaceRuntime: () => ({
    client,
    status: 'connected',
    actions: fileActions,
  }),
}));

vi.mock('./artifact-workspace-target.js', () => ({
  useArtifactWorkspaceTargetFromRuntime: (
    _workspace: unknown,
    _actions: unknown,
    cwd: string | undefined,
  ) => {
    workspaceTargetCwds.push(cwd);
    return { actions: fileActions };
  },
}));

vi.mock('./useArtifactWorkspaceTarget', () => ({
  useArtifactWorkspaceTarget: () => ({ actions: fileActions }),
}));

const { TurnCallsPanel } = await import('./TurnCallsPanel');

const { loadTurnCalls: realLoadTurnCalls } =
  await vi.importActual<typeof import('./loadTurnCalls')>('./loadTurnCalls');

beforeEach(() => {
  client.workspaceByCwd.mockReturnValue(client);
  prompt.status = 'idle';
  navigation.mode = 'ready';
  navigation.error = undefined;
  navigation.totalTurns = 0;
  navigation.indexPages.clear();
  navigation.locations.clear();
  connection.workspaceCwd = '/workspace';
  workspaceTargetCwds.length = 0;
  fileActions.stat.mockReset();
  const loadIndex = async (start?: number) => {
    try {
      const page = await client.getSessionTurnIndexPage(connection.sessionId, {
        limit: 100,
        ...(start !== undefined ? { start } : {}),
      });
      navigation.indexPages = new Map(
        start === undefined ? [] : navigation.indexPages,
      );
      navigation.indexPages.set(page.start, page);
      navigation.totalTurns = page.totalTurns;
      navigation.error = undefined;
    } catch {
      navigation.error = { operation: 'index', message: 'unavailable' };
    }
    navigationStore.listeners.forEach((listener) => listener());
  };
  navigationStore.refreshHead.mockReset().mockImplementation(() => loadIndex());
  navigationStore.loadOrdinal
    .mockReset()
    .mockImplementation((ordinal: number) =>
      loadIndex(Math.floor(ordinal / 100) * 100),
    );
  navigation.provisionalTurns = [];
  loadCalls.mockReset().mockImplementation(realLoadTurnCalls);
  client.getSessionToolCalls.mockReset();
  client.getSessionTurnIndexPage.mockReset().mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 0,
    turns: [],
  });
});

const base = {
  kind: 'tool',
  title: '',
  status: 'completed',
  preview: {},
  clientReceivedAt: 1000,
  createdAt: 1000,
  updatedAt: 1000,
};

function toolBlock(overrides: Record<string, unknown>) {
  return { ...base, ...overrides } as never;
}

function userBlock(id: string, eventId: number) {
  return {
    id,
    kind: 'user',
    text: 'prompt',
    eventId,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  } as never;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.useRealTimers();
  connection.sessionId = undefined;
  vi.clearAllMocks();
});

function render(ui: ReactNode, language: 'en' | 'zh-CN' = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<I18nProvider language={language}>{ui}</I18nProvider>);
  });
  return container;
}
function recordedCalls(recordId: string, description: string) {
  return {
    v: 1 as const,
    sessionId: 'session',
    turnId: recordId,
    events: [
      {
        v: 1 as const,
        type: 'session_update' as const,
        data: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Recorded prompt' },
          _meta: { qwenTranscript: { sourceRecordIds: [recordId] } },
        },
      },
      {
        v: 1 as const,
        type: 'session_update' as const,
        data: {
          sessionUpdate: 'tool_call',
          toolCallId: `${recordId}-call`,
          status: 'completed',
          rawInput: { description },
          _meta: { toolName: 'read_file', startedAt: 1000, durationMs: 500 },
        },
      },
    ],
  };
}

it('resolves file links in the turn owner workspace, not the current session', async () => {
  // Regression for #18198: the tab lists a turn from session A (workspace
  // /workspace-a) but the app-level connection still reports the previous
  // workspace (/workspace-b) after switching workspaces. File links in the
  // turn must be stat'd and opened in /workspace-a; resolving them in
  // /workspace-b fails with ENOENT.
  connection.sessionId = 'session-a';
  connection.workspaceCwd = '/workspace-b';
  fileActions.stat.mockResolvedValue({ type: 'file' });
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'read',
      toolCallId: 'read',
      toolName: 'read_file',
      title: 'ReadFile: docs/runbooks/agent-briefs.md',
      rawInput: {
        file_path: 'docs/runbooks/agent-briefs.md',
        description: 'Read the runbook',
      },
    }),
  ];
  const onOpenFile = vi.fn();
  await act(async () => {
    render(
      <TurnCallsPanel
        turnId="u1"
        ownerSessionId="session-a"
        workspaceCwd="/workspace-a"
        onOpenFile={onOpenFile}
      />,
    );
  });
  await act(async () => {});
  expect(client.workspaceByCwd).toHaveBeenCalledWith('/workspace-a');
  expect(client.workspaceByCwd).not.toHaveBeenCalledWith('/workspace-b');
  expect(workspaceTargetCwds).toContain('/workspace-a');
  expect(workspaceTargetCwds).not.toContain('/workspace-b');
  const buttons = [...(container?.querySelectorAll('button') ?? [])].filter(
    (button) => button.getAttribute('aria-label') === 'View file',
  );
  expect(buttons).toHaveLength(1);
  await act(async () => buttons[0]?.click());
  expect(onOpenFile).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: 'attachment',
      workspaceCwd: '/workspace-a',
      workspacePath: 'docs/runbooks/agent-briefs.md',
    }),
  );
});

it('loads and renders saved tool calls for a foreign owner session', async () => {
  connection.sessionId = 'session-b';
  connection.workspaceCwd = '/workspace-b';
  transcript.blocks = [
    userBlock('u-b', 1),
    toolBlock({
      id: 'live-b',
      toolCallId: 'live-b',
      toolName: 'read_file',
      rawInput: { file_path: 'session-b-only.ts' },
    }),
  ];
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('record-a', 'Foreign session call'),
  );
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="u-a"
        ownerSessionId="session-a"
        workspaceCwd="/workspace-a"
        recordId="record-a"
        promptLabel="Session A prompt"
      />,
    ),
  );
  expect(client.workspaceByCwd).toHaveBeenCalledWith('/workspace-a');
  expect(client.getSessionToolCalls).toHaveBeenCalledWith(
    'session-a',
    'record-a',
  );
  expect(container?.textContent).toContain('Foreign session call');
  expect(container?.textContent).toContain('Session A prompt');
  expect(container?.textContent).not.toContain('session-b-only.ts');
  expect(container?.querySelector('[aria-label="Prompt"]')).toBeNull();
});

it('pages turn-index lookups and loads tool calls against the foreign owner session', async () => {
  connection.sessionId = 'session-b';
  transcript.blocks = [];
  const size = WEB_SHELL_TURN_INDEX_PAGE_SIZE;
  client.getSessionTurnIndexPage
    .mockResolvedValueOnce({
      snapshot: 'snapshot-a',
      start: size,
      totalTurns: size * 2,
      turns: [
        {
          ordinal: size,
          turnId: 'later-record',
          promptId: 'later-prompt',
          kind: 'prompt',
          label: 'Later',
        },
      ],
    })
    .mockResolvedValueOnce({
      snapshot: 'snapshot-a',
      start: 0,
      totalTurns: size * 2,
      turns: [
        {
          ordinal: 0,
          turnId: 'record-a',
          promptId: 'prompt-a',
          kind: 'prompt',
          label: 'Owner prompt',
        },
      ],
    });
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('record-a', 'Foreign prompt calls'),
  );
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="unresolved"
        ownerSessionId="session-a"
        promptId="prompt-a"
      />,
    ),
  );
  expect(client.getSessionTurnIndexPage.mock.calls).toEqual([
    ['session-a', { limit: size }],
    ['session-a', { snapshot: 'snapshot-a', start: 0, limit: size }],
  ]);
  expect(client.getSessionToolCalls).toHaveBeenCalledWith(
    'session-a',
    'record-a',
  );
  expect(container?.textContent).toContain('Foreign prompt calls');
});

it('renders a foreign-owner turn from promptId alone without showing an unresolved alert', async () => {
  connection.sessionId = 'session-b';
  connection.workspaceCwd = '/workspace-b';
  transcript.blocks = [];
  client.getSessionTurnIndexPage.mockResolvedValueOnce({
    snapshot: 'snapshot-live',
    start: 0,
    totalTurns: 1,
    turns: [
      {
        ordinal: 0,
        turnId: 'record-live',
        promptId: 'prompt-live',
        kind: 'prompt',
        label: 'Live foreign prompt',
      },
    ],
  });
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('record-live', 'A forwarded call'),
  );
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="live"
        ownerSessionId="session-a"
        workspaceCwd="/workspace-a"
        promptId="prompt-live"
      />,
    ),
  );
  expect(client.workspaceByCwd).toHaveBeenCalledWith('/workspace-a');
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledWith('session-a', {
    limit: WEB_SHELL_TURN_INDEX_PAGE_SIZE,
  });
  expect(client.getSessionToolCalls).toHaveBeenCalledWith(
    'session-a',
    'record-live',
  );
  expect(container?.querySelector('[role="alert"]')).toBeNull();
  expect(container?.textContent).not.toContain('Could not locate this prompt');
  expect(container?.textContent).toContain('A forwarded call');
});
