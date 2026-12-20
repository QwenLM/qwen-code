// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionTranscriptPage,
  DaemonSessionTurnIndexPage,
} from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import { I18nProvider } from '../i18n';
import {
  getReadAloudSnapshot,
  readAloudPlaybackId,
  resetReadAloudControllerForTest,
  toggleReadAloud,
} from '../read-aloud/read-aloud-controller';
import {
  createDaemonTurnNavigationStore,
  type DaemonHistoryNavigationStore,
  type DaemonTurnNavigationClient,
} from '../daemon/session/turn-navigation-store';
import type { MessageListHandle } from './MessageList';

vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: () => undefined,
}));

const observed = vi.hoisted(() => ({
  store: undefined as DaemonHistoryNavigationStore | undefined,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonConnection: () => ({ sessionId: 'session' }),
  useDaemonHistoryNavigationStore: () => observed.store,
  useOptionalDaemonHistoryNavigationStore: () => observed.store,
}));
vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return { CompactModeContext: createContext(false) };
});
vi.mock('./MessageItem', () => ({
  MessageItem: ({
    message,
    sessionKey,
  }: {
    message: Message;
    sessionKey?: string;
  }) => (
    <div data-message-id={message.id} data-session-key={sessionKey}>
      {message.id}
    </div>
  ),
}));
vi.mock('./messages/ToolApproval', () => ({ ToolApproval: () => null }));
vi.mock('./messages/AskUserQuestion', () => ({ AskUserQuestion: () => null }));
const { TranscriptViewport } = await import('./TranscriptViewport');
const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');

let root: Root | undefined;
let container: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  Object.defineProperty(window, 'SpeechSynthesisUtterance', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  resetReadAloudControllerForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const head: DaemonSessionTurnIndexPage = {
  v: 1,
  sessionId: 'session',
  snapshot: 'snapshot',
  totalTurns: 4,
  start: 0,
  turns: Array.from({ length: 4 }, (_, ordinal) => ({
    ordinal,
    turnId: ordinal === 0 ? 'old' : `turn-${ordinal}`,
    kind: 'prompt' as const,
    label: 'old',
  })),
};
const page: DaemonSessionTranscriptPage = {
  v: 1,
  sessionId: 'session',
  events: [],
  targetRecordId: 'old',
  hasMore: false,
};

async function setup() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const settle = () =>
    act(() => {
      for (let round = 0; frames.size && round < 20; round++) {
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach((callback) => callback(round));
      }
    });
  const positions = new WeakMap<HTMLElement, number>();
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(
    function (this: HTMLElement) {
      return positions.get(this) ?? 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(
    function (this: HTMLElement, value: number) {
      positions.set(this, Math.max(0, Math.min(value, 400)));
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const list = this.closest<HTMLElement>('[data-web-shell-message-list]');
      const rows = list
        ? [...list.querySelectorAll('[data-message-row-key]')]
        : [];
      const index = rows.indexOf(this);
      const top = index < 0 ? 0 : index * 100 - list!.scrollTop;
      return {
        top,
        bottom: top + 100,
        height: 100,
        left: 0,
        right: 800,
        width: 800,
        x: 0,
        y: top,
        toJSON: () => ({}),
      };
    },
  );
  const getTranscriptPage = vi
    .fn<DaemonTurnNavigationClient['getTranscriptPage']>()
    .mockResolvedValue(page);
  const getTurnIndexPage = vi
    .fn<DaemonTurnNavigationClient['getTurnIndexPage']>()
    .mockResolvedValue(head);
  const client: DaemonTurnNavigationClient = {
    owner: {},
    getTranscriptPage,
    getTurnIndexPage,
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
  let boundaryGeneration = 0;
  const store = createDaemonTurnNavigationStore({
    captureLiveBoundary: () => {
      const captured = boundaryGeneration;
      return {
        beforeRecordId: `live-${captured}`,
        reachable: true,
        isCurrent: () => captured === boundaryGeneration,
      };
    },
  });
  store.configure({ sessionId: 'session', supported: true, client });
  await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
  observed.store = store;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ref = createRef<MessageListHandle>();
  const live: Message[] = Array.from({ length: 5 }, (_, index) => ({
    id: `live-${index}`,
    role: 'assistant' as const,
    content: `live ${index}`,
    timestamp: index,
    sourceBlockIds: [`live-${index}`],
  }));
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <TranscriptViewport
          sessionViewportComponent={DaemonTranscriptViewport}
          messages={live}
          pendingApproval={null}
          isResponding={false}
          ref={ref}
        />
      </I18nProvider>,
    ),
  );
  settle();
  const list = () =>
    container!.querySelector<HTMLElement>('[data-web-shell-message-list]')!;
  const mode = () =>
    container!.querySelector<HTMLElement>('[data-history-viewport]')!.dataset
      .historyViewport;
  const openButton = () =>
    [...container!.querySelectorAll('button')].find((button) =>
      button.hasAttribute('data-turn-ordinal'),
    )!;
  const open = async () => {
    await act(async () => {
      openButton().click();
    });
  };
  const pauseReading = () => {
    act(() => {
      list().scrollTop = 100;
      list().dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: -20 }),
      );
      list().dispatchEvent(new Event('scroll'));
    });
    settle();
    expect(list().scrollTop).toBe(100);
  };
  return {
    store,
    client,
    ref,
    list,
    mode,
    open,
    openButton,
    settle,
    pauseReading,
    getTranscriptPage,
    getTurnIndexPage,
    invalidateBoundary: () => {
      boundaryGeneration++;
    },
  };
}

describe('TranscriptViewport pending first entry', () => {
  it.each(['owner', 'session'] as const)(
    'silently retires a pending entry when the %s changes',
    async (change) => {
      const { store, client, mode, open, getTranscriptPage, settle } =
        await setup();
      const request = deferred<DaemonSessionTranscriptPage>();
      getTranscriptPage.mockReturnValue(request.promise);
      await open();
      const revision = store.getViewportSnapshot().revision;
      const sessionId = change === 'session' ? 'next-session' : 'session';
      await act(async () => {
        store.configure({
          sessionId,
          supported: true,
          client: {
            ...client,
            owner: {},
            getTurnIndexPage: async () => ({ ...head, sessionId }),
          },
        });
        request.resolve(page);
      });
      settle();
      expect(store.getViewportSnapshot().revision).toBeGreaterThan(revision);
      expect(mode()).toBe('live');
      expect(store.getViewportSnapshot().pages.size).toBe(0);
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      expect(container!.querySelector('[role="status"]')).toBeNull();
    },
  );

  it('scrolls the real live MessageList when no history entry is pending', async () => {
    const { ref, list, pauseReading, settle } = await setup();
    pauseReading();
    act(() => ref.current!.scrollToBottom('auto'));
    settle();
    expect(list().scrollTop).toBe(400);
  });

  it('cancels a pending entry and still scrolls the real live MessageList', async () => {
    const {
      ref,
      store,
      list,
      mode,
      open,
      pauseReading,
      getTranscriptPage,
      settle,
    } = await setup();
    pauseReading();
    const request = deferred<DaemonSessionTranscriptPage>();
    getTranscriptPage.mockReturnValue(request.promise);
    await open();
    expect(mode()).toBe('live');
    expect(container!.querySelector('[role="status"]')?.textContent).toBe(
      'Loading earlier messages…',
    );
    expect(list().scrollTop).toBe(100);
    act(() => ref.current!.scrollToBottom('auto'));
    settle();
    const afterHandle = list().scrollTop;
    await act(async () => request.resolve(page));
    settle();
    expect(mode()).toBe('live');
    expect(store.getViewportSnapshot().pages.size).toBe(0);
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(container!.querySelector('[role="status"]')).toBeNull();
    expect(afterHandle).toBe(400);
    expect(list().scrollTop).toBe(400);
  });

  it('clears pending search navigation when its dialog request is cancelled', async () => {
    const { ref, store, mode, getTranscriptPage, settle } = await setup();
    const request = deferred<DaemonSessionTranscriptPage>();
    getTranscriptPage.mockReturnValue(request.promise);
    let current = true;
    let navigation: Promise<boolean | 'cancelled'> | undefined;
    await act(async () => {
      navigation = ref.current!.scrollToSearchHit!(
        {
          sessionId: 'session',
          snapshot: 'snapshot',
          revision: store.getViewportSnapshot().revision,
          recordId: 'old',
          turnId: 'old',
          turnOrdinal: 0,
          role: 'user',
          snippet: 'old',
          matchStart: 0,
          matchEnd: 3,
        },
        () => current,
      );
    });
    expect(container!.querySelector('[role="status"]')).not.toBeNull();
    current = false;
    await act(async () => {
      request.resolve(page);
      await navigation;
    });
    settle();
    expect(await navigation).toBe('cancelled');
    expect(mode()).toBe('live');
    expect(container!.querySelector('[role="status"]')).toBeNull();
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  it('cancels a distant selection when the user scrolls before it resolves', async () => {
    const { store, mode, open, list, getTranscriptPage, settle } =
      await setup();
    const request = deferred<DaemonSessionTranscriptPage>();
    getTranscriptPage.mockReturnValue(request.promise);
    await open();
    act(() =>
      list().dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: -10 }),
      ),
    );
    await act(async () => request.resolve(page));
    settle();
    expect(mode()).toBe('live');
    expect(store.getViewportSnapshot().pages.size).toBe(0);
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  it('retains live content after a failed selection and retries from the rail', async () => {
    const { mode, open, getTranscriptPage, settle } = await setup();
    getTranscriptPage.mockRejectedValueOnce(new Error('offline'));
    await open();
    settle();
    expect(mode()).toBe('live');
    expect(container!.querySelector('[role="alert"]')).not.toBeNull();
    await open();
    settle();
    expect(mode()).toBe('historical');
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(['cancel', 'admit'] as const)(
    'keeps a valid pending entry %s outcome distinct from stale boundary failure',
    async (outcome) => {
      const { ref, store, mode, open, getTranscriptPage, settle } =
        await setup();
      const request = deferred<DaemonSessionTranscriptPage>();
      getTranscriptPage.mockReturnValue(request.promise);
      await open();
      expect(container!.querySelector('[role="status"]')).not.toBeNull();
      if (outcome === 'cancel') act(() => ref.current!.scrollToBottom('auto'));
      await act(async () => request.resolve(page));
      settle();
      expect(mode()).toBe(outcome === 'cancel' ? 'live' : 'historical');
      expect(store.getViewportSnapshot().pages.size).toBe(
        outcome === 'cancel' ? 0 : 1,
      );
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      expect(container!.querySelector('[role="status"]')).toBeNull();
    },
  );
});

it('preserves the historical reading position when a distant search is cancelled', async () => {
  const { ref, store, client, mode, open, getTranscriptPage, settle } =
    await setup();
  await open();
  settle();
  expect(mode()).toBe('historical');
  const originalRange = store.getViewportSnapshot().ranges[0]!;
  const request = deferred<DaemonSessionTranscriptPage>();
  client.materializeTranscriptEvents = (events, nextOrdinal, excluded) => {
    const ids = events.map(
      (event) => (event.data as { recordId: string }).recordId,
    );
    return {
      blocks: ids
        .filter((id) => !excluded.has(id))
        .map((id) => ({
          id,
          kind: id === 'turn-1' ? ('user' as const) : ('assistant' as const),
          text: id,
          sourceRecordIds: [id],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        })),
      nextBlockOrdinal: nextOrdinal + ids.length,
      encounteredRecordIds: ids,
    };
  };
  const searchPage = (index: number): DaemonSessionTranscriptPage => ({
    v: 1,
    sessionId: 'session',
    targetRecordId: 'turn-1',
    events: [
      {
        v: 1,
        type: 'test',
        data: { recordId: index === 0 ? 'turn-1' : `assistant-${index}` },
      },
    ],
    hasMore: index < 6,
    ...(index < 6 ? { nextCursor: String(index + 1) } : {}),
  });
  getTranscriptPage.mockImplementation(async (options) => {
    const index = options.cursor ? Number(options.cursor) : 0;
    return index === 6 ? request.promise : searchPage(index);
  });
  let current = true;
  let navigation: Promise<boolean | 'cancelled'> | undefined;
  await act(async () => {
    navigation = ref.current!.scrollToSearchHit!(
      {
        sessionId: 'session',
        snapshot: 'snapshot',
        revision: store.getViewportSnapshot().revision,
        recordId: 'assistant-6',
        turnId: 'turn-1',
        turnOrdinal: 1,
        role: 'assistant',
        snippet: 'target',
        matchStart: 0,
        matchEnd: 6,
      },
      () => current,
    );
  });
  await vi.waitFor(() =>
    expect(getTranscriptPage).toHaveBeenCalledWith({ cursor: '6', limit: 200 }),
  );
  current = false;
  await act(async () => {
    request.resolve(searchPage(6));
    await navigation;
  });
  settle();
  expect(await navigation).toBe('cancelled');
  expect
    .soft(
      store
        .getViewportSnapshot()
        .ranges.some((range) => range.id === originalRange.id),
    )
    .toBe(true);
  expect(mode()).toBe('historical');
});

it.each(['complete', 'cancel'] as const)(
  'handles a distant search %s when the pinned historical range fills the five-page budget',
  async (finish) => {
    const { ref, store, client, mode, open, getTranscriptPage, settle } =
      await setup();
    client.materializeTranscriptEvents = (events, nextOrdinal, excluded) => {
      const ids = events.map(
        (event) => (event.data as { recordId: string }).recordId,
      );
      return {
        blocks: ids
          .filter((id) => !excluded.has(id))
          .map((id) => ({
            id,
            kind:
              id === 'old' || id === 'turn-1'
                ? ('user' as const)
                : ('assistant' as const),
            text: id,
            sourceRecordIds: [id],
            createdAt: 1,
            updatedAt: 1,
            clientReceivedAt: 1,
          })),
        nextBlockOrdinal: nextOrdinal + ids.length,
        encounteredRecordIds: ids,
      };
    };
    let distantReads = 0;
    const fallback = deferred<DaemonSessionTranscriptPage>();
    let fallbackPage: DaemonSessionTranscriptPage | undefined;
    getTranscriptPage.mockImplementation(async (options) => {
      const distant = options.atRecordId === 'turn-1';
      const index = options.cursor ? Number(options.cursor) : 0;
      const recordId = distant
        ? 'turn-1'
        : index === 0
          ? 'old'
          : `reading-${index}`;
      const response: DaemonSessionTranscriptPage = {
        v: 1,
        sessionId: 'session',
        targetRecordId: distant ? 'turn-1' : 'old',
        events: [{ v: 1, type: 'test', data: { recordId } }],
        hasMore: !distant,
        ...(!distant ? { nextCursor: String(index + 1) } : {}),
      };
      if (distant && ++distantReads === 2 && finish === 'cancel') {
        fallbackPage = response;
        return fallback.promise;
      }
      return response;
    });
    await open();
    settle();
    const originalRangeId = store.getViewportSnapshot().ranges[0]!.id;
    for (let index = 0; index < 4; index++) {
      await act(async () => store.loadNewer(originalRangeId));
    }
    expect(store.getViewportSnapshot().pages.size).toBe(5);
    expect(
      store
        .getViewportSnapshot()
        .ranges.find((range) => range.id === originalRangeId)?.pageIds,
    ).toHaveLength(5);
    let current = true;
    let navigation: Promise<boolean | 'cancelled'> | undefined;
    await act(async () => {
      navigation = ref.current!.scrollToSearchHit!(
        {
          sessionId: 'session',
          snapshot: 'snapshot',
          revision: store.getViewportSnapshot().revision,
          recordId: 'turn-1',
          turnId: 'turn-1',
          turnOrdinal: 1,
          role: 'user',
          snippet: 'target',
          matchStart: 0,
          matchEnd: 6,
        },
        () => current,
      );
    });
    if (finish === 'cancel') {
      await vi.waitFor(() => expect(fallbackPage).toBeDefined());
      current = false;
      await act(async () => {
        fallback.resolve(fallbackPage!);
        await navigation;
      });
    } else {
      await act(async () => {
        await navigation;
      });
    }
    settle();
    expect(await navigation).toBe(finish === 'complete' ? true : 'cancelled');
    expect(mode()).toBe('historical');
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    if (finish === 'complete') {
      expect(
        container!.querySelector('[data-web-shell-message-list]')?.textContent,
      ).toContain('turn-1');
    } else {
      expect(
        store
          .getViewportSnapshot()
          .ranges.find((range) => range.id === originalRangeId)?.pageIds,
      ).toHaveLength(5);
      expect(
        container!.querySelector('[data-web-shell-message-list]')?.textContent,
      ).toContain('old');
    }
  },
);

it('returns cancelled when scrolling supersedes an in-flight search navigation', async () => {
  const { ref, store, mode, list, getTranscriptPage, settle } = await setup();
  const request = deferred<DaemonSessionTranscriptPage>();
  getTranscriptPage.mockReturnValue(request.promise);
  let navigation: Promise<boolean | 'cancelled'> | undefined;
  await act(async () => {
    navigation = ref.current!.scrollToSearchHit!(
      {
        sessionId: 'session',
        snapshot: 'snapshot',
        revision: store.getViewportSnapshot().revision,
        recordId: 'old',
        turnId: 'old',
        turnOrdinal: 0,
        role: 'user',
        snippet: 'old',
        matchStart: 0,
        matchEnd: 3,
      },
      () => true,
    );
  });
  act(() =>
    list().dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, deltaY: -10 }),
    ),
  );
  await act(async () => {
    request.resolve(page);
    await navigation;
  });
  settle();
  expect(await navigation).toBe('cancelled');
  expect(mode()).toBe('live');
  expect(store.getSnapshot().selected?.status).not.toBe('loading');
  expect(container!.querySelector('[role="alert"]')).toBeNull();
});

it('tears down playback started on a historical message when returning to live', async () => {
  const cancel = vi.fn();
  const speak = vi.fn(function (this: unknown) {
    synth.speaking = true;
  });
  const synth = {
    speaking: false,
    pending: false,
    paused: false,
    getVoices: () => [
      {
        voiceURI: 'local-en',
        name: 'Samantha',
        lang: 'en-US',
        localService: true,
        default: true,
      },
    ],
    speak,
    cancel,
    pause: vi.fn(),
    resume: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  class MockUtterance {
    text: string;
    lang = '';
    rate = 1;
    voice: SpeechSynthesisVoice | null = null;
    onend: (() => void) | null = null;
    onerror: ((event: SpeechSynthesisErrorEvent) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    writable: true,
    value: synth,
  });
  Object.defineProperty(window, 'SpeechSynthesisUtterance', {
    configurable: true,
    writable: true,
    value: MockUtterance,
  });
  resetReadAloudControllerForTest();
  const { ref, client, mode, open, settle } = await setup();
  client.materializeTranscriptEvents = (_events, nextBlockOrdinal) => ({
    blocks: [
      {
        id: 'old',
        kind: 'user',
        text: 'historical question',
        sourceRecordIds: ['old'],
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
      {
        id: 'old-reply',
        kind: 'assistant',
        text: 'historical answer',
        sourceRecordIds: ['old-reply'],
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      },
    ],
    nextBlockOrdinal: nextBlockOrdinal + 2,
    encounteredRecordIds: ['old', 'old-reply'],
  });

  await open();
  settle();
  expect(mode()).toBe('historical');
  const historyRows = [
    ...container!.querySelectorAll<HTMLElement>('[data-message-id]'),
  ];
  const historyRow = historyRows[historyRows.length - 1];
  const historyId = historyRow?.dataset.messageId;
  const historySessionKey = historyRow?.dataset.sessionKey;
  expect(historyId).toBeTruthy();
  expect(historySessionKey).toBeTruthy();
  // The rendered historical id is page-prefixed and disjoint from the live
  // messages passed to TranscriptViewport.
  expect(historyId).not.toMatch(/^live-/);

  const playbackId = readAloudPlaybackId(historySessionKey, historyId!);
  await act(async () => {
    await toggleReadAloud(playbackId, 'historical answer');
  });
  expect(speak).toHaveBeenCalledTimes(1);
  expect(getReadAloudSnapshot().activeId).toBe(playbackId);

  act(() => {
    ref.current!.scrollToBottom('auto');
  });
  settle();
  expect(mode()).toBe('live');
  expect(cancel).toHaveBeenCalled();
  expect(getReadAloudSnapshot().activeId).toBeNull();
});
