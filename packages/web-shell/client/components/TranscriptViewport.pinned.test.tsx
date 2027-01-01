// @vitest-environment jsdom
import { act, forwardRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import type { MessageListHandle, MessageListProps } from './MessageList';

const observed = vi.hoisted(() => ({
  navigation: undefined as unknown,
  railVisible: false,
  railFollow: undefined as { current: number } | undefined,
  error: false,
  loading: undefined as boolean | undefined,
  observers: [] as unknown[],
  viewKey: 'live',
  rows: [] as Array<{
    id: string;
    key?: string;
    top: number;
    bottom: number;
  }>,
}));

vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: () => undefined,
}));
vi.mock('../hooks/useChatNavigationVisible', () => ({
  useChatNavigationVisible: () => observed.railVisible,
}));
vi.mock('../i18n', () => {
  const t = (key: string) => key;
  return { useI18n: () => ({ t }) };
});
// DaemonTranscriptViewport only renders the session variant (and with it the
// pinned prompt pill) when a history navigation store is in scope; provide
// one. The dispatcher routes via the sessionViewportComponent prop, injected
// in renderViewport below, so the live variant never sees the feature.
vi.mock('../daemon/session/DaemonSessionProvider', async () => {
  const { createDaemonTurnNavigationStore } = await import(
    '../daemon/session/turn-navigation-store'
  );
  const store = createDaemonTurnNavigationStore();
  return {
    useDaemonConnection: () => ({ sessionId: 'session' }),
    useDaemonHistoryNavigationStore: () => store,
    useOptionalDaemonHistoryNavigationStore: () => store,
  };
});
vi.mock('../hooks/useTranscriptViewport', () => ({
  useTranscriptViewport: (messages: Message[]) => ({
    navigation: observed.navigation,
    messages,
    historical: false,
    error: observed.error,
    loading: observed.loading ?? false,
    viewKey: observed.viewKey,
    toolSources: new Map(),
    pin: vi.fn(),
    returnToLive: vi.fn(),
    selectSearchHit: vi.fn(),
    continueLive: vi.fn(),
    cancelSelection: vi.fn(),
  }),
}));
vi.mock('./GlobalTurnNavigation', () => ({
  GlobalTurnNavigation: ({ follow }: { follow?: { current: number } }) => {
    observed.railFollow = follow;
    return null;
  },
}));
vi.mock('./MessageList', () => ({
  MessageList: forwardRef<MessageListHandle, MessageListProps>(function List() {
    return (
      <div data-web-shell-message-list data-top="0" data-bottom="300">
        {observed.rows.map((row) => (
          <div
            key={row.key ?? `msg:${row.id}`}
            data-source-block-ids={row.id}
            data-message-row-key={row.key ?? `msg:${row.id}`}
            data-top={row.top}
            data-bottom={row.bottom}
          />
        ))}
      </div>
    );
  }),
}));

import { DaemonTranscriptViewport } from './DaemonTranscriptViewport';
import styles from './TranscriptViewport.module.css';
import { followRangeFromRows, TranscriptViewport } from './TranscriptViewport';

// The mid-* rows use the shape the transcript adapter actually emits for a
// mid-turn insertion (transcriptToMessages.ts): a system message with its
// text in `content`, not a user message.
const message = (id: string): Message =>
  id.startsWith('mid')
    ? ({
        id,
        role: 'system',
        source: 'mid_turn_message_injected',
        content: `${id} text`,
        timestamp: 1,
        sourceBlockIds: [id],
      } as Message)
    : ({
        id,
        role: id.startsWith('prompt') ? 'user' : 'assistant',
        content: id.startsWith('prompt') ? `${id} text` : id,
        timestamp: 1,
        sourceBlockIds: [id],
      } as Message);
const messages = [
  'prompt-0',
  'output-0a',
  'output-0b',
  'prompt-1',
  'output-1a',
  'output-1b',
].map(message);

const withMid = [
  ...messages.slice(0, 4),
  message('mid-1'),
  ...messages.slice(4),
];

function navigation(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'ready',
    totalTurns: 2,
    effectiveTurnCount: 2,
    indexPages: new Map([
      [
        0,
        {
          turns: [
            { ordinal: 0, turnId: 't0', label: 'First prompt' },
            { ordinal: 1, turnId: 't1', label: 'Second prompt' },
          ],
        },
      ],
    ]),
    locations: new Map([
      ['t0', { blockId: 'prompt-0' }],
      ['t1', { blockId: 'prompt-1' }],
    ]),
    provisionalTurns: [],
    ...overrides,
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let settleFrames: () => void;

beforeEach(() => {
  observed.navigation = navigation();
  observed.railVisible = false;
  observed.railFollow = undefined;
  observed.error = false;
  observed.loading = undefined;
  observed.observers = [];
  observed.viewKey = 'live';
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Frames run on the next settle, after the handle was stored by the
  // caller. A synchronous stub would run the callback inside
  // requestAnimationFrame, before `followFrame.current = ...` stored the
  // handle, so the callback cleared it and the assignment re-locked the
  // guard against every later scheduleFollow.
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void frames.delete(id));
  settleFrames = () =>
    act(() => {
      for (let round = 0; frames.size > 0 && round < 20; round += 1) {
        const pending = [...frames.entries()];
        frames.clear();
        pending.forEach(([, callback]) => callback(round));
      }
    });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor() {
        observed.observers.push(this);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      return {
        top: Number(this.dataset.top ?? 0),
        bottom: Number(this.dataset.bottom ?? 0),
      } as DOMRect;
    },
  );
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderViewport(props: Partial<MessageListProps> = {}, pinned = true) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <TranscriptViewport
        messages={messages}
        pendingApproval={null}
        sessionViewportComponent={DaemonTranscriptViewport}
        pinnedPrompt={pinned}
        {...props}
      />,
    ),
  );
  settleFrames();
}
const pinnedText = () =>
  container!.querySelector('[data-pinned-turn-prompt]')?.textContent ??
  undefined;

describe('TranscriptViewport pinned prompt', () => {
  it('shows the last user message text when its row is above the viewport', () => {
    observed.rows = [
      { id: 'prompt-1', top: -50, bottom: -10 },
      { id: 'output-1a', top: -10, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBe('prompt-1 text');
    expect(
      container!
        .querySelector('[data-pinned-turn-prompt]')!
        .parentElement!.classList.contains(styles.pinnedPromptLowered),
    ).toBe(false);
    expect(
      container!.querySelector('[data-pinned-turn-prompt]')?.closest('header'),
    ).toBeNull();
    expect(container!.querySelector('[role="banner"]')).toBeNull();
    expect(
      container!
        .querySelector('[data-web-shell-message-list]')
        ?.querySelector('[data-pinned-turn-prompt]'),
    ).toBeNull();
  });

  it('keeps the latest clarification when only later output is mounted', () => {
    observed.rows = [{ id: 'output-1b', top: -10, bottom: 300 }];
    renderViewport({
      messages: [
        ...withMid.slice(0, -1),
        message('mid-2'),
        message('output-1b'),
      ],
    });
    expect(pinnedText()).toBe('mid-2 text');
  });

  it('updates inherited text when an unmounted clarification is edited', () => {
    observed.rows = [{ id: 'output-1b', top: -10, bottom: 300 }];
    renderViewport({ messages: withMid });
    expect(pinnedText()).toBe('mid-1 text');
    const edited = withMid.map((row) =>
      row.id === 'mid-1' ? { ...row, content: 'edited' } : row,
    );
    act(() =>
      root!.render(
        <TranscriptViewport
          messages={edited}
          pendingApproval={null}
          sessionViewportComponent={DaemonTranscriptViewport}
          pinnedPrompt
        />,
      ),
    );
    settleFrames();
    expect(pinnedText()).toBe('edited');
  });

  it('does not use a later clarification or leak one across turns', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport({
      messages: [
        message('prompt-0'),
        message('mid-0'),
        message('prompt-1'),
        message('output-1a'),
        message('mid-1'),
      ],
    });
    expect(pinnedText()).toBe('Second prompt');
  });

  it('excludes rows merely touching the top or bottom edge', () => {
    expect(
      followRangeFromRows(
        [
          { ordinal: 0, top: -100, bottom: 0 },
          { ordinal: 1, top: 0, bottom: 300 },
          { ordinal: 2, top: 300, bottom: 350 },
        ],
        0,
        300,
      ),
    ).toEqual({ start: 1, end: 1, current: 1 });
  });

  it('keeps the label when the prompt row has left the virtualizer window', () => {
    observed.rows = [{ id: 'output-0b', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBe('First prompt');
  });

  it('renders nothing while the prompt row of the current turn is in view', () => {
    observed.rows = [
      { id: 'prompt-1', top: 10, bottom: 50 },
      { id: 'output-1a', top: 50, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBeUndefined();
  });

  it('recomputes when the prompt row scrolls into view', () => {
    observed.rows = [
      { id: 'prompt-1', top: -50, bottom: -10 },
      { id: 'output-1a', top: -10, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBe('prompt-1 text');
    observed.rows = [
      { id: 'prompt-1', top: 10, bottom: 50 },
      { id: 'output-1a', top: 50, bottom: 300 },
    ];
    act(() =>
      root!.render(
        <TranscriptViewport
          messages={messages}
          pendingApproval={null}
          sessionViewportComponent={DaemonTranscriptViewport}
          pinnedPrompt
        />,
      ),
    );
    act(() => {
      container!
        .querySelector('[data-web-shell-message-list]')!
        .dispatchEvent(new Event('scroll'));
    });
    settleFrames();
    expect(pinnedText()).toBeUndefined();
  });

  it('does not take the collapse row of a turn for its prompt row', () => {
    const error = vi.spyOn(console, 'error');
    observed.rows = [
      { id: 'prompt-1', top: -50, bottom: -10 },
      { id: 'prompt-1', key: 'tc:prompt-1', top: -10, bottom: 30 },
      { id: 'output-1b', top: 30, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBe('prompt-1 text');
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('falls back to the turn label when the prompt row carries no text', () => {
    const promptless = messages.map((message) =>
      message.id === 'prompt-1' ? { ...message, content: '' } : message,
    );
    observed.rows = [
      { id: 'prompt-0', top: -90, bottom: -60 },
      { id: 'prompt-1', top: -50, bottom: -10 },
      { id: 'output-1a', top: -10, bottom: 300 },
    ];
    renderViewport({ messages: promptless });
    expect(pinnedText()).toBe('Second prompt');
  });

  it('does not label the current turn from a user row of the previous turn', () => {
    observed.rows = [
      { id: 'prompt-0', top: -60, bottom: -30 },
      { id: 'output-1a', top: 30, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBe('Second prompt');
  });

  it('labels a shell prompt from its command', () => {
    const shell = messages.map((message) =>
      message.id === 'prompt-1'
        ? ({
            id: 'prompt-1',
            role: 'user_shell',
            command: '!ls -la',
            output: '',
            timestamp: 1,
            sourceBlockIds: ['prompt-1'],
          } as Message)
        : message,
    );
    observed.rows = [
      { id: 'prompt-0', top: -90, bottom: -60 },
      { id: 'prompt-1', top: -50, bottom: -10 },
      { id: 'output-1a', top: -10, bottom: 300 },
    ];
    renderViewport({ messages: shell });
    expect(pinnedText()).toBe('!ls -la');
  });

  it('reads the label anchor from a third of the viewport, not its top edge', () => {
    // The mid-turn row starts inside the top third: the third-down line
    // counts it (in view, so the pill hides), the top edge would not.
    observed.rows = [
      { id: 'prompt-1', top: -60, bottom: -30 },
      { id: 'mid-1', top: 50, bottom: 90 },
    ];
    renderViewport({ messages: withMid });
    expect(pinnedText()).toBeUndefined();
  });

  it('counts a user row that starts exactly on the reading line', () => {
    observed.rows = [
      { id: 'prompt-1', top: -60, bottom: -30 },
      { id: 'mid-1', top: 100, bottom: 140 },
    ];
    renderViewport({ messages: withMid });
    expect(pinnedText()).toBeUndefined();
  });

  it('labels the pill with the last user message above the reading line, not the turn prompt', () => {
    observed.rows = [
      { id: 'prompt-1', top: -90, bottom: -60 },
      { id: 'mid-1', top: -60, bottom: -20 },
      { id: 'output-1a', top: -20, bottom: 300 },
    ];
    renderViewport({ messages: withMid });
    expect(pinnedText()).toBe('mid-1 text');
  });

  it('hides the pill when the mid-turn user message row is in view', () => {
    observed.rows = [
      { id: 'prompt-1', top: -60, bottom: -30 },
      { id: 'mid-1', top: -30, bottom: 20 },
      { id: 'output-1a', top: 20, bottom: 300 },
    ];
    renderViewport({ messages: withMid });
    expect(pinnedText()).toBeUndefined();
  });

  it('keeps the earlier user message label when the later one is below the reading line', () => {
    observed.rows = [
      { id: 'prompt-1', top: -50, bottom: -10 },
      { id: 'mid-1', top: 200, bottom: 240 },
      { id: 'output-1a', top: 240, bottom: 300 },
    ];
    renderViewport({ messages: withMid });
    expect(pinnedText()).toBe('prompt-1 text');
  });

  it('follows the reading line, not the first visible row', () => {
    observed.rows = [
      { id: 'output-0b', top: -10, bottom: 200 },
      { id: 'prompt-1', top: 200, bottom: 240 },
      { id: 'output-1a', top: 240, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBe('First prompt');
  });

  it('agrees with the turn the rail highlights', () => {
    observed.railVisible = true;
    observed.navigation = navigation({ effectiveTurnCount: 4, totalTurns: 4 });
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(observed.railFollow?.current).toBe(1);
    expect(pinnedText()).toBe('Second prompt');
  });

  it('works without the rail in full-width mode and short sessions', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport({ hideSessionTimeline: true });
    expect(pinnedText()).toBe('Second prompt');
  });

  it('uses the provisional label for a turn the index does not have yet', () => {
    observed.navigation = navigation({
      effectiveTurnCount: 3,
      provisionalTurns: [
        {
          provisionalId: 'p',
          promptId: 'p',
          label: 'Live prompt',
          blockId: 'prompt-1',
        },
      ],
      locations: new Map([['t0', { blockId: 'prompt-0' }]]),
    });
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBe('Live prompt');
  });

  it('renders nothing when the turn has no label', () => {
    observed.navigation = navigation({
      indexPages: new Map([
        [0, { turns: [{ ordinal: 0, turnId: 't0', label: '' }] }],
      ]),
      locations: new Map([['t0', { blockId: 'prompt-0' }]]),
    });
    observed.rows = [{ id: 'output-0a', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBeUndefined();
  });

  it.each(['loading', 'error'] as const)('sits below the %s banner', (kind) => {
    observed[kind] = true;
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(
      container!.querySelector(
        kind === 'loading' ? '[role="status"]' : '[role="alert"]',
      ),
    ).not.toBeNull();
    expect(pinnedText()).toBe('Second prompt');
    expect(
      container!
        .querySelector('[data-pinned-turn-prompt]')!
        .parentElement!.classList.contains(styles.pinnedPromptLowered),
    ).toBe(true);
  });

  it('keeps the scroller resize observer across a streamed tail', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBe('Second prompt');
    const observers = observed.observers.length;
    const last = messages[messages.length - 1];
    act(() =>
      root!.render(
        <TranscriptViewport
          messages={[
            ...messages.slice(0, -1),
            { ...last, content: `${last.content} more` },
          ]}
          pendingApproval={null}
          sessionViewportComponent={DaemonTranscriptViewport}
          pinnedPrompt
        />,
      ),
    );
    expect(observed.observers.length).toBe(observers);
    expect(pinnedText()).toBe('Second prompt');
  });

  it('keeps the block maps stable when the streamed message is not the tail', () => {
    // projectStreamingTailMessages rewinds past trailing status rows and
    // replaces the streaming assistant message at a non-final index.
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBe('Second prompt');
    const observers = observed.observers.length;
    const tail = messages[messages.length - 1];
    const streamed = messages[messages.length - 2];
    act(() =>
      root!.render(
        <TranscriptViewport
          messages={[
            ...messages.slice(0, -2),
            { ...streamed, content: `${streamed.content} more` },
            tail,
          ]}
          pendingApproval={null}
          sessionViewportComponent={DaemonTranscriptViewport}
          pinnedPrompt
        />,
      ),
    );
    expect(observed.observers.length).toBe(observers);
    expect(pinnedText()).toBe('Second prompt');
  });

  it('refreshes a later edited prompt when all rows are reprojected', () => {
    observed.rows = [
      { id: 'mid-1', top: -60, bottom: -20 },
      { id: 'output-1a', top: -20, bottom: 300 },
    ];
    renderViewport({ messages: withMid });
    expect(pinnedText()).toBe('mid-1 text');
    const edited = withMid.map((row) =>
      row.sourceBlockIds?.[0] === 'mid-1'
        ? { ...row, content: 'edited prompt' }
        : { ...row },
    );
    act(() =>
      root!.render(
        <TranscriptViewport
          messages={edited}
          pendingApproval={null}
          sessionViewportComponent={DaemonTranscriptViewport}
          pinnedPrompt
        />,
      ),
    );
    settleFrames();
    expect(pinnedText()).toBe('edited prompt');
  });

  it('keeps the pill across a transient empty remeasure', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBe('Second prompt');
    // The virtualizer unmounts every row for one frame after a resize or a
    // pagination catch-up; the follow state must survive that frame.
    observed.rows = [];
    act(() => {
      container!
        .querySelector('[data-web-shell-message-list]')!
        .dispatchEvent(new Event('scroll'));
    });
    settleFrames();
    expect(pinnedText()).toBe('Second prompt');
  });

  it('clears the pill when the transcript view changes', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBe('Second prompt');
    observed.viewKey = 'live:hist';
    observed.rows = [{ id: 'output-0b', top: -10, bottom: 300 }];
    act(() =>
      root!.render(
        <TranscriptViewport
          messages={messages}
          pendingApproval={null}
          sessionViewportComponent={DaemonTranscriptViewport}
          pinnedPrompt
        />,
      ),
    );
    expect(container!.querySelector('[data-pinned-turn-prompt]')).toBeNull();
  });

  it('hides the pill when the current turn prompt row is in view below the reading line', () => {
    // No user row starts at or above the reading line here, so only the
    // "prompt row visible" disjunct can set promptInView.
    observed.rows = [{ id: 'prompt-1', top: 150, bottom: 190 }];
    renderViewport();
    expect(pinnedText()).toBeUndefined();
  });

  it('renders nothing without turn navigation or in panes that do not opt in', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    observed.navigation = navigation({ mode: 'degraded' });
    renderViewport();
    expect(pinnedText()).toBeUndefined();
    act(() => root?.unmount());
    root = undefined;
    observed.navigation = navigation();
    renderViewport({ hideSessionTimeline: true }, false);
    expect(pinnedText()).toBeUndefined();
  });
});
