// @vitest-environment jsdom
import { act, createRef, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionTranscriptPage } from '@qwen-code/sdk/daemon';
import {
  createDaemonTurnNavigationStore,
  type DaemonHistoryNavigationStore,
  type DaemonTurnNavigationClient,
} from '../daemon/session/turn-navigation-store';
import type { MessageListHandle, MessageListProps } from './MessageList';
import type { TranscriptViewportProps } from './TranscriptViewport';
import { TurnOutlineSlot } from './TurnOutline';
import type { Message } from '../adapters/types';
import { TurnCallsProvider, useOpenTurnCalls } from '../turnCallsContext';

vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: (...args: unknown[]) => {
    observed.deletionCalls += 1;
    observed.deletionArgs = args;
    return observed.deletion;
  },
}));

const observed = vi.hoisted(() => ({
  store: undefined as DaemonHistoryNavigationStore | undefined,
  props: undefined as MessageListProps | undefined,
  transcript: { blocks: [] },
  deletion: undefined as
    | import('../hooks/useMessageDeletion').MessageDeletionControls
    | undefined,
  deletionArgs: [] as unknown[],
  deletionCalls: 0,
  requiredHistoryCalls: 0,
  optionalHistoryCalls: 0,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonConnection: () => ({ sessionId: 'session' }),
  useDaemonHistoryNavigationStore: () => {
    observed.requiredHistoryCalls += 1;
    return observed.store;
  },
  useOptionalDaemonHistoryNavigationStore: () => {
    observed.optionalHistoryCalls += 1;
    return observed.store;
  },
}));
vi.mock('../daemon-react-sdk', () => ({
  useConnection: () => ({ sessionId: 'session' }),
  useTranscriptStore: () => ({
    subscribe: () => () => {},
    getSnapshot: () => observed.transcript,
  }),
}));
vi.mock('../i18n', () => {
  const t = (key: string) => key;
  return { useI18n: () => ({ t, language: 'en' }) };
});
vi.mock('./MessageList', () => ({
  MessageList: forwardRef<MessageListHandle, MessageListProps>(
    function List(props, ref) {
      observed.props = props;
      const open = useOpenTurnCalls();
      useImperativeHandle(
        ref,
        () => ({ scrollToBottom: vi.fn(), scrollToMessage: () => true }),
        [],
      );
      return (
        <div data-web-shell-message-list>
          {!props.hideSessionTimeline && props.timelineAction}
          {props.messages.map((message) => (
            <div
              key={message.id}
              data-source-block-ids={message.sourceBlockIds?.join(',')}
            >
              {message.id}
              {message.role === 'user' && (
                <button
                  onClick={() =>
                    open?.(message.sourceBlockIds?.[0] ?? message.id)
                  }
                >
                  Open calls
                </button>
              )}
              {message.role === 'tool_group' &&
                message.tools.map((tool) => (
                  <div
                    key={tool.callId}
                    data-transcript-tool-call-id={tool.callId}
                  >
                    {tool.callId}
                  </div>
                ))}
            </div>
          ))}
        </div>
      );
    },
  ),
}));

const { TranscriptViewport } = await import('./TranscriptViewport');
const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');
const { ConversationSearch } = await import('./ConversationSearch');
let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  observed.store = undefined;
  observed.props = undefined;
  observed.deletion = undefined;
  observed.deletionArgs = [];
  observed.deletionCalls = 0;
  observed.requiredHistoryCalls = 0;
  observed.optionalHistoryCalls = 0;
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const live: Message[] = [
  { id: 'live', role: 'user', content: 'live', timestamp: 1 },
];
async function setup(supported = true, cursorOnly = false, turnCount = 4) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  const getTranscriptPage = vi
    .fn<DaemonTurnNavigationClient['getTranscriptPage']>()
    .mockResolvedValue({
      v: 1,
      sessionId: 'session',
      events: [],
      targetRecordId: 'old',
      hasOlder: true,
      hasMore: false,
    });
  const store = createDaemonTurnNavigationStore({
    captureLiveBoundary: () => ({
      beforeRecordId: cursorOnly ? undefined : 'live',
      reachable: true,
      isCurrent: () => true,
    }),
  });
  const client: DaemonTurnNavigationClient = {
    owner: {},
    getTurnIndexPage: async () => ({
      v: 1,
      sessionId: 'session',
      snapshot: 'snapshot',
      totalTurns: turnCount,
      start: 0,
      turns: Array.from({ length: turnCount }, (_, ordinal) => ({
        ordinal,
        turnId: ordinal === 0 ? 'old' : `turn-${ordinal}`,
        kind: 'prompt' as const,
        label: 'old',
      })),
    }),
    getTranscriptPage,
    materializeTranscriptEvents: () => ({
      blocks: [
        {
          id: 'old',
          kind: 'user',
          text: 'old',
          sourceRecordIds: ['old'],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        },
      ],
      nextBlockOrdinal: 2,
      encounteredRecordIds: ['old'],
    }),
  };
  store.configure({ sessionId: 'session', supported, client });
  await vi.waitFor(() => expect(store.getSnapshot().mode).not.toBe('loading'));
  observed.store = store;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ref = createRef<MessageListHandle>();
  const legacyLoad = vi.fn();
  const props: TranscriptViewportProps = {
    messages: live,
    pendingApproval: null,
    isResponding: true,
    onEditUserMessage: vi.fn(),
    onBranchSession: vi.fn(),
    onRetryClick: vi.fn(),
    onReloadTranscript: vi.fn(),
    onLoadOlderHistory: legacyLoad,
    hasOlderHistory: true,
    sourceEntries: [
      {
        type: 'source',
        source: {
          id: 'source',
          title: 'Source',
          kind: 'link',
          locator: { type: 'url', url: 'https://example.com/source' },
          createdAt: '2025-01-01',
          updatedAt: '2025-01-01',
        },
      },
    ],
    sourceSessionId: 'session',
    onSourceOpen: vi.fn(),
    userShellActions: { onRerunCommand: vi.fn() },
    sessionViewportComponent: DaemonTranscriptViewport,
  };
  act(() => root!.render(<TranscriptViewport {...props} ref={ref} />));
  const click = async (key: string) => {
    await act(async () => {
      if (key === 'history.openEarlier')
        container!
          .querySelector<HTMLButtonElement>('[data-turn-ordinal]')!
          .click();
      else
        container!
          .querySelector('[data-web-shell-message-list]')!
          .dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              deltaY: key === 'history.loadEarlier' ? -1 : 1,
            }),
          );
    });
  };
  return { store, client, ref, props, getTranscriptPage, click, legacyLoad };
}

describe('TranscriptViewport', () => {
  it('only mounts loaded ACP history for the active live session without pagination', async () => {
    const { props, legacyLoad, getTranscriptPage } = await setup();
    const text =
      'data-result/v1 {"columns":[{"name":"n","type":"int"}],"rows":[[1]],"truncated":false,"displaySql":"select 1"}';
    const messages: Message[] = [
      {
        role: 'tool_group',
        id: 'group',
        tools: [
          {
            callId: 'one',
            toolName: 'query',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text } }],
          },
        ],
      },
    ];
    function render(
      sourceSessionId: string,
      hasOlderHistory = false,
      overrides: Partial<TranscriptViewportProps> = {},
    ) {
      act(() =>
        root!.render(
          <TranscriptViewport
            {...props}
            {...overrides}
            messages={messages}
            sourceSessionId={sourceSessionId}
            hasOlderHistory={hasOlderHistory}
          />,
        ),
      );
    }
    render('session');
    expect(container!.querySelector('summary')?.textContent).toContain(
      'Analysis history',
    );
    expect(container!.querySelector('code')?.textContent).toBe('select 1');
    act(() => container!.querySelector('summary')!.click());
    act(() =>
      container!
        .querySelector<HTMLButtonElement>('button[aria-label^="Jump"]')!
        .click(),
    );
    expect(container!.querySelector('details')?.open).toBe(false);
    act(() => container!.querySelector('summary')!.click());
    render('session', false, { workspaceCwd: '/other' });
    expect(container!.querySelector('details')?.open).toBe(false);
    render('session', false, { catchingUp: true });
    expect(container!.querySelector('summary')).toBeNull();
    render('session', false, { mcpAppSessionId: 'other' });
    expect(container!.querySelector('summary')).toBeNull();
    render('other');
    expect(container!.querySelector('summary')).toBeNull();
    render('session', true);
    expect(container!.querySelector('summary')).toBeNull();
    expect(legacyLoad).not.toHaveBeenCalled();
    expect(getTranscriptPage).not.toHaveBeenCalled();
  });

  it('centers navigation for approval footers without treating them as tool approvals', async () => {
    const { props } = await setup(true, false, 6);
    for (const approvalOverlayActive of [false, true, false]) {
      act(() =>
        root!.render(
          <TranscriptViewport
            {...props}
            isResponding={false}
            approvalOverlayActive={approvalOverlayActive}
          />,
        ),
      );
      expect(
        container!.querySelector('[data-history-viewport]')?.classList,
      ).toContain(approvalOverlayActive ? 'static' : 'relative');
      expect(observed.deletionArgs[1]).toBe(false);
      expect(observed.props!.pendingApproval).toBeNull();
    }
  });

  it('hides deletion and marks it unavailable on a frozen history page', async () => {
    observed.deletion = {
      active: true,
      busy: false,
      disabled: false,
      selected: new Set(['local']),
      allowed: new Set(['local']),
      groupByMessage: new Map(),
      confirming: false,
      canDelete: () => true,
      start: vi.fn(),
      toggle: vi.fn(),
      cancel: vi.fn(),
      setConfirming: vi.fn(),
      submit: vi.fn(),
    };
    const { click } = await setup();
    expect(
      container!.querySelector('[data-web-shell-message-deletion]'),
    ).not.toBeNull();
    await click('history.openEarlier');
    expect(observed.props!.deletion).toBeUndefined();
    expect(
      container!.querySelector('[data-web-shell-message-deletion]'),
    ).toBeNull();
    expect(observed.deletionArgs[2]).toBe(true);
  });

  it('passes the historical record UUID from its own page to the tool calls handler', async () => {
    const { props, click } = await setup();
    const onOpen = vi.fn();
    act(() =>
      root!.render(
        <TurnCallsProvider onOpen={onOpen}>
          <TranscriptViewport {...props} />
        </TurnCallsProvider>,
      ),
    );
    await click('history.openEarlier');
    const historicalUser = observed.props!.messages.find(
      (message) => message.role === 'user',
    )!;
    expect(historicalUser.sourceBlockIds?.[0]).not.toBe('old');
    act(() =>
      [...container!.querySelectorAll('button')]
        .find((button) => button.textContent === 'Open calls')!
        .click(),
    );
    expect(onOpen).toHaveBeenCalledWith(
      historicalUser.sourceBlockIds![0],
      'old',
    );
  });
  it('keeps an open search and its query when the navigation host changes', async () => {
    const { store, props, ref } = await setup(true, false, 4);
    const renderSearch = (hidden = false, sessionKey = 'session') =>
      act(async () =>
        root!.render(
          <ConversationSearch
            key={sessionKey}
            threshold={0}
            messageListRef={ref}
          >
            {(trigger) => (
              <TranscriptViewport
                {...props}
                ref={ref}
                hideSessionTimeline={hidden}
                timelineAction={trigger}
              />
            )}
          </ConversationSearch>,
        ),
      );
    await renderSearch();
    const trigger = container!.querySelector<HTMLButtonElement>(
      'button[data-turn-outline-trigger]',
    )!;
    expect(trigger).not.toBeNull();
    await act(async () => trigger.click());
    const input = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'typed query');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('typed query');
    await act(async () =>
      store.configure({ sessionId: 'session', supported: false }),
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('typed query');
    expect(document.activeElement).not.toBe(document.body);
    await renderSearch(true);
    expect(
      container!.querySelector('button[aria-label="chat.searchConversation"]'),
    ).toBeNull();
    expect(
      container!.querySelector('button[aria-label="chat.searchAndOutline"]'),
    ).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('typed query');
    expect(document.activeElement).not.toBe(document.body);
    await renderSearch(false, 'other-session');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('mounts the single narrow search-and-outline button in the header without reserving a row or duplicating search', async () => {
    const { props, ref } = await setup();
    const slot = document.createElement('div');
    const renderWithSlot = (headerSlot: HTMLElement | null) =>
      act(async () =>
        root!.render(
          <TurnOutlineSlot.Provider value={headerSlot}>
            <ConversationSearch threshold={0} messageListRef={ref}>
              {(trigger) => (
                <TranscriptViewport
                  {...props}
                  ref={ref}
                  timelineAction={trigger}
                />
              )}
            </ConversationSearch>
          </TurnOutlineSlot.Provider>,
        ),
      );
    await renderWithSlot(slot);
    expect(slot.querySelectorAll('[data-turn-outline-trigger]')).toHaveLength(
      1,
    );
    expect(
      container!.querySelectorAll('[data-turn-outline-trigger]'),
    ).toHaveLength(0);
    expect(
      container!.querySelector('[data-history-viewport]')!.classList,
    ).not.toContain('pt-9');
    await renderWithSlot(null);
    expect(slot.childElementCount).toBe(0);
    expect(
      container!.querySelectorAll('[data-turn-outline-trigger]'),
    ).toHaveLength(1);
    expect(
      container!.querySelector('[data-history-viewport]')!.classList,
    ).toContain('pt-9');
  });

  it('reads the centered turn before the rail updates and jumps through the viewport ref', async () => {
    const { store, ref, props, getTranscriptPage } = await setup();
    act(() => {
      store.observeLiveBlocks([
        {
          id: 'live',
          kind: 'user',
          text: 'live',
          sourceRecordIds: ['turn-2'],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        },
      ]);
      root!.render(
        <TranscriptViewport
          {...props}
          messages={[{ ...live[0], sourceBlockIds: ['live'] }]}
          ref={ref}
        />,
      );
    });
    const list = container!.querySelector('[data-web-shell-message-list]')!;
    const row = list.querySelector('[data-source-block-ids="live"]')!;
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 300, 200),
    );
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 80, 300, 40),
    );
    expect(ref.current?.getCurrentTurnOrdinal?.()).toBe(2);
    await act(async () => ref.current?.scrollToTurnOrdinal?.(0));
    expect(getTranscriptPage).toHaveBeenCalledOnce();
    expect(store.getSnapshot().selected?.ordinal).toBe(0);
  });

  it.each([0, 3, 4])(
    'requires at least four indexed turns (count=%i)',
    async (count) => {
      await setup(true, false, count);
      expect(
        container!.querySelector('[data-global-turn-navigation]') !== null,
      ).toBe(count >= 4);
    },
  );
  it('does not undo a wheel scroll that lands after a newer page commits', async () => {
    const { client, click, getTranscriptPage } = await setup();
    getTranscriptPage.mockResolvedValueOnce({
      v: 1,
      sessionId: 'session',
      events: [],
      targetRecordId: 'old',
      hasOlder: false,
      hasMore: true,
      nextCursor: 'next',
    });
    await click('history.openEarlier');
    client.materializeTranscriptEvents = () => ({
      blocks: [
        {
          id: 'next',
          kind: 'user',
          text: 'next',
          sourceRecordIds: ['next'],
          createdAt: 2,
          updatedAt: 2,
          clientReceivedAt: 2,
        },
      ],
      nextBlockOrdinal: 3,
      encounteredRecordIds: ['next'],
    });
    const list = container!.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    Object.defineProperties(list, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 1200 },
    });
    list.scrollTop = 500;
    const first = list.querySelector<HTMLElement>('[data-source-block-ids]')!;
    vi.spyOn(first, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 500 - list.scrollTop, 400, 300),
    );
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      frames.push(cb),
    );
    await click('history.loadNewer');
    expect(list.querySelectorAll('[data-source-block-ids]')).toHaveLength(2);
    expect(frames.length).toBeGreaterThan(0);
    list.scrollTop += 80;
    act(() => {
      list.dispatchEvent(new Event('scroll'));
      for (const cb of frames.splice(0)) cb(0);
    });
    expect(list.scrollTop).toBe(580);
  });

  it('pins the visible child of an expanded cross-page tool group', async () => {
    const { store, client, click, getTranscriptPage } = await setup();
    let toolId = 'newer-tool';
    client.materializeTranscriptEvents = () => ({
      blocks: [
        {
          id: toolId,
          kind: 'tool',
          toolCallId: toolId,
          toolName: 'read_file',
          status: 'completed',
          sourceRecordIds: [toolId],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        },
        ...(toolId === 'newer-tool'
          ? [
              {
                id: 'old',
                kind: 'user' as const,
                text: 'old',
                sourceRecordIds: ['old'],
                createdAt: 1,
                updatedAt: 1,
                clientReceivedAt: 1,
              },
            ]
          : []),
      ],
      nextBlockOrdinal: 2,
      encounteredRecordIds: ['old', toolId],
    });
    getTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'session',
      events: [],
      targetRecordId: 'old',
      hasOlder: true,
      hasMore: true,
      nextCursor: 'older',
    });
    await click('history.openEarlier');
    const newerPage = [...store.getViewportSnapshot().pages.keys()][0];
    toolId = 'older-tool';
    getTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'session',
      events: [],
      targetRecordId: 'old',
      hasOlder: true,
      hasMore: false,
    });
    const list = container!.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    Object.defineProperty(list, 'clientHeight', { value: 100 });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        const callId = this.dataset.transcriptToolCallId;
        const top =
          this.dataset.sourceBlockIds === 'old'
            ? -500
            : this.hasAttribute('data-source-block-ids')
              ? -200
              : callId === 'older-tool'
                ? -200
                : callId === 'newer-tool'
                  ? -10
                  : 0;
        const height = callId ? 100 : 300;
        return {
          top,
          bottom: top + height,
          height,
          width: 100,
          left: 0,
          right: 100,
          x: 0,
          y: top,
          toJSON: () => ({}),
        };
      },
    );
    await click('history.loadEarlier');
    expect(store.getViewportSnapshot().ranges[0]?.pageIds).toHaveLength(2);
    const pin = vi.spyOn(store, 'setViewportAnchor');
    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(pin).toHaveBeenLastCalledWith(expect.any(String), newerPage);
  });
  it('switches only visible rows, disables historical mutations and returns live through the forwarded handle', async () => {
    const { props, ref, click } = await setup();
    expect(observed.props?.messages).toBe(live);
    expect(observed.props?.sourceEntries).toBe(props.sourceEntries);
    expect(observed.props?.sourceSessionId).toBe('session');
    expect(observed.props?.onSourceOpen).toBe(props.onSourceOpen);
    await click('history.openEarlier');
    expect(
      container
        ?.querySelector('[data-history-viewport]')
        ?.getAttribute('data-history-viewport'),
    ).toBe('historical');
    expect(observed.props).toMatchObject({
      frozenViewport: true,
      pendingApproval: null,
      isResponding: false,
      transcriptReloadPaused: true,
    });
    expect(observed.props?.onEditUserMessage).toBeUndefined();
    expect(observed.props?.onBranchSession).toBeUndefined();
    expect(observed.props?.onRetryClick).toBeUndefined();
    expect(observed.props?.onReloadTranscript).toBeUndefined();
    expect(observed.props?.sourceEntries).toBeUndefined();
    expect(observed.props?.sourceSessionId).toBeUndefined();
    expect(observed.props?.hookStatisticsSessionId).toBe('session');
    expect(observed.props?.onSourceOpen).toBeUndefined();
    expect(observed.props?.userShellActions).toBeUndefined();
    const historical = observed.props?.messages;
    const nextLive: Message[] = [
      ...live,
      { id: 'new-live', role: 'assistant', content: 'new', timestamp: 2 },
    ];
    act(() =>
      root!.render(
        <TranscriptViewport {...props} messages={nextLive} ref={ref} />,
      ),
    );
    expect(observed.props?.messages).toBe(historical);
    act(() => ref.current?.scrollToBottom());
    expect(observed.props?.messages).toBe(nextLive);
    expect(observed.props?.onEditUserMessage).toBe(props.onEditUserMessage);
    expect(observed.props?.sourceEntries).toBe(props.sourceEntries);
    expect(observed.props?.sourceSessionId).toBe('session');
    expect(observed.props?.onSourceOpen).toBe(props.onSourceOpen);
    expect(observed.props?.userShellActions).toBe(props.userShellActions);
  });

  it('preserves the original loader with turn navigation enabled', async () => {
    const { legacyLoad } = await setup();
    expect(observed.props?.onLoadOlderHistory).toBe(legacyLoad);
    expect(observed.props?.hasOlderHistory).toBe(true);
    expect(container!.textContent).not.toContain('history.snapshotView');
  });

  it('preserves the unsupported-daemon loader', async () => {
    const { legacyLoad } = await setup(false);
    expect(observed.props?.onLoadOlderHistory).toBe(legacyLoad);
    expect(observed.props?.hasOlderHistory).toBe(true);
  });

  it('preserves cursor-only pagination even with the navigation capability', async () => {
    const { legacyLoad } = await setup(true, true);
    expect(observed.props?.onLoadOlderHistory).toBe(legacyLoad);
    expect(observed.props?.hasOlderHistory).toBe(true);
  });

  it('invalidates a pending entry when a local send returns to live', async () => {
    const { store, ref, getTranscriptPage, click } = await setup();
    let resolve!: (page: DaemonSessionTranscriptPage) => void;
    getTranscriptPage.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await click('history.openEarlier');
    act(() => ref.current?.scrollToBottom());
    await act(async () => {
      resolve({ v: 1, sessionId: 'session', events: [], hasMore: false });
    });
    expect(store.getViewportSnapshot().pages.size).toBe(0);
    expect(observed.props?.messages).toBe(live);
  });

  it('degrades to live MessageList without daemon hooks when no DaemonSessionProvider is mounted', () => {
    observed.store = undefined;
    const ref = createRef<MessageListHandle>();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <TranscriptViewport
          ref={ref}
          sessionViewportComponent={DaemonTranscriptViewport}
          messages={live}
          sourceSessionId="managed-1"
          pendingApproval={null}
          sessionKey="managed-1"
          loadingTranscript={false}
          isResponding={false}
          hasOlderHistory
          onLoadOlderHistory={vi.fn()}
        />,
      ),
    );
    expect(
      container.querySelector('[data-history-viewport="live"]'),
    ).not.toBeNull();
    expect(observed.optionalHistoryCalls).toBeGreaterThan(0);
    expect(observed.requiredHistoryCalls).toBe(0);
    expect(observed.deletionCalls).toBe(0);
    expect(observed.props?.messages).toBe(live);
    expect(observed.props?.deletion).toBeUndefined();
    expect(observed.props?.hookStatisticsSessionId).toBe('managed-1');
    expect(observed.props?.mcpAppSessionId).toBe('managed-1');
    expect(ref.current?.scrollToMessage('any')).toBe(true);
  });

  it('skips daemon navigation and deletion entirely when sessionViewportEnabled is false even with an active store', async () => {
    const store = createDaemonTurnNavigationStore({
      captureLiveBoundary: () => ({
        beforeRecordId: 'live',
        reachable: true,
        isCurrent: () => true,
      }),
    });
    const client: DaemonTurnNavigationClient = {
      owner: {},
      getTurnIndexPage: vi.fn().mockResolvedValue({
        v: 1,
        sessionId: 'daemon-session',
        snapshot: 'snap',
        totalTurns: 5,
        start: 0,
        turns: Array.from({ length: 5 }, (_, ordinal) => ({
          ordinal,
          turnId: `turn-${ordinal}`,
          kind: 'prompt' as const,
          label: `turn ${ordinal}`,
        })),
      }),
      getTranscriptPage: vi.fn(),
      materializeTranscriptEvents: () => ({
        blocks: [],
        nextBlockOrdinal: 1,
        encounteredRecordIds: [],
      }),
    };
    store.configure({ sessionId: 'daemon-session', supported: true, client });
    await vi.waitFor(() =>
      expect(store.getSnapshot().mode).not.toBe('loading'),
    );
    observed.store = store;
    const ref = createRef<MessageListHandle>();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <TranscriptViewport
          ref={ref}
          sessionViewportEnabled={false}
          sessionViewportComponent={DaemonTranscriptViewport}
          messages={live}
          pendingApproval={null}
          sessionKey="managed-in-full-shell"
          loadingTranscript={false}
          isResponding={false}
        />,
      ),
    );
    expect(
      container.querySelector('[data-history-viewport="live"]'),
    ).not.toBeNull();
    expect(observed.optionalHistoryCalls).toBe(0);
    expect(observed.requiredHistoryCalls).toBe(0);
    expect(observed.deletionCalls).toBe(0);
    expect(observed.props?.messages).toBe(live);
    expect(observed.props?.deletion).toBeUndefined();
    expect(ref.current?.scrollToMessage('any')).toBe(true);
  });

  it('renders live MessageList without daemon hooks when sessionViewportComponent is omitted and warns in dev when enabled', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ref = createRef<MessageListHandle>();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    try {
      act(() =>
        root!.render(
          <TranscriptViewport
            ref={ref}
            sessionViewportEnabled={false}
            messages={live}
            sourceSessionId="managed-only"
            pendingApproval={null}
            sessionKey="managed-only"
            loadingTranscript={false}
            isResponding={false}
          />,
        ),
      );
      expect(warnSpy).not.toHaveBeenCalled();

      act(() =>
        root!.render(
          <TranscriptViewport
            ref={ref}
            messages={live}
            sourceSessionId="managed-only"
            pendingApproval={null}
            sessionKey="managed-only"
            loadingTranscript={false}
            isResponding={false}
          />,
        ),
      );
      expect(
        container.querySelector('[data-history-viewport="live"]'),
      ).not.toBeNull();
      expect(observed.optionalHistoryCalls).toBe(0);
      expect(observed.requiredHistoryCalls).toBe(0);
      expect(observed.deletionCalls).toBe(0);
      expect(observed.props?.messages).toBe(live);
      expect(observed.props?.hookStatisticsSessionId).toBe('managed-only');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'sessionViewportEnabled without sessionViewportComponent',
        ),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
