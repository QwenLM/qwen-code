// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import type { MessageListHandle } from '../components/MessageList';
import type { DaemonMessage } from '../adapters/messageTypes';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
} from '../components/managed/managed-agent-provider';
import {
  createManagedMessageProjector,
  managedEventsToMessages,
  mergeManagedEvents,
} from '../components/managed/managed-session-messages';
import {
  projectJavaAgentEvent,
  projectJavaAgentItem,
} from '../components/managed/java-managed-agent-event-projector';
import { ManagedSessionsPage } from '../components/managed/ManagedSessionsPage';
import { ManagedTrajectoryView } from './ManagedTrajectoryView';
import {
  managedTrajectoryOwnerKey,
  useManagedTrajectoryNavigation,
  type ManagedTrajectoryNavigation,
  type ManagedTrajectoryNavigationOptions,
} from './use-managed-trajectory-navigation';
import type { TrajectoryMessageRow, TrajectoryToolRow } from './types';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: null,
    workspaces: [],
    selectedWorkspace: null,
    selectWorkspace: vi.fn(),
  }),
  isAgentTool: () => false,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(() => ({
    cols: 80,
    rows: 24,
    loadAddon: vi.fn(),
    open: vi.fn(),
    resize: vi.fn(),
    write: vi.fn((_text: string, cb?: () => void) => cb?.()),
    writeln: vi.fn(),
    focus: vi.fn(),
    blur: vi.fn(),
    refresh: vi.fn(),
    dispose: vi.fn(),
    onData: vi.fn(() => ({ dispose: vi.fn() })),
    parser: { registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })) },
  })),
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(() => ({ fit: vi.fn() })),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BOX_PROPS = [
  ['scrollHeight', 4000],
  ['offsetHeight', 900],
  ['clientHeight', 900],
  ['offsetWidth', 1200],
  ['clientWidth', 1200],
] as const;
const originalDescs = new Map<string, PropertyDescriptor | undefined>();
const scrollTops = new WeakMap<HTMLElement, number>();
let originalScrollIntoView: typeof Element.prototype.scrollIntoView | undefined;
let originalResizeObserver: typeof ResizeObserver | undefined;

beforeAll(() => {
  originalDescs.set(
    'scrollTop',
    Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop'),
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      scrollTops.set(this, value);
    },
  });
  for (const [prop, value] of BOX_PROPS) {
    originalDescs.set(
      prop,
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
    );
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get: () => value,
    });
  }
  originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
  originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterAll(() => {
  for (const [prop, descriptor] of originalDescs) {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, prop, descriptor);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
        prop
      ];
    }
  }
  if (originalScrollIntoView) {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
  if (originalResizeObserver) {
    globalThis.ResizeObserver = originalResizeObserver;
  }
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('1001'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    return window.setTimeout(() => cb(0), 0);
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    window.clearTimeout(id);
  });
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data?: Record<string, unknown>,
  turnId = 'turn-1',
  at = id * 1000,
): ManagedAgentSessionEvent {
  return { id, at, type, sessionId: 's1', turnId, data };
}

function transcript(
  events: ManagedAgentSessionEvent[],
  lastEventId = events.at(-1)?.id ?? 0,
): ManagedAgentSessionTranscript {
  return {
    events,
    lastEventId,
    hasMore: false,
    olderCursor: null,
  };
}

function makeSummary(
  sessionId = 's1',
  capabilities: Partial<ManagedAgentSessionSummary['capabilities']> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title: 'Managed navigation session',
    phase: 'idle',
    updatedAt: 5000,
    capabilities: {
      canSend: true,
      canCancel: true,
      tasks: false,
      actions: false,
      artifacts: false,
      diagnostics: false,
      ...capabilities,
    },
  };
}

function neverEndingStream(): AsyncIterable<ManagedAgentSessionEvent> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise<IteratorResult<ManagedAgentSessionEvent>>(() => {}),
    }),
  };
}

function makeProvider(
  storageKey: string,
  getTranscript: ManagedAgentProvider['getTranscript'],
  withStream = true,
): ManagedAgentProvider {
  return {
    storageKey,
    listSessions: vi.fn(async () => ({
      sessions: [makeSummary()],
      hasMore: false,
    })),
    getSession: vi.fn(async () => makeSummary()),
    getTranscript,
    ...(withStream
      ? { subscribeEvents: vi.fn(() => neverEndingStream()) }
      : {}),
    submitPrompt: vi.fn(),
  };
}

function mountContainer(): Root {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return root;
}

describe('useManagedTrajectoryNavigation', () => {
  function mountHook(initial: ManagedTrajectoryNavigationOptions) {
    let latest!: ReturnType<typeof useManagedTrajectoryNavigation>;
    function Harness({ opts }: { opts: ManagedTrajectoryNavigationOptions }) {
      latest = useManagedTrajectoryNavigation(opts);
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<Harness opts={initial} />));
    return {
      get current() {
        return latest;
      },
      rerender(next: ManagedTrajectoryNavigationOptions) {
        act(() => root!.render(<Harness opts={next} />));
      },
    };
  }

  it('gates navigation on canOpenTrajectory and interactive and clears pending jumps on close or owner switch', () => {
    const onOpenTrajectory = vi.fn();
    let owner = managedTrajectoryOwnerKey('p1', 's1');
    const base: ManagedTrajectoryNavigationOptions = {
      providerKey: 'p1',
      sessionId: 's1',
      canOpenTrajectory: false,
      interactive: true,
      open: false,
      currentOwner: () => owner,
      messages: () => [],
      transcript: () => null,
      floating: false,
      onClosePanel: vi.fn(),
      onRestoreLayout: vi.fn(),
      onOpenTrajectory,
    };

    const view = mountHook(base);
    expect(view.current.trajectorySessionId).toBeUndefined();
    expect(view.current.openFromChat).toBeUndefined();
    expect(view.current.trajectoryNavigation).toBeUndefined();

    // Enable trajectory and open from chat while panel opens in the same turn.
    view.rerender({ ...base, canOpenTrajectory: true, open: true });
    expect(view.current.trajectorySessionId).toBe('s1');
    const target = { callId: 'call-1', records: ['item-1'] };
    act(() => view.current.openFromChat!(target));
    expect(onOpenTrajectory).toHaveBeenCalledWith('s1');
    expect(view.current.trajectoryNavigation?.target).toEqual(target);
    expect(view.current.trajectoryNavigation?.target).not.toBe(target);

    // Closing the right panel clears the unspent jump.
    view.rerender({ ...base, canOpenTrajectory: true, open: false });
    view.rerender({ ...base, canOpenTrajectory: true, open: true });
    expect(view.current.trajectoryNavigation?.target).toBeUndefined();

    // Cross-provider switch with the same sessionId also clears the jump.
    act(() => view.current.openFromChat!(target));
    expect(view.current.trajectoryNavigation?.target).toEqual(target);
    owner = managedTrajectoryOwnerKey('p2', 's1');
    view.rerender({
      ...base,
      providerKey: 'p2',
      canOpenTrajectory: true,
      open: true,
    });
    expect(view.current.trajectoryNavigation?.target).toBeUndefined();

    // Becoming non-interactive clears navigation and pending jump.
    act(() => view.current.openFromChat!(target));
    expect(view.current.trajectoryNavigation?.target).toEqual(target);
    view.rerender({
      ...base,
      providerKey: 'p2',
      canOpenTrajectory: true,
      interactive: false,
      open: true,
    });
    expect(view.current.openFromChat).toBeUndefined();
    expect(view.current.trajectoryNavigation).toBeUndefined();
  });

  it('locates Managed tools with chat-side callId, restores docked layout or closes drawer, and handles folded thoughts', async () => {
    const scrollToMessage = vi.fn().mockReturnValue(true);
    const onClosePanel = vi.fn();
    const onRestoreLayout = vi.fn();
    let owner = managedTrajectoryOwnerKey('p1', 's1');
    const messages: DaemonMessage[] = [
      {
        id: 'managed:s1:turn-1:1',
        role: 'user',
        content: 'check',
        sourceRecordIds: ['item_u1'],
      },
      {
        id: 'managed:s1:turn-1:2',
        role: 'thinking',
        content: 'let me check',
        sourceRecordIds: ['item_asst'],
        segmentId: 'part_reason_1',
      },
      {
        id: 'managed:s1:turn-1:3',
        role: 'tool_group',
        sourceRecordIds: ['item_tool_1'],
        tools: [
          {
            callId: 'turn-1:item_tool_1',
            toolCallId: 'call-1',
            toolName: 'read_file',
            status: 'completed',
            sourceRecordIds: ['item_tool_1'],
          },
        ],
      },
    ];
    const toolRow: TrajectoryToolRow = {
      kind: 'tool',
      key: 'tool:call-1',
      turnIndex: 1,
      depth: 0,
      block: {
        kind: 'tool',
        toolCallId: 'call-1',
        sourceRecordIds: ['item_tool_1'],
      } as TrajectoryToolRow['block'],
    };
    const missingRow: TrajectoryToolRow = {
      kind: 'tool',
      key: 'tool:missing',
      turnIndex: 1,
      depth: 0,
      block: {
        kind: 'tool',
        toolCallId: 'call-missing',
        sourceRecordIds: ['item_missing'],
      } as TrajectoryToolRow['block'],
    };
    const thoughtRow: TrajectoryMessageRow = {
      kind: 'message',
      key: 'think-1',
      turnIndex: 1,
      depth: 0,
      thought: true,
      block: {
        id: 'b-think',
        sourceRecordIds: ['item_asst'],
        segmentId: 'part_reason_1',
      } as TrajectoryMessageRow['block'],
    };
    const transcriptHandle: MessageListHandle = {
      scrollToMessage,
      scrollToBottom: vi.fn(),
    };

    const opts: ManagedTrajectoryNavigationOptions = {
      providerKey: 'p1',
      sessionId: 's1',
      canOpenTrajectory: true,
      interactive: true,
      open: true,
      currentOwner: () => owner,
      messages: () => messages,
      transcript: () => transcriptHandle,
      floating: false,
      onClosePanel,
      onRestoreLayout,
      onOpenTrajectory: vi.fn(),
    };

    const view = mountHook(opts);

    // Missing row must not touch panel layout or close drawer.
    expect(view.current.trajectoryNavigation?.locate(missingRow)).toBe(false);
    expect(onRestoreLayout).not.toHaveBeenCalled();
    expect(onClosePanel).not.toHaveBeenCalled();

    // Docked locate restores fullscreen without closing panel and passes chat-side callId.
    const dockedResult =
      await view.current.trajectoryNavigation?.locate(toolRow);
    expect(dockedResult).toBe(true);
    expect(onRestoreLayout).toHaveBeenCalledTimes(1);
    expect(onClosePanel).not.toHaveBeenCalled();
    expect(scrollToMessage).toHaveBeenCalledWith(
      'managed:s1:turn-1:3',
      'turn-1:item_tool_1',
      undefined,
      ['item_tool_1'],
    );

    // Floating drawer locate closes panel.
    scrollToMessage.mockClear();
    onRestoreLayout.mockClear();
    view.rerender({ ...opts, floating: true });
    const floatingResult =
      await view.current.trajectoryNavigation?.locate(toolRow);
    expect(floatingResult).toBe(true);
    expect(onClosePanel).toHaveBeenCalledTimes(1);
    expect(onRestoreLayout).not.toHaveBeenCalled();

    // Compact folded thinking retries the synthetic summary-run id when raw id misses.
    scrollToMessage.mockReset();
    scrollToMessage.mockReturnValueOnce(false).mockReturnValueOnce(true);
    const thoughtResult =
      await view.current.trajectoryNavigation?.locate(thoughtRow);
    expect(thoughtResult).toBe(true);
    expect(scrollToMessage).toHaveBeenNthCalledWith(
      1,
      'managed:s1:turn-1:2',
      undefined,
      undefined,
      ['item_asst'],
    );
    expect(scrollToMessage).toHaveBeenNthCalledWith(
      2,
      'summary-managed:s1:turn-1:2',
      undefined,
      undefined,
      ['item_asst'],
    );

    // Switching owner before RAF fires cancels the scroll.
    scrollToMessage.mockClear();
    let queuedFrame: FrameRequestCallback | undefined;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queuedFrame = cb;
      return 2;
    });
    const pendingLocate = view.current.trajectoryNavigation?.locate(toolRow);
    owner = managedTrajectoryOwnerKey('p1', 's2');
    queuedFrame?.(0);
    expect(await pendingLocate).toBe(false);
    expect(scrollToMessage).not.toHaveBeenCalled();
  });
});

describe('Managed message identity preservation across incremental projection', () => {
  it('stamps immutable sourceRecordIds and segmentId across user, assistant, thinking, and tools', () => {
    const projector = createManagedMessageProjector();
    const initial = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', {
          itemId: 'item_t1_input',
          prompt: [{ type: 'text', text: 'inspect' }],
        }),
        event(2, 'assistant_delta', {
          itemId: 'item_t1_assistant',
          contentPartId: 'part_t1_output_text_2',
          text: 'first ',
        }),
      ],
    );
    const firstSnap = projector(initial, '[truncated]');
    expect(firstSnap[0]?.sourceRecordIds).toEqual(['item_t1_input']);
    expect(firstSnap[1]?.sourceRecordIds).toEqual(['item_t1_assistant']);
    expect(firstSnap[1]?.segmentId).toBe('part_t1_output_text_2');

    // Append another delta with a different itemId/partId on the same bubble
    // (no tool separator): earlier snapshot stays unmutated, mixed segmentId clears.
    const next = mergeManagedEvents(initial, [
      event(3, 'assistant_delta', {
        itemId: 'item_t1_assistant_extra',
        contentPartId: 'part_t1_output_text_3',
        text: 'more',
      }),
      event(4, 'tool_requested', {
        itemId: 'item_tool_1',
        toolCallId: 'call-1',
        toolName: 'read_file',
      }),
      event(5, 'assistant_delta', {
        itemId: 'item_t1_assistant',
        contentPartId: 'part_t1_output_text_5',
        text: 'after tool',
      }),
    ]);
    const secondSnap = projector(next, '[truncated]');
    expect(firstSnap[1]?.sourceRecordIds).toEqual(['item_t1_assistant']);
    expect(secondSnap[1]?.sourceRecordIds).toEqual([
      'item_t1_assistant',
      'item_t1_assistant_extra',
    ]);
    expect(secondSnap[1]?.segmentId).toBeUndefined();
    expect(secondSnap[2]?.role).toBe('tool_group');
    expect(secondSnap[2]?.sourceRecordIds).toEqual(['item_tool_1']);
    expect(
      secondSnap[2]?.role === 'tool_group' &&
        secondSnap[2].tools[0]?.sourceRecordIds,
    ).toEqual(['item_tool_1']);
    expect(secondSnap[3]?.sourceRecordIds).toEqual(['item_t1_assistant']);
    expect(secondSnap[3]?.segmentId).toBe('part_t1_output_text_5');
  });

  it('produces matching identity between live Java events and materialized Java items', () => {
    const liveEvents = [
      projectJavaAgentEvent({
        sequence: 1,
        eventId: 'e1',
        sessionId: 's1',
        turnId: 't1',
        itemId: 'item_t1_input',
        type: 'turn.accepted',
        createdAt: 1000,
        terminal: false,
        data: { input: [{ type: 'text', text: 'hello' }] },
      })!,
      projectJavaAgentEvent({
        sequence: 2,
        eventId: 'e2',
        sessionId: 's1',
        turnId: 't1',
        itemId: 'item_t1_assistant',
        contentPartId: 'part_t1_output_text_2',
        type: 'item.output_text.delta',
        createdAt: 2000,
        terminal: false,
        data: {
          itemId: 'item_t1_assistant',
          contentPartId: 'part_t1_output_text',
          text: 'hi',
        },
      })!,
    ];
    const replayEvents = [
      ...projectJavaAgentItem({
        itemId: 'item_t1_input',
        sessionId: 's1',
        turnId: 't1',
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [
          {
            partId: 'part_t1_input_0',
            type: 'input_text',
            text: 'hello',
            firstSequence: 1,
            lastSequence: 1,
          },
        ],
        attributes: {},
        firstSequence: 1,
        lastSequence: 1,
        createdAt: 1000,
        updatedAt: 1000,
      }),
      ...projectJavaAgentItem({
        itemId: 'item_t1_assistant',
        sessionId: 's1',
        turnId: 't1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            partId: 'part_t1_output_text_2',
            type: 'output_text',
            text: 'hi',
            firstSequence: 2,
            lastSequence: 2,
          },
        ],
        attributes: {},
        firstSequence: 2,
        lastSequence: 2,
        createdAt: 2000,
        updatedAt: 2000,
      }),
    ];
    const liveMessages = managedEventsToMessages(liveEvents, '[truncated]');
    const replayMessages = managedEventsToMessages(replayEvents, '[truncated]');
    expect(
      liveMessages.map((m) => ({
        role: m.role,
        sourceRecordIds: m.sourceRecordIds,
        segmentId: m.segmentId,
      })),
    ).toEqual(
      replayMessages.map((m) => ({
        role: m.role,
        sourceRecordIds: m.sourceRecordIds,
        segmentId: m.segmentId,
      })),
    );
  });
});

describe('ManagedTrajectoryView navigation integration', () => {
  function renderView(
    provider: ManagedAgentProvider,
    active: boolean,
    navigation?: ManagedTrajectoryNavigation,
  ) {
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ManagedTrajectoryView
            provider={provider}
            sessionId="s1"
            clientId="c1"
            active={active}
            navigation={navigation}
          />
        </I18nProvider>,
      );
    });
  }

  it('waits for reactivation refresh before consuming a chat target from a newer turn', async () => {
    let pageEvents = [
      event(1, 'accepted', {
        itemId: 'u1',
        prompt: [{ type: 'text', text: 'turn 1' }],
      }),
      event(2, 'tool_requested', {
        itemId: 'item_tool_1',
        toolCallId: 'call-1',
        toolName: 'read_file',
      }),
      event(3, 'tool_completed', {
        itemId: 'item_tool_1',
        toolCallId: 'call-1',
        toolName: 'read_file',
      }),
    ];
    const provider = makeProvider(
      'java:nav-test',
      vi.fn(async () => transcript(pageEvents)),
    );
    const consume = vi.fn();
    const locate = vi.fn(() => true);
    mountContainer();

    // Initial load with Turn 1 only.
    renderView(provider, true, { sessionId: 's1', consume, locate });
    await flush(10);
    expect(container!.textContent).toContain('read_file');

    // Switch away to another right-panel tab (keep-alive hidden).
    renderView(provider, false, { sessionId: 's1', consume, locate });
    await flush(4);

    // Turn 2 completes on the server while hidden.
    pageEvents = [
      ...pageEvents,
      event(
        4,
        'accepted',
        { itemId: 'u2', prompt: [{ type: 'text', text: 'turn 2' }] },
        'turn-2',
      ),
      event(
        5,
        'tool_requested',
        { itemId: 'item_tool_2', toolCallId: 'call-2', toolName: 'grep' },
        'turn-2',
      ),
      event(
        6,
        'tool_completed',
        { itemId: 'item_tool_2', toolCallId: 'call-2', toolName: 'grep' },
        'turn-2',
      ),
    ];

    // User clicks Turn 2's tool in chat: view reactivates with target call-2 in the same commit.
    renderView(provider, true, {
      sessionId: 's1',
      target: { callId: 'call-2', records: ['item_tool_2'] },
      consume,
      locate,
    });
    await flush(12);

    expect(consume).toHaveBeenCalledTimes(1);
    const selected = container!.querySelector('[aria-selected="true"]');
    expect(selected?.textContent).toContain('grep');
    expect(container!.textContent).not.toContain(
      'not in the loaded trajectory',
    );
  });

  it('consumes a pending jump when active turns false and ignores foreign sessions', async () => {
    let resolveTranscript!: (value: ManagedAgentSessionTranscript) => void;
    const provider = makeProvider(
      'java:nav-cancel',
      vi.fn(
        () =>
          new Promise<ManagedAgentSessionTranscript>((resolve) => {
            resolveTranscript = resolve;
          }),
      ),
      false,
    );
    const consume = vi.fn();
    const locate = vi.fn(() => true);
    mountContainer();

    renderView(provider, true, {
      sessionId: 's1',
      target: { callId: 'call-1', records: ['item_tool_1'] },
      consume,
      locate,
    });
    await flush(3);
    expect(consume).not.toHaveBeenCalled();

    // User switches away before the page resolves: pending jump is cancelled.
    renderView(provider, false, {
      sessionId: 's1',
      target: { callId: 'call-1', records: ['item_tool_1'] },
      consume,
      locate,
    });
    await flush(3);
    expect(consume).toHaveBeenCalledTimes(1);

    // Foreign session navigation is never consumed or exposed.
    const foreignConsume = vi.fn();
    resolveTranscript(
      transcript([
        event(1, 'accepted', {
          itemId: 'u1',
          prompt: [{ type: 'text', text: 'hi' }],
        }),
        event(2, 'tool_completed', {
          itemId: 'item_tool_1',
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
      ]),
    );
    renderView(provider, true, {
      sessionId: 's-other',
      target: { callId: 'call-1', records: ['item_tool_1'] },
      consume: foreignConsume,
      locate,
    });
    await flush(8);
    expect(foreignConsume).not.toHaveBeenCalled();
  });
});

describe('ManagedSessionsPage bidirectional chat <-> trajectory navigation', () => {
  it('opens trajectory from chat tool and multi-part assistant links and locates rows back in chat', async () => {
    const historyEvents = [
      event(1, 'accepted', {
        itemId: 'item_t1_input',
        prompt: [{ type: 'text', text: 'Please inspect readme' }],
      }),
      event(2, 'assistant_delta', {
        itemId: 'item_t1_assistant',
        contentPartId: 'part_t1_output_text_2',
        text: 'Reading the file now.',
      }),
      event(3, 'tool_requested', {
        itemId: 'item_tool_1',
        toolCallId: 'call-read-1',
        toolName: 'read_file',
        title: 'Read README.md',
      }),
      event(4, 'tool_completed', {
        itemId: 'item_tool_1',
        toolCallId: 'call-read-1',
        toolName: 'read_file',
        title: 'Read README.md',
      }),
      event(5, 'assistant_delta', {
        itemId: 'item_t1_assistant',
        contentPartId: 'part_t1_output_text_5',
        text: 'Finished reading README.md.',
      }),
      event(6, 'completed', {}),
    ];
    const provider = makeProvider(
      'java:e2e-nav',
      vi.fn(async () => transcript(historyEvents)),
    );
    mountContainer();

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            managedAgentProvider={provider}
            sessionId="s1"
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush(14);
    expect(container.textContent).toContain('Finished reading README.md.');

    // 1. Click TrajectoryLink on the final assistant message (second part of same item_t1_assistant).
    const chatLinks = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Show in trajectory"]',
      ),
    );
    expect(chatLinks.length).toBeGreaterThanOrEqual(1);
    const assistantLink = chatLinks.at(-1)!;
    act(() => {
      assistantLink.click();
    });
    await flush(16);

    // Right panel opened with trajectory view and selected the second assistant row.
    const trajectoryView = container.querySelector('[role="grid"]');
    expect(trajectoryView).not.toBeNull();
    const selectedAfterAssistant = trajectoryView!.querySelector(
      '[aria-selected="true"]',
    );
    expect(selectedAfterAssistant?.textContent).toContain(
      'Finished reading README.md.',
    );

    // 2. Expand the collapsed turn steps in chat, click the tool row's TrajectoryLink.
    const toggleSteps = container.querySelector<HTMLElement>(
      '[data-testid^="toggle-"]',
    );
    expect(toggleSteps).not.toBeNull();
    act(() => {
      toggleSteps!.click();
    });
    await flush(6);
    const allLinksAfterExpand = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Show in trajectory"]',
      ),
    );
    // First link belongs to the tool card above the final assistant reply.
    expect(allLinksAfterExpand.length).toBeGreaterThanOrEqual(2);
    act(() => {
      allLinksAfterExpand[0]!.click();
    });
    await flush(12);

    const selectedTool = trajectoryView!.querySelector(
      '[aria-selected="true"]',
    );
    expect(selectedTool?.textContent).toContain('read_file');

    // 3. Re-collapse the turn steps, then locate the selected tool row back in chat
    //    from the Trajectory detail view — must auto-expand the collapsed turn.
    act(() => {
      toggleSteps!.click();
    });
    await flush(6);
    expect(
      container.querySelectorAll('button[aria-label="Show in trajectory"]'),
    ).toHaveLength(1);

    // Open the row detail inspector to access the "Show in chat" action.
    act(() => {
      (selectedTool as HTMLElement).click();
    });
    await flush(4);

    const locateButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Show in chat');
    expect(locateButton).toBeDefined();
    act(() => {
      locateButton!.click();
    });
    await flush(10);

    // Locate succeeded without showing the missing-in-chat warning and kept the docked panel open.
    expect(container.querySelector('[role="grid"]')).not.toBeNull();
    expect(container.textContent).not.toContain(
      'No unique match in the loaded history of the current session.',
    );
    // Verify the collapsed turn auto-expanded and revealed the Managed tool card.
    expect(
      container.querySelectorAll('button[aria-label="Show in trajectory"]'),
    ).toHaveLength(2);
  });

  it('hides chat trajectory links when ManagedSessionsPage is not interactive', async () => {
    const provider = makeProvider(
      'java:inactive-nav',
      vi.fn(async () =>
        transcript([
          event(1, 'accepted', {
            itemId: 'u1',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
          event(2, 'assistant_delta', { itemId: 'a1', text: 'world' }),
          event(3, 'completed', {}),
        ]),
      ),
    );
    mountContainer();

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            managedAgentProvider={provider}
            sessionId="s1"
            interactive={false}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush(12);

    expect(container.textContent).toContain('world');
    expect(
      container.querySelectorAll('button[aria-label="Show in trajectory"]'),
    ).toHaveLength(0);
  });
});
