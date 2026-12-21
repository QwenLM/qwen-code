// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';

const observed = vi.hoisted(() => ({
  viewport: undefined as unknown,
}));

vi.mock('../i18n', () => ({
  useI18n: () => ({
    language: 'en',
    isRtl: false,
    t: (key: string) => key,
  }),
}));

vi.mock('./MessageList', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  const { useMessageBookmarkAction } = await import('./MessageBookmarkButton');
  function Row({ message }: { message: Message }) {
    const action = useMessageBookmarkAction(message, true);
    return <div data-message-id={message.id}>{action}</div>;
  }
  return {
    MessageList: forwardRef(function MessageListStub(
      props: { messages: Message[] },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        scrollToMessage: () => true,
        scrollToSearchHit: () => {},
        scrollToBottom: () => {},
      }));
      return (
        <div data-web-shell-message-list>
          {props.messages.map((message) => (
            <Row key={message.id} message={message} />
          ))}
        </div>
      );
    }),
  };
});

vi.mock('../hooks/useTranscriptViewport', () => ({
  useTranscriptViewport: () => observed.viewport,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonConnection: () => ({
    sessionId: 'session',
    localPrompt: undefined,
    backgroundTurn: undefined,
  }),
  useOptionalDaemonHistoryNavigationStore: () => ({}),
}));
vi.mock('../hooks/useChatNavigationVisible', () => ({
  useChatNavigationVisible: () => false,
}));
vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: () => undefined,
}));
vi.mock('./GlobalTurnNavigation', () => ({
  GlobalTurnNavigation: () => null,
}));
vi.mock('./TurnOutline', async () => {
  const { createContext } = await import('react');
  return { TurnOutlineSlot: createContext<HTMLElement | null>(null) };
});
vi.mock('./MessageDeletionToolbar', () => ({
  MessageDeletionToolbar: () => null,
}));
vi.mock('../turnCallsContext', () => ({
  TurnCallsProvider: ({ children }: { children: ReactNode }) => children,
  useOpenTurnCalls: () => undefined,
}));
vi.mock('./messages/ModAssistantMessage', () => ({
  ModRowsProvider: ({ children }: { children: ReactNode }) => children,
}));

const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  observed.viewport = undefined;
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function userMessage(
  id: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return {
    id,
    role: 'user',
    content,
    timestamp,
    ...extra,
  } as Message;
}

function createFixture({
  messages,
  locations = new Map(),
  turns = [],
  bookmarks = [],
}: {
  messages: Message[];
  locations?: Map<string, { blockId: string }>;
  turns?: Array<{
    ordinal: number;
    turnId: string;
    kind: 'prompt';
    label: string;
    promptId?: string;
  }>;
  bookmarks?: Array<{
    turnId: string;
    ordinal: number;
    label: string;
    createdAt: string;
  }>;
}) {
  const toggleBookmark = vi.fn().mockResolvedValue(true);
  const viewport = {
    historical: true,
    loading: false,
    returnToLive: vi.fn(),
    messages,
    viewKey: 'bookmarks-view',
    pin: vi.fn(),
    toolSources: new Set<string>(),
    selectSearchHit: vi.fn(),
    continueLive: vi.fn(),
    navigation: {
      mode: 'ready',
      effectiveTurnCount: turns.length,
      totalTurns: turns.length,
      indexPages: new Map([
        [
          0,
          {
            start: 0,
            end: turns.length,
            snapshot: 'snapshot',
            retainedBytes: 100,
            turns,
          },
        ],
      ]),
      locations,
      provisionalTurns: [],
      bookmarksSupported: true,
      bookmarks,
      selected: undefined,
    },
    blocks: [],
    target: undefined,
    error: undefined,
    retry: vi.fn(),
    load: vi.fn(),
    cancelSelection: vi.fn(),
    connected: false,
    range: undefined,
    canContinueLive: false,
    selectOrdinal: vi.fn(),
    store: { toggleBookmark },
  };
  return { viewport, toggleBookmark };
}

async function renderFixture(fixture: ReturnType<typeof createFixture>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  observed.viewport = fixture.viewport;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <DaemonTranscriptViewport
        messages={fixture.viewport.messages}
        pendingApproval={null}
      />,
    );
  });
  return container;
}

function toggleFor(target: HTMLElement, messageId: string) {
  return target.querySelector<HTMLButtonElement>(
    `[data-message-id="${messageId}"] [data-message-bookmark-toggle]`,
  );
}

describe('DaemonTranscriptViewport message bookmarks', () => {
  it('resolves turn ids from locations, prompt ids, then source record ids', async () => {
    const timestamp = Date.UTC(2026, 11, 10, 10, 15);
    const fixture = createFixture({
      messages: [
        userMessage('u-location', 'Location prompt', timestamp, {
          sourceBlockIds: ['block-1'],
          promptId: 'prompt-a',
          sourceRecordIds: ['rec-a'],
        }),
        userMessage('u-prompt', 'Prompt id prompt', timestamp + 60_000, {
          sourceBlockIds: ['block-missing'],
          promptId: 'prompt-2',
          sourceRecordIds: ['rec-b'],
        }),
        userMessage('u-fallback', 'Fallback prompt', timestamp + 120_000, {
          sourceBlockIds: ['block-none'],
          promptId: 'prompt-none',
          sourceRecordIds: ['rec-fallback'],
        }),
        {
          id: 'a-reply',
          role: 'assistant',
          content: 'Reply',
          timestamp: timestamp + 180_000,
        } as Message,
      ],
      locations: new Map([['turn-location', { blockId: 'block-1' }]]),
      turns: [
        {
          ordinal: 0,
          turnId: 'turn-location',
          kind: 'prompt',
          label: 'Location turn',
          promptId: 'prompt-a',
        },
        {
          ordinal: 2,
          turnId: 'turn-prompt',
          kind: 'prompt',
          label: 'Prompt turn',
          promptId: 'prompt-2',
        },
      ],
      bookmarks: [
        {
          turnId: 'turn-location',
          ordinal: 0,
          label: 'Location turn',
          createdAt: '2026-12-10T10:20:00.000Z',
        },
      ],
    });
    const view = await renderFixture(fixture);

    const locationToggle = toggleFor(view, 'u-location')!;
    expect(locationToggle.getAttribute('aria-pressed')).toBe('true');
    await act(async () => locationToggle.click());
    expect(fixture.toggleBookmark).toHaveBeenCalledWith('turn-location', {
      ordinal: 0,
      label: 'Location prompt',
      timestamp: '2026-12-10T10:15:00.000Z',
    });

    const promptToggle = toggleFor(view, 'u-prompt')!;
    expect(promptToggle.getAttribute('aria-pressed')).toBe('false');
    await act(async () => promptToggle.click());
    expect(fixture.toggleBookmark).toHaveBeenCalledWith('turn-prompt', {
      ordinal: 2,
      label: 'Prompt id prompt',
      timestamp: '2026-12-10T10:16:00.000Z',
    });

    const fallbackToggle = toggleFor(view, 'u-fallback')!;
    await act(async () => fallbackToggle.click());
    expect(fixture.toggleBookmark).toHaveBeenCalledWith('rec-fallback', {
      label: 'Fallback prompt',
      timestamp: '2026-12-10T10:17:00.000Z',
    });

    expect(toggleFor(view, 'a-reply')).toBeNull();
  });

  it('reports a failed bookmark toggle through a toast scoped to the button', async () => {
    const timestamp = Date.UTC(2026, 11, 10, 10, 15);
    const fixture = createFixture({
      messages: [
        userMessage('u-fail', 'Failed prompt', timestamp, {
          sourceBlockIds: ['block-1'],
        }),
      ],
      locations: new Map([['turn-fail', { blockId: 'block-1' }]]),
      turns: [
        {
          ordinal: 0,
          turnId: 'turn-fail',
          kind: 'prompt',
          label: 'Failed turn',
        },
      ],
    });
    fixture.toggleBookmark.mockRejectedValueOnce(new Error('network down'));
    const view = await renderFixture(fixture);
    const toggle = toggleFor(view, 'u-fail')!;

    const events: Array<{ detail: unknown; target: EventTarget | null }> = [];
    const onToast = (event: Event) => {
      events.push({
        detail: (event as CustomEvent<{ tone: string; message: string }>)
          .detail,
        target: event.target,
      });
    };
    window.addEventListener('qwen:toast-request', onToast);
    try {
      await act(async () => toggle.click());
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events).toEqual([
        {
          detail: { tone: 'error', message: 'timeline.bookmarkUpdateFailed' },
          target: toggle,
        },
      ]);
    } finally {
      window.removeEventListener('qwen:toast-request', onToast);
    }
  });
});
