// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonSessionTurnIndexEntry } from '@qwen-code/sdk/daemon';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { MAX_DETAIL_LENGTH } from './tool-call-content';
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

const { TurnCallsPanel, collectTurnCallRows } = await import(
  './TurnCallsPanel'
);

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

function shellResult(output = '', overrides: Record<string, unknown> = {}) {
  return {
    type: 'shell_result',
    version: 1,
    text: 'Legacy envelope',
    output,
    directory: '/workspace',
    exitCode: 0,
    signal: null,
    pid: 42,
    error: null,
    outcome: 'completed',
    notices: [],
    truncated: false,
    outputFiles: [],
    ...overrides,
  };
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

it('finds a turn whose blocks carry no promptId at all', () => {
  // Regression: the transcript stamps `promptId` on the user block but not on
  // foreground tool blocks, so selecting a turn's calls by `promptId` finds
  // nothing. The turn is selected by its leading user block instead.
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({ id: 'b1', toolCallId: 'c1', eventId: 2 }),
      toolBlock({ id: 'b2', toolCallId: 'c2', eventId: 3 }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.block.toolCallId)).toEqual(['c1', 'c2']);
});

it('keeps only the requested turn and stops at the next user block', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({ id: 'b1', toolCallId: 'c1', eventId: 2 }),
      userBlock('u2', 3),
      toolBlock({ id: 'b2', toolCallId: 'c2', eventId: 4 }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.block.toolCallId)).toEqual(['c1']);
});

it('returns nothing when the turn is not in the loaded blocks', () => {
  expect(collectTurnCallRows([userBlock('u2', 1)], 'u1')).toEqual([]);
});

it('keeps retained calls by prompt identity after their user anchor is trimmed', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  const retained = toolBlock({
    id: 'retained',
    toolCallId: 'retained',
    promptId: 'prompt-1',
    status: 'in_progress',
    rawInput: { description: 'Retained running call' },
  });
  transcript.blocks = [
    toolBlock({
      id: 'other',
      toolCallId: 'other',
      promptId: 'other-prompt',
      rawInput: { description: 'Other prompt call' },
    }),
    retained,
  ];
  loadCalls.mockResolvedValue([]);
  const selected = {
    turnId: 'evicted',
    recordId: 'record-1',
    promptId: 'prompt-1',
  };
  await act(async () => {
    render(<TurnCallsPanel {...selected} />);
  });
  expect(container?.textContent).toContain('Retained running call');
  expect(container?.textContent).not.toContain('Other prompt call');
  expect(loadCalls).not.toHaveBeenCalled();
  transcript.blocks = [
    retained,
    toolBlock({
      id: 'new',
      toolCallId: 'new',
      promptId: 'prompt-1',
      status: 'in_progress',
      rawInput: { description: 'New running call' },
    }),
  ];
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel {...selected} />
      </I18nProvider>,
    );
  });
  expect(container?.querySelectorAll('li')).toHaveLength(2);
  expect(container?.textContent).toContain('New running call');
  expect(loadCalls).not.toHaveBeenCalled();
  prompt.status = 'idle';
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel {...selected} />
      </I18nProvider>,
    );
  });
  expect(loadCalls).toHaveBeenCalledTimes(1);
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'record-1');
});

it('does not mistake a reused local user id for a trimmed durable selection', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    Object.assign(userBlock('user-1', 1), {
      promptId: 'new-prompt',
      sourceRecordIds: ['new-record'],
    }),
    toolBlock({
      id: 'new',
      toolCallId: 'new',
      promptId: 'new-prompt',
      status: 'in_progress',
      rawInput: { description: 'Unrelated running call' },
    }),
  ];
  loadCalls.mockResolvedValue([]);
  await act(async () => {
    render(
      <TurnCallsPanel
        turnId="user-1"
        recordId="old-record"
        promptId="old-prompt"
      />,
    );
  });
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'old-record');
  expect(container?.textContent).not.toContain('Unrelated running call');
});

it('skips a background task call that lands inside the turn span', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({
        id: 'b1',
        toolCallId: 'bg',
        eventId: 2,
        backgroundTurn: { turnId: 'task' },
      }),
      toolBlock({ id: 'b2', toolCallId: 'c1', eventId: 3 }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.block.toolCallId)).toEqual(['c1']);
});

it('nests a call under the parent that made it', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({ id: 'b1', toolCallId: 'parent', eventId: 2 }),
      toolBlock({
        id: 'b2',
        toolCallId: 'child',
        eventId: 3,
        parentToolCallId: 'parent',
      }),
      toolBlock({
        id: 'b3',
        toolCallId: 'grandchild',
        eventId: 4,
        parentToolCallId: 'child',
      }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.depth)).toEqual([0, 1, 2]);
});

it.each(['background_notification', 'mid_turn_message_injected'])(
  'does not split a turn at injected user messages: %s',
  (source) => {
    const rows = collectTurnCallRows(
      [
        userBlock('u1', 1),
        toolBlock({ id: 'a', toolCallId: 'a' }),
        {
          id: 'injected',
          kind: 'user',
          text: 'more instructions',
          clientReceivedAt: 0,
          createdAt: 0,
          updatedAt: 0,
          meta: { source },
        },
        toolBlock({ id: 'b', toolCallId: 'b' }),
        userBlock('u2', 3),
        toolBlock({ id: 'c', toolCallId: 'c' }),
      ],
      'u1',
    );
    expect(rows.map((row) => row.block.toolCallId)).toEqual(['a', 'b']);
  },
);

it('starts a separate turn for each visible cron prompt and ignores empty cron chunks', () => {
  const blocks = [
    userBlock('user', 1),
    toolBlock({ id: 'manual-call', toolCallId: 'manual-call' }),
    Object.assign(userBlock('cron-1', 2), {
      text: 'First scheduled prompt',
      meta: { source: 'cron' },
    }),
    toolBlock({ id: 'cron-call-1', toolCallId: 'cron-call-1' }),
    Object.assign(userBlock('empty-cron', 3), {
      text: '',
      meta: { source: 'cron' },
    }),
    toolBlock({ id: 'cron-call-2', toolCallId: 'cron-call-2' }),
    Object.assign(userBlock('cron-2', 4), {
      text: 'Second scheduled prompt',
      meta: { source: 'cron' },
    }),
    toolBlock({ id: 'cron-call-3', toolCallId: 'cron-call-3' }),
  ];
  expect(
    collectTurnCallRows(blocks, 'user').map((row) => row.block.toolCallId),
  ).toEqual(['manual-call']);
  expect(
    collectTurnCallRows(blocks, 'cron-1').map((row) => row.block.toolCallId),
  ).toEqual(['cron-call-1', 'cron-call-2']);
  expect(
    collectTurnCallRows(blocks, 'cron-2').map((row) => row.block.toolCallId),
  ).toEqual(['cron-call-3']);
});

it('keeps invocation order when a parent receives a later completion event', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({ id: 'parent', toolCallId: 'parent', eventId: 9 }),
      toolBlock({
        id: 'child',
        toolCallId: 'child',
        parentToolCallId: 'parent',
        eventId: 3,
      }),
      toolBlock({ id: 'next', toolCallId: 'next', eventId: 4 }),
    ],
    'u1',
  );
  expect(rows.map(({ block, depth }) => [block.toolCallId, depth])).toEqual([
    ['parent', 0],
    ['child', 1],
    ['next', 0],
  ]);
});

it('treats a call whose parent is outside the turn as top level', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({
        id: 'b1',
        toolCallId: 'c1',
        eventId: 2,
        parentToolCallId: 'not-in-this-turn',
      }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.depth)).toEqual([0]);
});

it('shows the call object with the tool name as secondary, and expands details', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      eventId: 2,
      toolName: 'read_file',
      title: '',
      status: 'failed',
      rawInput: { file_path: 'src/orders.ts' },
      rawOutput: 'ENOENT: no such file',
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  const header = view.querySelector('li > button');
  expect(view.textContent).toContain('src/orders.ts');
  expect(header?.textContent).toContain('ReadFile');
  const toolIcon = header?.querySelector('svg[class*="chatSummaryToolIcon"]');
  expect(toolIcon?.parentElement?.nextElementSibling?.textContent).toBe(
    'ReadFile',
  );

  expect(view.textContent).not.toContain('ENOENT');
  act(() => {
    header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(view.textContent).toContain('ENOENT');
});

it('shows short and completed durations without inventing historical timing', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    ...[1350, 2000, 6000].map((updatedAt, index) =>
      toolBlock({ id: `b${index}`, toolCallId: `c${index}`, updatedAt }),
    ),
    toolBlock({
      id: 'history',
      toolCallId: 'history',
      clientReceivedAt: 0,
      createdAt: 0,
      updatedAt: 0,
    }),
    toolBlock({ id: 'pending', toolCallId: 'pending', status: 'pending' }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  const rows = view.querySelectorAll('li');
  expect(
    rows[0]?.querySelector('[aria-label="Elapsed: 350ms"]'),
  ).not.toBeNull();
  expect(rows[1]?.querySelector('[aria-label="Elapsed: 1s"]')).not.toBeNull();
  expect(rows[2]?.querySelector('[aria-label="Elapsed: 5s"]')).not.toBeNull();
  expect(rows[3]?.querySelector('[aria-label="Elapsed: —"]')).not.toBeNull();
  expect(rows[4]?.querySelector('[aria-label^="Elapsed:"]')).toBeNull();
});

it.each([
  ['completed', false, true],
  ['completed', true, false],
  ['completed', false, false],
  ['in_progress', true, true],
])(
  'keeps elapsed without a tooltip unless both recorded times are complete (%s, start=%s, duration=%s)',
  (status, hasStart, hasDuration) => {
    vi.useFakeTimers();
    const start = new Date(2026, 8, 21, 10, 30, 0).getTime();
    vi.setSystemTime(start + 2000);
    transcript.blocks = [
      userBlock('u1', 1),
      toolBlock({
        id: 'b1',
        toolCallId: 'c1',
        status,
        startedAt: hasStart ? start : undefined,
        durationMs: hasDuration ? 2000 : undefined,
        clientReceivedAt: start,
        updatedAt: start + 2000,
        rawInput: { description: 'Tool details' },
      }),
    ];
    const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
    const elapsed = view.querySelector('[aria-label^="耗时："]')!;
    expect(elapsed).not.toBeNull();
    expect(elapsed.hasAttribute('data-slot')).toBe(false);
    act(() => {
      elapsed.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(
      view.querySelector('li > button')?.hasAttribute('aria-description'),
    ).toBe(false);
  },
);

it.each([
  [4000, '10:30:04.000'],
  [255, '10:30:00.255'],
])(
  'uses recorded start plus measured duration for a %dms call, not replay receipt time',
  async (durationMs, end) => {
    vi.useFakeTimers();
    const startedAt = new Date(2026, 8, 21, 10, 30, 0).getTime();
    const receivedAt = new Date(2026, 8, 21, 16, 30, 10).getTime();
    vi.setSystemTime(receivedAt);
    connection.sessionId = 'session';
    transcript.blocks = [
      Object.assign(userBlock('u1', 1), { sourceRecordIds: ['record-1'] }),
      toolBlock({
        id: 'live',
        toolCallId: 'call',
        clientReceivedAt: receivedAt,
        updatedAt: receivedAt,
      }),
    ];
    client.getSessionTurnIndexPage.mockResolvedValue({ snapshot: 'snapshot' });
    loadCalls.mockResolvedValue([
      {
        depth: 0,
        block: toolBlock({
          id: 'saved',
          toolCallId: 'call',
          clientReceivedAt: 0,
          updatedAt: 0,
          rawOutput: 'Result',
        }),
        timing: { startedAt, durationMs },
        toolStatus: 'success',
      },
    ]);
    await act(async () => {
      render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
    });
    act(() => {
      container
        ?.querySelector('[aria-label^="耗时："]')
        ?.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      `开始时间：10:30:00.000结束时间：${end}`,
    );
  },
);

it('updates running time and stops when the call completes', () => {
  vi.useFakeTimers();
  vi.setSystemTime(3000);
  const running = toolBlock({
    id: 'b1',
    toolCallId: 'c1',
    status: 'in_progress',
  });
  transcript.blocks = [userBlock('u1', 1), running];
  const view = render(<TurnCallsPanel turnId="u1" />);
  expect(view.querySelector('[aria-label="Elapsed: 2s"]')).not.toBeNull();
  expect(view.querySelector('.animate-spin')).not.toBeNull();
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(view.querySelector('[aria-label="Elapsed: 4s"]')).not.toBeNull();
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({ id: 'b1', toolCallId: 'c1', updatedAt: 5000 }),
  ];
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="u1" />
      </I18nProvider>,
    );
  });
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(view.querySelector('[aria-label="Elapsed: 4s"]')).not.toBeNull();
  expect(view.textContent).not.toContain('Running');
  expect(view.querySelector('.animate-spin')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])(
  'shows approved invocation details while running with preparation=%s',
  (preparing) => {
    connection.sessionId = 'session';
    prompt.status = 'streaming';
    const rawInput = {
      command: 'printf approved',
      description: 'Inspect approved command',
    };
    const toolCall = {
      toolCallId: 'approved-call',
      status: 'pending',
      rawInput,
      _meta: { toolName: 'run_shell_command' },
    };
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'user.text.delta', text: 'Run command', promptId: 'p1' },
      ...(preparing
        ? normalizeDaemonEvent({
            v: 1,
            type: 'session_update',
            data: {
              ...toolCall,
              sessionUpdate: 'tool_call',
              rawInput: {},
            },
          })
        : []),
      ...normalizeDaemonEvent({
        v: 1,
        type: 'permission_request',
        data: { requestId: 'permission-1', toolCall, options: [] },
      }),
      ...normalizeDaemonEvent({
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'permission-1',
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        },
      }),
      ...normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          ...toolCall,
          sessionUpdate: 'tool_call_update',
          status: 'in_progress',
          _meta: { toolName: 'run_shell_command', startedAt: Date.now() },
        },
      }),
    ]);
    transcript.blocks = [...state.blocks];
    const view = render(<TurnCallsPanel turnId={state.blocks[0]!.id} />);
    expect(view.querySelectorAll('li')).toHaveLength(1);
    expect(view.textContent).toContain(rawInput.description);
    expect(view.textContent).toContain('Running');
    act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
    expect(view.querySelector('pre')?.textContent).toBe(rawInput.command);
    expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  },
);

it('localizes names and prioritizes invocation descriptions over commands and titles', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'shell',
      toolCallId: 'shell',
      toolName: 'run_shell_command',
      title: 'Shell: npm run format',
      rawInput: {
        command: 'npm run format',
        description: 'Format the updated design docs',
      },
      rawOutput: 'formatted',
    }),
    toolBlock({
      id: 'read',
      toolCallId: 'read',
      toolName: 'read_file',
      title: 'ReadFile: src/orders.ts',
      rawInput: { file_path: 'src/orders.ts', description: '检查订单逻辑' },
    }),
    toolBlock({
      id: 'fallback',
      toolCallId: 'fallback',
      toolName: 'read_file',
      rawInput: { file_path: 'src/fallback.ts', description: '   ' },
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  const buttons = view.querySelectorAll<HTMLButtonElement>('li > button');
  const rows = view.querySelectorAll('li');
  expect(rows[0]?.textContent).toContain('运行命令');
  expect(rows[0]?.textContent).toContain('Format the updated design docs');
  expect(rows[0]?.textContent).not.toContain('npm run format');
  expect(rows[1]?.textContent).toContain('读取文件');
  expect(rows[1]?.textContent).toContain('检查订单逻辑');
  expect(rows[1]?.textContent).not.toContain('src/orders.ts');
  expect(rows[2]?.textContent).toContain('src/fallback.ts');
  expect(view.textContent).not.toMatch(/run_shell_command|read_file|ReadFile/);
  act(() => {
    buttons[0]?.click();
  });
  expect(view.textContent).toContain('参数');
  expect(view.textContent).toContain('npm run format');
  expect(view.textContent).toContain('formatted');
});

it('filters by localized tool names and groups MCP calls under one option', async () => {
  transcript.blocks = [
    userBlock('u1', 1),
    ...[
      'read_file',
      'read_file',
      'run_shell_command',
      'mcp__docs__lookup',
      'mcp__yuque__whoami',
    ].map((toolName, index) =>
      toolBlock({
        id: `tool-${index}`,
        toolCallId: `call-${index}`,
        toolName,
        rawOutput: 'done',
      }),
    ),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  const trigger = view.querySelector<HTMLButtonElement>(
    '[role="combobox"][aria-label="按工具类型筛选"]',
  )!;
  expect(trigger.dataset.slot).toBe('select-trigger');
  expect(trigger.classList.contains('ms-auto')).toBe(true);
  expect(trigger.textContent).toBe('全部工具');
  expect(view.querySelectorAll('li')).toHaveLength(5);

  async function select(label: string) {
    await act(async () => trigger.click());
    const options = [
      ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ];
    expect(options.map((option) => option.textContent)).toEqual([
      '全部工具',
      '读取文件',
      '运行命令',
      'MCP',
    ]);
    const option = options.find((item) => item.textContent === label)!;
    await act(async () => option.click());
  }

  await select('读取文件');
  expect(view.querySelectorAll('li')).toHaveLength(2);
  expect(
    [...view.querySelectorAll('li')].every((row) =>
      row.textContent?.includes('读取文件'),
    ),
  ).toBe(true);
  await select('MCP');
  expect(view.querySelectorAll('li')).toHaveLength(2);
  expect(view.querySelectorAll('li [data-slot="badge"]')).toHaveLength(2);
  await select('全部工具');
  expect(view.querySelectorAll('li')).toHaveLength(5);
});

it('renders JSON arguments and results as Markdown code and keeps plain output unchanged', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'json',
      toolCallId: 'json',
      toolName: 'mcp__docs__lookup',
      rawInput: { query: 'orders' },
      rawOutput: '{"ok":true,"items":[1,2]}',
    }),
    toolBlock({
      id: 'plain',
      toolCallId: 'plain',
      toolName: 'run_shell_command',
      rawInput: { command: 'echo hello' },
      rawOutput: shellResult('hello {invalid JSON}'),
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  const rows = view.querySelectorAll('li');
  expect(
    view.querySelector('[role="combobox"][aria-label="Filter by tool type"]')
      ?.textContent,
  ).toBe('All tools');
  const jsonBlocks = rows[0]!.querySelectorAll('pre code');
  expect(
    [...rows[0]!.querySelectorAll('[class*="codeBlockLang"]')].map(
      (label) => label.textContent,
    ),
  ).toEqual(['json', 'json']);
  expect(jsonBlocks).toHaveLength(2);
  expect(JSON.parse(jsonBlocks[0]!.textContent!)).toEqual({ query: 'orders' });
  expect(JSON.parse(jsonBlocks[1]!.textContent!)).toEqual({
    ok: true,
    items: [1, 2],
  });
  expect(rows[1]!.querySelector('[class*="codeBlockLang"]')).toBeNull();
  expect(
    [...rows[1]!.querySelectorAll('pre')]
      .filter((pre) => !pre.closest('details'))
      .map((pre) => pre.textContent),
  ).toEqual(['echo hello', 'hello {invalid JSON}']);
});

it('renders exec source as JavaScript code instead of JSON arguments', () => {
  const source = 'const x = 1;\ntext(x);';
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'exec',
      toolCallId: 'exec',
      toolName: 'exec',
      rawInput: { source },
      rawOutput: 'done',
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  const row = view.querySelector('li')!;
  expect(
    [...row.querySelectorAll('[class*="codeBlockLang"]')].map(
      (label) => label.textContent,
    ),
  ).toEqual(['javascript']);
  expect(row.querySelector('pre code')?.textContent).toBe(source);
  expect(row.textContent).not.toContain('"source"');
  expect(row.textContent).toContain('done');
});

it('escapes control characters in exec source', () => {
  const source =
    'const esc = "\x1b[31m";\nconst bel = "\x07";\nconst rlo = "\u202e";';
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'exec',
      toolCallId: 'exec',
      toolName: 'exec',
      rawInput: { source },
      rawOutput: 'done',
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  const text = view.querySelector('li pre code')?.textContent ?? '';
  expect(text).toContain('\\u001b[31m');
  expect(text).toContain('\\u0007');
  expect(text).toContain('\\u202e');
  expect(text).not.toContain('\x1b');
  expect(text).not.toContain('\x07');
  expect(text).not.toContain('\u202e');
});

it('caps an escape-dense exec source without cutting an escape in half', () => {
  // Each U+0001 expands to six characters, so 1000 of them outgrow the cap.
  const source = '\x01'.repeat(1000);
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'exec',
      toolCallId: 'exec',
      toolName: 'exec',
      rawInput: { source },
      rawOutput: 'done',
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  const text = view.querySelector('li pre code')?.textContent ?? '';
  expect(text.length).toBeLessThanOrEqual(MAX_DETAIL_LENGTH + 3);
  expect(text.slice(-9)).toBe('\\u0001...');
});

it('renders an empty state when the turn has no calls', () => {
  transcript.blocks = [userBlock('u1', 1)];
  const view = render(<TurnCallsPanel turnId="u1" />);
  expect(view.textContent).toContain('No tool call records for this turn');
});

it('keeps long JSON arguments and results in bounded Markdown code blocks', () => {
  const payload = { value: 'x'.repeat(5000) };
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'json',
      toolCallId: 'json',
      toolName: 'mcp__docs__lookup',
      rawInput: payload,
      rawOutput: JSON.stringify(payload),
    }),
    toolBlock({
      id: 'shell',
      toolCallId: 'shell',
      toolName: 'run_shell_command',
      rawInput: { command: 'echo result' },
      rawOutput: shellResult(JSON.stringify(payload)),
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  const code = [...view.querySelectorAll('pre code')];
  expect(code).toHaveLength(3);
  for (const block of code) {
    expect(block.textContent).toContain('"value":');
    expect(block.textContent?.length).toBeLessThan(4100);
    expect(block.textContent).toContain('...');
  }
});

function mockLongPromptIndex(count = 300) {
  const turns = Array.from({ length: count }, (_, index) => ({
    ordinal: index,
    turnId: `record-${index + 1}`,
    promptId: `prompt-${index + 1}`,
    kind: 'prompt' as const,
    label: `Prompt ${index + 1}`,
  }));
  client.getSessionTurnIndexPage.mockImplementation(
    async (_sessionId: string, options: { start?: number; limit: number }) => {
      const start = options.start ?? Math.max(0, turns.length - options.limit);
      return {
        snapshot: 'frozen-index',
        start,
        totalTurns: turns.length,
        turns: turns.slice(start, start + options.limit),
      };
    },
  );
}

it('loads only the visible prompt page and supports keyboard navigation to early prompts', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  mockLongPromptIndex(5000);
  await navigationStore.refreshHead();
  loadCalls.mockResolvedValue([]);
  await act(async () => {
    render(<TurnCallsPanel turnId="record-5000" recordId="record-5000" />);
  });
  await act(async () => {
    container!
      .querySelector<HTMLButtonElement>('[aria-label="Prompt"]')!
      .click();
  });
  expect(document.querySelectorAll('[role="option"]').length).toBeLessThan(20);
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(1);
  await act(async () =>
    document
      .querySelector('[role="listbox"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      ),
  );
  expect(document.querySelector('[role="option"]')?.textContent).toBe(
    'Prompt 1',
  );
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(2);
  expect(navigationStore.loadOrdinal).toHaveBeenCalledWith(0);
});

it('restores an early prompt identity beyond the initial tail index page', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  mockLongPromptIndex();
  loadCalls.mockResolvedValue([]);
  await act(async () => {
    render(<TurnCallsPanel turnId="old-projection" promptId="prompt-1" />);
  });
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'record-1');
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledWith('session', {
    snapshot: 'frozen-index',
    start: 0,
    limit: 300 - WEB_SHELL_TURN_INDEX_PAGE_SIZE,
  });
});

it.each([
  [
    'lookup',
    { kind: 'mcp_invocation', serverId: 'docs', toolName: 'lookup' },
    true,
  ],
  ['mcp__docs__lookup', { kind: 'generic' }, true],
  ['read_file', { kind: 'generic' }, false],
])(
  'labels MCP calls before the status even when collapsed: %s',
  (toolName, preview, expected) => {
    transcript.blocks = [
      userBlock('u1', 1),
      toolBlock({
        id: 'tool',
        toolCallId: 'call',
        toolName,
        preview,
        rawOutput: 'result text',
      }),
    ];
    const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
    const badge = view.querySelector('[data-slot="badge"]');
    expect(Boolean(badge)).toBe(expected);
    if (expected) {
      expect(badge?.textContent).toBe('MCP');
      expect(badge?.classList.contains('font-normal')).toBe(true);
      expect(badge?.classList.contains('text-[11px]')).toBe(true);
      expect(badge?.parentElement?.textContent).toBe('MCP已完成');
    }
    act(() => view.querySelector('li > button')?.click());
    expect(view.querySelector('pre')?.textContent).toBe('result text');
  },
);

it('recognizes an MCP invocation inside tool_call', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      toolName: 'tool_call',
      rawInput: { name: 'mcp__yuque__yuque_whoami', arguments: {} },
      rawOutput: 'result',
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  expect(view.querySelector('[data-slot="badge"]')?.textContent).toBe('MCP');
  expect(view.querySelector('li > button')?.textContent).not.toContain(
    '工具调用',
  );
});

it('uses the browser clock after reconnect and server timing on completion', async () => {
  vi.useFakeTimers();
  const start = new Date(2026, 8, 21, 10, 30, 0).getTime();
  vi.setSystemTime(start + 4000);
  const user = Object.assign(userBlock('reloaded-user', 1), {
    promptId: 'prompt-1',
  });
  transcript.blocks = [
    user,
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      status: 'in_progress',
      startedAt: start,
      clientReceivedAt: start + 4000,
      updatedAt: start + 4000,
    }),
  ];
  const view = render(
    <TurnCallsPanel turnId="old-user-id" promptId="prompt-1" />,
    'zh-CN',
  );
  expect(view.querySelector('[aria-label="耗时：0ms"]')).not.toBeNull();
  act(() => {
    view
      .querySelector('[aria-label="耗时：0ms"]')
      ?.dispatchEvent(new Event('pointermove', { bubbles: true }));
    vi.advanceTimersByTime(300);
  });
  expect(
    view.querySelector('[aria-label="耗时：0ms"]')?.getAttribute('data-slot'),
  ).toBeNull();
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1700);
  });
  expect(view.querySelector('[aria-label="耗时：2s"]')).not.toBeNull();
  transcript.blocks = [
    user,
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      startedAt: start,
      durationMs: 4500,
      clientReceivedAt: start + 4000,
      updatedAt: start + 6000,
    }),
  ];
  await act(async () => {
    root?.render(
      <I18nProvider language="zh-CN">
        <TurnCallsPanel turnId="old-user-id" promptId="prompt-1" />
      </I18nProvider>,
    );
  });
  act(() => {
    view
      .querySelector('[aria-label^="耗时："]')
      ?.dispatchEvent(new Event('pointermove', { bubbles: true }));
    vi.advanceTimersByTime(300);
  });
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
    '开始时间：10:30:00.000结束时间：10:30:04.500',
  );
});

it('separates shell command, structured output and collapsed metadata', () => {
  const command = 'printf "hello\\n"\npwd';
  const output = '  hello\n/workspace\n';
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'shell',
      toolCallId: 'shell',
      toolName: 'run_shell_command',
      rawInput: { command, description: 'Check workspace', timeout: 5000 },
      rawOutput: shellResult(output, {
        notices: ['cleanup notice'],
        outputFiles: ['output.log'],
      }),
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  act(() => view.querySelector('li > button')?.click());
  const fields = view.querySelectorAll('pre');
  expect(fields[0]?.textContent).toBe(command);
  expect(fields[1]?.textContent).toBe(output);
  expect(view.textContent).not.toContain('Legacy envelope');
  const other = view.querySelector('details');
  expect(other?.open).toBe(false);
  expect(other?.querySelector('summary')?.textContent).toBe('其他');
  expect(other?.textContent).toContain('5000');
  expect(other?.textContent).toContain('cleanup notice');
  expect(other?.textContent).toContain('output.log');
  expect(other?.textContent).toContain('exitCode');
  expect(other?.textContent).not.toContain('printf');
});

it.each([
  [shellResult(''), 'No output'],
  [shellResult('', { error: 'spawn failed', outcome: 'failed' }), 'No output'],
  [
    shellResult('not a known output', { version: 2, text: 'Future fallback' }),
    'Future fallback',
  ],
  [
    'Command: echo old\nOutput: old\nExit Code: 0',
    'Command: echo old\nOutput: old\nExit Code: 0',
  ],
  ['', 'No output'],
])(
  'keeps empty and legacy shell outputs authoritative: %j',
  (rawOutput, expected) => {
    transcript.blocks = [
      userBlock('u1', 1),
      toolBlock({
        id: 'shell',
        toolCallId: 'shell',
        toolName: 'bash',
        rawInput: { command: 'echo old' },
        rawOutput,
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Do not show this stale content' },
          },
        ],
      }),
    ];
    const view = render(<TurnCallsPanel turnId="u1" />);
    act(() => view.querySelector('li > button')?.click());
    expect(view.querySelectorAll('pre')[1]?.textContent).toBe(expected);
  },
);

it('keeps live shell output separate from progress metadata', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'shell',
      toolCallId: 'shell',
      toolName: 'shell',
      status: 'in_progress',
      rawInput: { command: 'watch-task' },
      rawOutput: {
        ansiOutput: [[{ text: 'working', fg: '#00ff00' }]],
        totalLines: 1,
        totalBytes: 7,
        timeoutMs: 5000,
      },
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  act(() => view.querySelector('li > button')?.click());
  expect(view.querySelectorAll('pre')[1]?.textContent).toBe('working');
  expect(view.querySelector('details')?.textContent).toContain('totalLines');
  expect(view.querySelector('details')?.textContent).not.toContain(
    'ansiOutput',
  );
});

it('opens read and write files independently of row expansion', async () => {
  const onOpenFile = vi.fn();
  fileActions.stat.mockResolvedValue({ type: 'file' });
  const filePath = `src/${'long-directory/'.repeat(20)}file.ts`;
  transcript.blocks = [
    userBlock('u1', 1),
    ...['read_file', 'write_file'].map((toolName) =>
      toolBlock({
        id: toolName,
        toolCallId: toolName,
        toolName,
        rawInput: { file_path: filePath },
      }),
    ),
  ];
  await act(async () => {
    render(
      <TurnCallsPanel
        turnId="u1"
        workspaceCwd="/workspace"
        onOpenFile={onOpenFile}
      />,
      'zh-CN',
    );
  });
  const buttons = [...(container?.querySelectorAll('button') ?? [])].filter(
    (button) => button.getAttribute('aria-label') === '查看文件',
  );
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    expect(button.textContent).toBe('');
    expect(button.querySelector('svg')).not.toBeNull();
    expect(button.parentElement?.closest('button')).toBeNull();
    await act(async () => button.click());
  }
  expect(onOpenFile).toHaveBeenCalledTimes(2);
  expect(onOpenFile).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: 'attachment',
      workspaceCwd: '/workspace',
      workspacePath: filePath,
    }),
  );
  expect(container?.querySelector('[aria-expanded="true"]')).toBeNull();
});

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

it('opens agent details with the owning session and full tool result', () => {
  connection.sessionId = 'owner-session';
  const onOpenAgent = vi.fn();
  const rawOutput = { type: 'task_execution', executionId: 'agent-execution' };
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'agent',
      toolCallId: 'agent-call',
      toolName: 'agent',
      subagentSessionReady: true,
      rawInput: { subagent_type: 'test-engineer', description: 'Verify UI' },
      rawOutput,
    }),
  ];
  const view = render(
    <TurnCallsPanel
      turnId="u1"
      workspaceCwd="/workspace"
      onOpenAgent={onOpenAgent}
    />,
  );
  act(() => view.querySelector('li > button')?.click());
  expect(onOpenAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      callId: 'agent-call',
      rawOutput,
      subagentSessionReady: true,
    }),
    'owner-session',
    '/workspace',
  );
  expect(view.querySelector('li [aria-expanded]')).toBeNull();
});

it('renders edit and newly created file results with the message diff view', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'edit',
      toolCallId: 'edit',
      toolName: 'edit',
      rawInput: { file_path: 'edited.ts' },
      rawOutput: { fileDiff: '@@ -1 +1 @@\n-old value\n+updated value' },
    }),
    toolBlock({
      id: 'write',
      toolCallId: 'write',
      toolName: 'write_file',
      rawInput: { file_path: 'new.ts' },
      content: [{ type: 'diff', path: 'new.ts', newText: 'new file content' }],
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  expect(view.textContent).toContain('编辑文件');
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  expect(view.textContent).toContain('old value');
  expect(view.textContent).toContain('updated value');
  expect(view.textContent).toContain('new file content');
  expect(view.textContent).not.toContain('fileDiff');
  expect(view.querySelectorAll('[class*="codeBlockLang"]')).toHaveLength(2);
  expect(view.querySelectorAll('[class*="lineAdd"]')).toHaveLength(2);
  expect(
    view.querySelector('li')?.querySelectorAll('[class*="lineDel"]'),
  ).toHaveLength(1);
});

it('loads historical calls by record identity with recorded timing and cancellation', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [userBlock('unrelated-live-user', 1)];
  client.getSessionTurnIndexPage.mockResolvedValue({ snapshot: 'snapshot' });
  loadCalls.mockResolvedValue([
    {
      kind: 'tool',
      key: 'tool:old',
      turnIndex: 1,
      depth: 0,
      block: toolBlock({
        id: 'old',
        toolCallId: 'old',
        toolName: 'run_shell_command',
        status: 'failed',
        clientReceivedAt: 0,
        updatedAt: 0,
        rawInput: { description: 'Historical call' },
        rawOutput: 'stopped',
      }),
      timing: { durationMs: 219 },
      toolStatus: 'cancelled',
    },
  ]);
  await act(async () => {
    render(
      <TurnCallsPanel turnId="history-page-1:user-1" recordId="durable-user" />,
    );
  });
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'durable-user');
  expect(container?.textContent).toContain('Historical call');
  expect(container?.textContent).toContain('219ms');
  expect(container?.textContent).toContain('Cancelled');
  const cancelled = container?.querySelector(
    '.lucide-circle-slash',
  )?.parentElement;
  expect(cancelled?.textContent).toBe('Cancelled');
  expect(cancelled?.classList.contains('text-[var(--warning-color)]')).toBe(
    true,
  );
  expect(container?.querySelector('[aria-label="Failed"]')).toBeNull();
});

it('resolves a restored prompt identity through the turn index when its live block is absent', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [userBlock('unrelated', 1)];
  client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 1,
    turns: [{ promptId: 'prompt-1', turnId: 'record-1' }],
  });
  loadCalls.mockResolvedValue([
    {
      depth: 0,
      block: toolBlock({
        id: 'old-tool',
        toolCallId: 'old-tool',
        rawInput: { description: 'Restored selected prompt' },
      }),
      timing: { durationMs: 515 },
    },
  ]);
  await act(async () => {
    render(<TurnCallsPanel turnId="old-projection" promptId="prompt-1" />);
  });
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'record-1');
  expect(container?.textContent).toContain('Restored selected prompt');
});

it('discards a historical load after switching to another turn', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  client.getSessionTurnIndexPage.mockResolvedValue({ snapshot: 'snapshot' });
  let finishOld: (rows: unknown[]) => void = () => {};
  loadCalls
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    )
    .mockResolvedValueOnce([]);
  await act(async () => {
    render(<TurnCallsPanel turnId="old" recordId="old-record" />);
  });
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="new" recordId="new-record" />
      </I18nProvider>,
    );
  });
  await act(async () => {
    finishOld([
      {
        kind: 'tool',
        key: 'old-call',
        depth: 0,
        turnIndex: 1,
        block: toolBlock({
          id: 'old-call',
          toolCallId: 'old-call',
          rawInput: { description: 'Wrong turn' },
        }),
      },
    ]);
  });
  expect(container?.textContent).not.toContain('Wrong turn');
  expect(container?.textContent).toContain('No tool call records');
});

it('preserves full recorded results and the selected turn after live history is trimmed', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [
    Object.assign(userBlock('u1', 1), { sourceRecordIds: ['record-1'] }),
    toolBlock({
      id: 'live',
      toolCallId: 'call',
      updatedAt: 1250,
      rawOutput: 'Compact preview',
    }),
  ];
  client.getSessionTurnIndexPage.mockResolvedValue({ snapshot: 'snapshot' });
  loadCalls.mockResolvedValue([
    {
      depth: 0,
      block: toolBlock({
        id: 'saved',
        toolCallId: 'call',
        rawOutput: 'Full recorded output',
      }),
      timing: { durationMs: 250 },
      toolStatus: 'success',
    },
  ]);
  await act(async () => {
    render(<TurnCallsPanel turnId="u1" />);
  });
  act(() => container?.querySelector('li > button')?.click());
  expect(container?.textContent).toContain('Full recorded output');
  expect(container?.textContent).not.toContain('Compact preview');
  expect(
    container?.querySelector('li > button')?.getAttribute('aria-description'),
  ).toBeNull();
  transcript.blocks = [userBlock('later-turn', 10)];
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="u1" />
      </I18nProvider>,
    );
  });
  expect(container?.textContent).toContain('Full recorded output');
  expect(container?.textContent).toContain('250ms');
  expect(loadCalls).toHaveBeenCalledTimes(1);
});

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

it('uses live blocks without history requests and reads once on settlement without flashing empty', async () => {
  connection.sessionId = 'session';
  prompt.status = 'waiting';
  const user = Object.assign(userBlock('live', 1), {
    sourceRecordIds: ['record-live'],
    promptId: 'prompt-live',
  });
  transcript.blocks = [
    user,
    toolBlock({
      id: 'live-call',
      toolCallId: 'record-live-call',
      rawInput: { description: 'Live description' },
      status: 'in_progress',
    }),
  ];
  const panel = () => (
    <TurnCallsPanel
      turnId="live"
      recordId="record-live"
      promptId="prompt-live"
    />
  );
  const view = render(panel());
  expect(view.textContent).toContain('Live description');
  for (const status of ['streaming', 'waiting', 'streaming']) {
    prompt.status = status;
    transcript.blocks = [...transcript.blocks];
    await act(async () =>
      root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
    );
  }
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
  const refresh = [...view.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(1);
  expect(view.textContent).toContain('Live description');

  let finish!: (result: ReturnType<typeof recordedCalls>) => void;
  client.getSessionToolCalls.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  prompt.status = 'idle';
  await act(async () =>
    root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
  );
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'record-live'],
  ]);
  expect(view.textContent).toContain('Live description');
  expect(view.querySelector('[data-web-shell-turn-calls-empty]')).toBeNull();
  await act(async () =>
    finish(recordedCalls('record-live', 'Recorded full description')),
  );
  expect(view.textContent).toContain('Recorded full description');
  expect(view.textContent).not.toContain('Live description');
  transcript.blocks = [...transcript.blocks];
  await act(async () =>
    root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
  );
  expect(client.getSessionToolCalls).toHaveBeenCalledTimes(1);
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
});

it('puts prompt selection before the count without All and loads only the selected historical turn', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    Object.assign(userBlock('live', 1), { promptId: 'prompt-live' }),
  ];
  const turns: DaemonSessionTurnIndexEntry[] = [
    {
      turnId: 'record-2',
      promptId: 'prompt-2',
      ordinal: 1,
      kind: 'prompt',
      label: 'Second prompt',
    },
    {
      turnId: 'record-1',
      promptId: 'prompt-1',
      ordinal: 0,
      kind: 'prompt',
      label: 'First prompt',
    },
  ];
  navigation.indexPages.set(0, { turns });
  navigation.provisionalTurns = [
    {
      promptId: 'prompt-live',
      provisionalId: 'pending',
      blockId: 'live',
      label: 'Running prompt',
    },
  ];
  client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 2,
    turns,
  });
  client.getSessionToolCalls.mockImplementation(
    (_sessionId: string, turnId: string) =>
      Promise.resolve(recordedCalls(turnId, `Calls for ${turnId}`)),
  );
  const onSelect = vi.fn(
    (
      turnId: string,
      recordId?: string,
      promptId?: string,
      promptLabel?: string,
    ) => {
      root?.render(
        <I18nProvider language="en">
          <TurnCallsPanel
            turnId={turnId}
            recordId={recordId}
            promptId={promptId}
            promptLabel={promptLabel}
            onSelectPrompt={onSelect}
          />
        </I18nProvider>,
      );
    },
  );
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="record-1"
        recordId="record-1"
        promptId="prompt-1"
        onSelectPrompt={onSelect}
      />,
    ),
  );
  const trigger = container!.querySelector<HTMLButtonElement>(
    '[aria-label="Prompt"]',
  )!;
  expect(trigger.textContent).toBe('First prompt');
  expect(container!.querySelectorAll('[role="combobox"]')[0]).toBe(trigger);
  expect(trigger.classList.contains('flex-1')).toBe(false);
  expect(trigger.classList.contains('max-w-64')).toBe(true);
  const promptRow = trigger.parentElement!;
  expect(promptRow.textContent).toBe('First promptRefresh');
  expect(promptRow.nextElementSibling?.textContent).toBe(
    '1 tool callsAll tools',
  );
  expect(
    promptRow
      .querySelector('.lucide-refresh-cw')
      ?.closest('button')
      ?.classList.contains('ms-auto'),
  ).toBe(true);
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'record-1'],
  ]);
  await act(async () => trigger.click());
  const options = [
    ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ];
  expect(options.map((option) => option.textContent)).toEqual([
    'First prompt',
    'Second prompt',
    'Running prompt',
  ]);
  await act(async () => options[1]!.click());
  expect(onSelect).toHaveBeenCalledWith(
    'record-2',
    'record-2',
    'prompt-2',
    'Second prompt',
    { sessionId: 'session', workspaceCwd: '/workspace' },
  );
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'record-1'],
    ['session', 'record-2'],
  ]);
  expect(container!.textContent).toContain('Calls for record-2');
  expect(container!.textContent).not.toContain('Calls for record-1');
  await act(async () => trigger.click());
  const runningOption = [
    ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((option) => option.textContent === 'Running prompt')!;
  await act(async () => runningOption.click());
  expect(onSelect).toHaveBeenLastCalledWith(
    'live',
    undefined,
    'prompt-live',
    'Running prompt',
    { sessionId: 'session', workspaceCwd: '/workspace' },
  );
  expect(client.getSessionToolCalls).toHaveBeenCalledTimes(2);
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
});

it('keeps a provisional running prompt selectable before its user block or record arrives', async () => {
  connection.sessionId = 'session';
  prompt.status = 'waiting';
  transcript.blocks = [];
  navigation.provisionalTurns = [
    {
      promptId: 'pending-prompt',
      provisionalId: 'pending',
      label: 'Pending prompt',
    },
  ];
  const view = render(
    <TurnCallsPanel turnId="pending" promptId="pending-prompt" />,
  );
  expect(view.querySelector('[aria-label="Prompt"]')?.textContent).toBe(
    'Pending prompt',
  );
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
});

it('discards a history response that arrives after the session changes', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  let finish!: (result: ReturnType<typeof recordedCalls>) => void;
  client.getSessionToolCalls.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () =>
    render(<TurnCallsPanel turnId="old" recordId="record-old" />),
  );
  connection.sessionId = 'another-session';
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('record-new', 'New session calls'),
  );
  await act(async () =>
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="new" recordId="record-new" />
      </I18nProvider>,
    ),
  );
  await act(async () =>
    finish(recordedCalls('record-old', 'Old session calls')),
  );
  expect(container?.textContent).toContain('New session calls');
  expect(container?.textContent).not.toContain('Old session calls');
});

it('refreshes historical calls and prompt labels once while retaining the selected prompt', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  client.getSessionToolCalls
    .mockResolvedValueOnce(recordedCalls('record-1', 'Initial calls'))
    .mockResolvedValueOnce(recordedCalls('record-1', 'Refreshed calls'));
  client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 1,
    turns: [
      {
        turnId: 'record-1',
        promptId: 'prompt-1',
        ordinal: 0,
        kind: 'prompt',
        label: 'Updated prompt label',
      },
    ],
  });
  const cachedTurn: DaemonSessionTurnIndexEntry = {
    turnId: 'record-1',
    promptId: 'prompt-1',
    ordinal: 0,
    kind: 'prompt',
    label: 'Selected prompt',
  };
  navigation.indexPages.set(0, {
    snapshot: 'older-snapshot',
    turns: [cachedTurn],
  });
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="record-1"
        recordId="record-1"
        promptId="prompt-1"
        promptLabel="Selected prompt"
      />,
      'zh-CN',
    ),
  );
  expect(container?.textContent).toContain('共 1 次工具调用');
  expect(container?.textContent).toContain('Initial calls');
  expect(client.getSessionToolCalls).toHaveBeenCalledTimes(1);
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
  const refresh = [...container!.querySelectorAll('button')].find(
    (button) => button.textContent === '刷新',
  )!;
  expect(refresh.querySelector('.lucide-refresh-cw')).not.toBeNull();
  await act(async () => refresh.click());
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'record-1'],
    ['session', 'record-1'],
  ]);
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(1);
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
  expect(container?.textContent).toContain('Refreshed calls');
  expect(container?.textContent).not.toContain('Initial calls');
  expect(container?.querySelector('[aria-label="提示词"]')?.textContent).toBe(
    'Updated prompt label',
  );
  navigation.indexPages = new Map(navigation.indexPages);
  navigation.indexPages.set(0, {
    snapshot: 'newer-snapshot',
    turns: [{ ...cachedTurn, label: 'New navigation label' }],
  });
  await act(async () =>
    root?.render(
      <I18nProvider language="zh-CN">
        <TurnCallsPanel
          turnId="record-1"
          recordId="record-1"
          promptId="prompt-1"
        />
      </I18nProvider>,
    ),
  );
  expect(container?.querySelector('[aria-label="提示词"]')?.textContent).toBe(
    'New navigation label',
  );
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(1);
});

it('uses live calls for the selected active cron prompt without reading history', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    userBlock('manual', 1),
    toolBlock({
      id: 'old-call',
      toolCallId: 'old-call',
      rawInput: { description: 'Earlier manual call' },
    }),
    Object.assign(userBlock('cron-live', 2), {
      text: 'Scheduled check',
      meta: { source: 'cron' },
      promptId: 'cron-prompt',
      sourceRecordIds: ['cron-record'],
    }),
    toolBlock({
      id: 'cron-call',
      toolCallId: 'cron-call',
      status: 'in_progress',
      rawInput: { description: 'Current scheduled call' },
    }),
    Object.assign(userBlock('empty-cron', 3), {
      text: '',
      meta: { source: 'cron' },
    }),
  ];
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="cron-live"
        recordId="cron-record"
        promptId="cron-prompt"
      />,
    ),
  );
  expect(container?.textContent).toContain('Current scheduled call');
  expect(container?.textContent).not.toContain('Earlier manual call');
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
});

it('defers serialization until expansion and displays recorded zero duration', () => {
  const toJSON = vi.fn(() => ({ answer: 42 }));
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      toolName: 'read_file',
      rawInput: { file_path: '/workspace/src/a.ts' },
      rawOutput: { toJSON },
      durationMs: 0,
      startedAt: 1000,
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  expect(toJSON).not.toHaveBeenCalled();
  expect(view.textContent).toContain('0ms');
  expect(view.textContent).toContain('src/a.ts');
  expect(view.textContent).not.toContain('/workspace/src/a.ts');
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  expect(toJSON).toHaveBeenCalled();
});

it('shows unresolved prompt and closed-selector refresh failures as alerts', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  await act(async () =>
    render(<TurnCallsPanel turnId="missing" promptId="missing" />),
  );
  expect(container?.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not locate',
  );
  expect(container?.textContent).not.toContain('No tool call records');
  client.getSessionTurnIndexPage.mockRejectedValue(new Error('unavailable'));
  const refresh = [...container!.querySelectorAll('button')].find(
    (b) => b.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  expect(container?.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not refresh the prompt list',
  );
  expect(document.querySelector('[role="listbox"]')).toBeNull();
});

it('merges admitted and indexed prompt identities and reuses the successful index', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [Object.assign(userBlock('u1', 1), { promptId: 'p1' })];
  navigation.provisionalTurns = [
    {
      promptId: 'p1',
      provisionalId: 'live:p1',
      blockId: 'u1',
      label: 'Same prompt',
    },
  ];
  navigation.indexPages.set(0, {
    snapshot: 'before-completion',
    turns: [
      {
        ordinal: 0,
        turnId: 'r1',
        promptId: 'p1',
        kind: 'prompt',
        label: 'Same prompt',
      },
    ],
  });
  client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 's',
    start: 0,
    totalTurns: 1,
    turns: [
      {
        ordinal: 0,
        turnId: 'r1',
        promptId: 'p1',
        kind: 'prompt',
        label: 'Same prompt',
      },
    ],
  });
  navigation.provisionalTurns = [];
  const view = render(<TurnCallsPanel turnId="u1" promptId="p1" />);
  const trigger = view.querySelector<HTMLButtonElement>(
    '[aria-label="Prompt"]',
  )!;
  await act(async () => trigger.click());
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  await act(async () =>
    document.querySelector<HTMLElement>('[role="option"]')!.click(),
  );
  await act(async () => trigger.click());
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
});

it('preserves expanded state when a call settles into a different projection block', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    Object.assign(userBlock('u1', 1), {
      sourceRecordIds: ['r1'],
      promptId: 'p1',
    }),
    toolBlock({
      id: 'live-block',
      toolCallId: 'r1-call',
      rawInput: { description: 'Live' },
    }),
  ];
  const panel = () => (
    <TurnCallsPanel turnId="u1" recordId="r1" promptId="p1" />
  );
  const view = render(panel());
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  client.getSessionToolCalls.mockResolvedValue(recordedCalls('r1', 'Saved'));
  prompt.status = 'idle';
  await act(async () =>
    root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
  );
  expect(view.textContent).toContain('Saved');
  expect(view.querySelector('li > button')?.getAttribute('aria-expanded')).toBe(
    'true',
  );
});

it('resets a vanished filter and does not restore it when that tool returns', async () => {
  const read = toolBlock({
    id: 'read',
    toolCallId: 'read',
    toolName: 'read_file',
    status: 'failed',
    rawOutput: 'failed',
  });
  const shell = toolBlock({
    id: 'shell',
    toolCallId: 'shell',
    toolName: 'run_shell_command',
  });
  const user = userBlock('u1', 1);
  transcript.blocks = [user, read, shell];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  expect(view.querySelector('li [role="img"]')).toBeNull();
  const trigger = view.querySelector<HTMLButtonElement>(
    '[aria-label="按工具类型筛选"]',
  )!;
  await act(async () => trigger.click());
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((el) => el.textContent === '读取文件')!
      .click(),
  );
  expect(view.querySelectorAll('li')).toHaveLength(1);
  transcript.blocks = [user, shell];
  await act(async () =>
    root?.render(
      <I18nProvider language="zh-CN">
        <TurnCallsPanel turnId="u1" />
      </I18nProvider>,
    ),
  );
  expect(trigger.textContent).toBe('全部工具');
  transcript.blocks = [user, read, shell];
  await act(async () =>
    root?.render(
      <I18nProvider language="zh-CN">
        <TurnCallsPanel turnId="u1" />
      </I18nProvider>,
    ),
  );
  expect(view.querySelectorAll('li')).toHaveLength(2);
  expect(trigger.textContent).toBe('全部工具');
});

it('preserves JSON number lexemes and duplicate keys in Markdown', () => {
  const output = '{"id":12345678901234567890,"n":1e400,"zero":-0,"a":1,"a":2}';
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({ id: 'tool', toolCallId: 'call', rawOutput: output }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  expect(view.querySelector('pre code')?.textContent?.trim()).toBe(output);
});

it('keeps an earlier admitted prompt live while another prompt is queued', async () => {
  connection.sessionId = 'session';
  prompt.status = 'waiting';
  transcript.blocks = [];
  navigation.provisionalTurns = ['first', 'second'].map((promptId) => ({
    promptId,
    provisionalId: promptId,
    label: promptId,
  }));
  await act(async () =>
    render(<TurnCallsPanel turnId="first" promptId="first" />),
  );
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(container?.querySelector('[role="alert"]')).toBeNull();
});

it.each([3600000, -3600000])(
  'does not mix a server clock offset of %s with browser elapsed time',
  (offset) => {
    vi.useFakeTimers();
    vi.setSystemTime(10000000);
    prompt.status = 'streaming';
    transcript.blocks = [
      userBlock('u1', 1),
      toolBlock({
        id: 'tool',
        toolCallId: 'call',
        status: 'in_progress',
        startedAt: 9996000 + offset,
        clientReceivedAt: 9996000,
        updatedAt: 10000000,
      }),
    ];
    const view = render(<TurnCallsPanel turnId="u1" />);
    expect(
      view
        .querySelector('[aria-label^="Elapsed:"]')
        ?.getAttribute('aria-label'),
    ).toBe('Elapsed: 4s');
  },
);

it.each(['goal_runtime', 'goal_control'])(
  'keeps calls after an injected %s message',
  (source) => {
    const rows = collectTurnCallRows(
      [
        userBlock('u1', 1),
        toolBlock({ id: 'first', toolCallId: 'first' }),
        Object.assign(userBlock('goal', 2), { meta: { source } }),
        toolBlock({ id: 'second', toolCallId: 'second' }),
      ],
      'u1',
    );
    expect(rows.map((row) => row.block.toolCallId)).toEqual([
      'first',
      'second',
    ]);
  },
);

it('does not turn an unrelated history navigation failure into an index alert', async () => {
  connection.sessionId = 'session';
  navigation.error = { operation: 'older', message: 'history unavailable' };
  transcript.blocks = [];
  loadCalls.mockResolvedValue([]);
  await act(async () =>
    render(<TurnCallsPanel turnId="record" recordId="record" />),
  );
  expect(container?.querySelector('[role="alert"]')).toBeNull();
});

it('keeps retained live children beside their recorded parent after settlement', async () => {
  connection.sessionId = 'session';
  const parent = toolBlock({
    id: 'parent',
    toolCallId: 'parent',
    toolName: 'agent',
    rawInput: { description: 'Parent' },
  });
  const child = toolBlock({
    id: 'child',
    toolCallId: 'child',
    toolName: 'read_file',
    parentToolCallId: 'parent',
    rawInput: { description: 'Child' },
  });
  const later = toolBlock({
    id: 'later',
    toolCallId: 'later',
    toolName: 'glob',
    rawInput: { description: 'Later' },
  });
  transcript.blocks = [
    Object.assign(userBlock('u1', 1), { sourceRecordIds: ['r1'] }),
    parent,
    child,
    later,
  ];
  loadCalls.mockResolvedValue([
    { block: parent, depth: 0 },
    { block: later, depth: 0 },
  ]);
  await act(async () => render(<TurnCallsPanel turnId="u1" recordId="r1" />));
  const rows = [
    ...container!.querySelectorAll<HTMLElement>(
      '[data-web-shell-turn-calls] > li',
    ),
  ];
  expect(
    rows.map((row) => row.textContent?.match(/Parent|Child|Later/)?.[0]),
  ).toEqual(['Parent', 'Child', 'Later']);
  expect(
    rows.map((row) => row.style.getPropertyValue('--turn-call-depth')),
  ).toEqual(['0', '1', '0']);
});

it('drops saved rows when the durable record changes and its replacement fails', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  loadCalls.mockResolvedValue([
    { block: toolBlock({ id: 'old', toolCallId: 'old' }), depth: 0 },
  ]);
  await act(async () =>
    render(<TurnCallsPanel turnId="same-block" recordId="old-record" />),
  );
  expect(container?.querySelectorAll('li')).toHaveLength(1);
  loadCalls.mockRejectedValue(new Error('unavailable'));
  await act(async () =>
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="same-block" recordId="new-record" />
      </I18nProvider>,
    ),
  );
  expect(container?.querySelectorAll('li')).toHaveLength(0);
  expect(container?.querySelector('[role="alert"]')).not.toBeNull();
});

it('does not reserialize expanded results on clock ticks', () => {
  vi.useFakeTimers();
  vi.setSystemTime(5000);
  const toJSON = vi.fn(() => ({ answer: 42 }));
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'tool',
      toolCallId: 'call',
      status: 'in_progress',
      rawOutput: { toJSON },
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  expect(toJSON).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(2000));
  expect(toJSON).toHaveBeenCalledTimes(1);
});

it('bounds large file diffs with an explicit truncation notice without serializing the unused result', () => {
  const toJSON = vi.fn(() => ({ unused: 'result' }));
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'edit',
      toolCallId: 'edit',
      toolName: 'edit',
      rawOutput: {
        fileDiff: '@@ -0,0 +1,3000 @@\n' + '+line\n'.repeat(3000),
        toJSON,
      },
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  expect(
    view.querySelector('[aria-label="File diff"]')!.textContent!.length,
  ).toBeLessThan(6000);
  expect(view.textContent).toContain('Diff truncated');
  expect(toJSON).not.toHaveBeenCalled();
});

it('adopts the sender prompt identity and retains live calls until one settled history read', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    userBlock('local-user', 1),
    toolBlock({
      id: 'sender-call',
      toolCallId: 'sender-record-call',
      promptId: 'sender-prompt',
      toolName: 'read_file',
      status: 'in_progress',
      rawInput: { description: 'Live sender call' },
    }),
  ];
  navigation.provisionalTurns = [
    {
      provisionalId: 'admitted',
      blockId: 'local-user',
      promptId: 'sender-prompt',
      label: 'Sender prompt',
    },
  ];
  const selected: {
    turnId: string;
    recordId?: string;
    promptId?: string;
    promptLabel?: string;
  } = { turnId: 'local-user' };
  const panel = () => (
    <TurnCallsPanel {...selected} onSelectPrompt={onSelectPrompt} />
  );
  const onSelectPrompt = vi.fn(
    (
      turnId: string,
      recordId?: string,
      promptId?: string,
      promptLabel?: string,
    ) => {
      Object.assign(selected, { turnId, recordId, promptId, promptLabel });
      root?.render(<I18nProvider language="en">{panel()}</I18nProvider>);
    },
  );
  await act(async () => render(panel()));
  expect(onSelectPrompt).toHaveBeenCalledWith(
    'local-user',
    undefined,
    'sender-prompt',
    undefined,
    { sessionId: 'session', workspaceCwd: '/workspace' },
  );
  expect(container!.textContent).toContain('Live sender call');
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  const trigger = container!.querySelector<HTMLButtonElement>(
    '[aria-label="Prompt"]',
  )!;
  await act(async () => trigger.click());
  expect(
    document.querySelector('[role="option"][aria-selected="true"]')
      ?.textContent,
  ).toBe('Sender prompt');
  await act(async () => trigger.click());
  navigation.provisionalTurns = [];
  navigation.indexPages.set(0, {
    snapshot: 'settled',
    turns: [
      {
        ordinal: 0,
        turnId: 'sender-record',
        promptId: 'sender-prompt',
        label: 'Sender prompt',
        kind: 'prompt',
      },
    ],
  });
  prompt.status = 'idle';
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('sender-record', 'Saved sender call'),
  );
  await act(async () =>
    root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
  );
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'sender-record'],
  ]);
  expect(container!.textContent).toContain('Saved sender call');
});

it('adopts the settled sender record identity from its live navigation location', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [userBlock('local-user', 1)];
  navigation.locations.set('sender-record', {
    turnId: 'sender-record',
    blockId: 'local-user',
    view: 'live',
  });
  const onSelectPrompt = vi.fn();
  await act(async () =>
    render(
      <TurnCallsPanel turnId="local-user" onSelectPrompt={onSelectPrompt} />,
    ),
  );
  expect(onSelectPrompt).toHaveBeenCalledWith(
    'local-user',
    'sender-record',
    undefined,
    undefined,
    { sessionId: 'session', workspaceCwd: '/workspace' },
  );
});

it.each([false, true])(
  'keeps an explicit sender identity or rejects navigation from another owner (foreign owner=%s)',
  async (foreignOwner) => {
    connection.sessionId = 'session';
    prompt.status = 'streaming';
    transcript.blocks = [userBlock('local-user', 1)];
    navigation.provisionalTurns = [
      {
        provisionalId: 'admitted',
        blockId: 'local-user',
        promptId: 'sender-prompt',
        label: 'Sender prompt',
      },
    ];
    navigation.locations.set('sender-record', {
      turnId: 'sender-record',
      blockId: 'local-user',
      view: 'live',
    });
    client.getSessionToolCalls.mockResolvedValue(
      recordedCalls('explicit-record', 'Explicit calls'),
    );
    const onSelectPrompt = vi.fn();
    await act(async () =>
      render(
        <TurnCallsPanel
          turnId="local-user"
          recordId={foreignOwner ? undefined : 'explicit-record'}
          promptId={foreignOwner ? undefined : 'explicit-prompt'}
          ownerSessionId={foreignOwner ? 'another-session' : undefined}
          onSelectPrompt={onSelectPrompt}
        />,
      ),
    );
    expect(onSelectPrompt).not.toHaveBeenCalled();
  },
);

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

it('clears an in-flight loading flag when the workspace client disappears', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  let finish!: (value: ReturnType<typeof recordedCalls>) => void;
  client.getSessionToolCalls.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await act(async () =>
    render(<TurnCallsPanel turnId="historical" recordId="record" />),
  );
  const refresh = () =>
    [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Refresh',
    )!;
  expect(refresh().disabled).toBe(true);
  connection.workspaceCwd = '';
  await act(async () =>
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="historical" recordId="record" />
      </I18nProvider>,
    ),
  );
  await act(async () => finish(recordedCalls('record', 'Stale response')));
  expect(container!.querySelector('[role="alert"]')).not.toBeNull();
  expect(refresh().disabled).toBe(false);
  expect(container!.textContent).not.toContain('Stale response');
});

it('resolves a prompt-only history identity using the shared turn-index page size', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  const size = WEB_SHELL_TURN_INDEX_PAGE_SIZE;
  client.getSessionTurnIndexPage
    .mockResolvedValueOnce({
      snapshot: 'snapshot',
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
      snapshot: 'snapshot',
      start: 0,
      totalTurns: size * 2,
      turns: [
        {
          ordinal: 0,
          turnId: 'wanted-record',
          promptId: 'wanted-prompt',
          kind: 'prompt',
          label: 'Wanted',
        },
      ],
    });
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('wanted-record', 'Resolved calls'),
  );
  await act(async () =>
    render(<TurnCallsPanel turnId="unresolved" promptId="wanted-prompt" />),
  );
  expect(client.getSessionTurnIndexPage.mock.calls).toEqual([
    ['session', { limit: size }],
    ['session', { snapshot: 'snapshot', start: 0, limit: size }],
  ]);
  expect(client.getSessionToolCalls).toHaveBeenCalledWith(
    'session',
    'wanted-record',
  );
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
