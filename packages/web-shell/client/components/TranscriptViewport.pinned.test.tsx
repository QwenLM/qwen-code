// @vitest-environment jsdom
import { act, forwardRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptViewportProps } from './TranscriptViewport';
import type { Message } from '../adapters/types';
import type { MessageListHandle, MessageListProps } from './MessageList';

const observed = vi.hoisted(() => ({
  navigation: undefined as unknown,
  viewKey: 'live',
  railVisible: false,
  loading: false,
  error: undefined as string | undefined,
  railFollow: undefined as { current: number } | undefined,
  retry: undefined as unknown as ReturnType<typeof vi.fn>,
  rows: [] as Array<{
    id: string;
    key?: string;
    top: number;
    bottom: number;
  }>,
}));

vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonConnection: () => ({ sessionId: 'session' }),
  useOptionalDaemonHistoryNavigationStore: () => ({}),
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
vi.mock('../hooks/useTranscriptViewport', () => ({
  useTranscriptViewport: (messages: Message[]) => ({
    navigation: observed.navigation,
    messages,
    historical: observed.viewKey !== 'live',
    loading: observed.loading,
    error: observed.error,
    retry: observed.retry,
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

const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');
const { TranscriptViewport } = await import('./TranscriptViewport');

const message = (id: string): Message =>
  ({
    id,
    role: id.startsWith('prompt') ? 'user' : 'assistant',
    content: id,
    timestamp: 1,
    sourceBlockIds: [id],
  }) as Message;
const messages = [
  'prompt-0',
  'output-0a',
  'output-0b',
  'prompt-1',
  'output-1a',
  'output-1b',
].map(message);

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

const frames = new Map<number, FrameRequestCallback>();
function flushFrame() {
  const pending = [...frames.values()];
  frames.clear();
  act(() => pending.forEach((callback) => callback(0)));
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  observed.viewKey = 'live';
  observed.rows = [];
  observed.navigation = navigation();
  observed.railVisible = false;
  observed.loading = false;
  observed.error = undefined;
  observed.railFollow = undefined;
  observed.retry = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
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
  frames.clear();
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderViewport(props: Partial<TranscriptViewportProps> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  updateViewport(props);
  flushFrame();
}

function updateViewport(props: Partial<TranscriptViewportProps> = {}) {
  act(() =>
    root!.render(
      <TranscriptViewport
        messages={messages}
        pendingApproval={null}
        pinnedPrompt
        sessionViewportComponent={DaemonTranscriptViewport}
        {...props}
      />,
    ),
  );
}
const pinnedText = () =>
  container!.querySelector('[data-pinned-turn-prompt]')?.textContent ??
  undefined;

describe('TranscriptViewport pinned prompt', () => {
  it('shows the current turn label when its prompt row is above the viewport', () => {
    observed.rows = [
      { id: 'prompt-1', top: -50, bottom: -10 },
      { id: 'output-1a', top: -10, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBe('Second prompt');
    expect(
      container!.querySelector('[data-pinned-turn-prompt]')?.closest('header'),
    ).toBeNull();
    expect(container!.querySelector('[role="banner"]')).toBeNull();
    expect(
      container!
        .querySelector('[data-pinned-turn-prompt]')
        ?.closest('[aria-hidden="true"]'),
    ).toBeNull();
    expect(
      container!
        .querySelector('[data-web-shell-message-list]')
        ?.querySelector('[data-pinned-turn-prompt]'),
    ).toBeNull();
  });

  it('pins the same turn when only its prompt leaves the viewport', () => {
    observed.rows = [
      { id: 'prompt-1', top: -20, bottom: 10 },
      { id: 'output-1a', top: 10, bottom: 320 },
    ];
    renderViewport();
    expect(pinnedText()).toBeUndefined();
    const list = container!.querySelector('[data-web-shell-message-list]')!;
    const [prompt, output] = list.querySelectorAll<HTMLElement>(
      '[data-source-block-ids]',
    );
    prompt!.dataset.bottom = '0';
    output!.dataset.top = '0';
    act(() => {
      list.dispatchEvent(new Event('scroll'));
    });
    flushFrame();
    expect(pinnedText()).toBe('Second prompt');
  });

  it('clears the previous prompt until the new view restores its position', () => {
    observed.rows = [{ id: 'output-1a', top: 0, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBe('Second prompt');

    observed.viewKey = 'history';
    observed.rows = [{ id: 'output-0a', top: 0, bottom: 300 }];
    updateViewport();
    expect(pinnedText()).toBeUndefined();
    for (let frame = 0; frame < 7; frame++) flushFrame();
    expect(pinnedText()).toBe('First prompt');

    observed.viewKey = 'live';
    observed.rows = [{ id: 'output-1a', top: 0, bottom: 300 }];
    updateViewport();
    expect(pinnedText()).toBeUndefined();
    flushFrame();
    expect(pinnedText()).toBe('Second prompt');
  });

  it('maps new output to its turn when only messages change', () => {
    observed.rows = [{ id: 'output-0a', top: 0, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBe('First prompt');

    observed.rows = [{ id: 'output-1c', top: 0, bottom: 300 }];
    updateViewport({ messages: [...messages, message('output-1c')] });
    flushFrame();
    expect(pinnedText()).toBe('Second prompt');
  });

  it('recomputes the label when the index loads without a scroll or resize', () => {
    observed.navigation = navigation({ locations: new Map() });
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBeUndefined();
    observed.navigation = navigation();
    updateViewport();
    flushFrame();
    expect(pinnedText()).toBe('Second prompt');
  });

  it('uses the latest turn index in a queued resize frame without replacing the observer', () => {
    let resize: () => void;
    const observe = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe = observe;
        disconnect = vi.fn();
      },
    );
    observed.navigation = navigation({ locations: new Map() });
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport();
    expect(pinnedText()).toBeUndefined();
    resize!();
    observed.navigation = navigation();
    updateViewport();
    flushFrame();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(pinnedText()).toBe('Second prompt');
  });

  it('keeps the label across an agent @-mention inside a known turn', () => {
    const mention = {
      id: 'mention-0',
      role: 'user',
      content: '@helper check this',
      timestamp: 1,
      sourceBlockIds: ['mention-0'],
      agentMessage: {
        kind: 'agent_mention',
        author: { agentId: 'a1', name: 'helper' },
      },
      author: { name: 'helper' },
    } as Message;
    observed.rows = [{ id: 'output-0b', top: -10, bottom: 300 }];
    renderViewport({
      messages: [
        message('prompt-0'),
        message('output-0a'),
        mention,
        message('output-0b'),
        message('prompt-1'),
      ],
    });
    expect(pinnedText()).toBe('First prompt');
  });

  it.each(['goal_runtime', 'goal_control'])(
    'keeps the label across a %s row inside a known turn',
    (source) => {
      const goal = {
        ...message('goal-0'),
        role: 'user',
        source,
      } as Message;
      observed.rows = [{ id: 'output-0b', top: -10, bottom: 300 }];
      renderViewport({
        messages: [
          message('prompt-0'),
          message('output-0a'),
          goal,
          message('output-0b'),
          message('prompt-1'),
        ],
      });
      expect(pinnedText()).toBe('First prompt');
    },
  );

  it.each([
    ['a local command echo', { localCommandId: 'local-command:echo:1' }],
    ['a blank prompt', { content: '   ' }],
    ['shell output', { role: 'user_shell', command: 'ls' }],
  ])('keeps the label across %s inside a known turn', (_label, overrides) => {
    const row = {
      ...message('extra-0'),
      role: 'user',
      ...overrides,
    } as Message;
    observed.rows = [{ id: 'output-0b', top: -10, bottom: 300 }];
    renderViewport({
      messages: [
        message('prompt-0'),
        message('output-0a'),
        row,
        message('output-0b'),
        message('prompt-1'),
      ],
    });
    expect(pinnedText()).toBe('First prompt');
  });

  it('renders nothing for a scheduled turn the index does not know yet', () => {
    const cron = {
      ...message('cron-0'),
      role: 'user',
      source: 'cron',
    } as Message;
    observed.rows = [{ id: 'output-cron', top: -10, bottom: 300 }];
    renderViewport({
      messages: [
        message('prompt-0'),
        message('output-0a'),
        cron,
        message('output-cron'),
      ],
    });
    expect(pinnedText()).toBeUndefined();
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

  it('counts a prompt row that is partly in view as in view', () => {
    observed.rows = [
      { id: 'prompt-1', top: -10, bottom: 30 },
      { id: 'output-1a', top: 30, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBeUndefined();
  });

  it.each(['tc', 'outputs'])(
    'does not take a %s row for the prompt row',
    (kind) => {
      observed.rows = [
        { id: 'prompt-1', top: -50, bottom: -10 },
        { id: 'prompt-1', key: `${kind}:prompt-1`, top: -10, bottom: 30 },
        { id: 'output-1b', top: 30, bottom: 300 },
      ];
      renderViewport();
      expect(
        container!.querySelectorAll(
          `[data-message-row-key="${kind}:prompt-1"]`,
        ),
      ).toHaveLength(1);
      expect(pinnedText()).toBe('Second prompt');
    },
  );

  it('updates after another scroll frame while the index is loading', () => {
    observed.navigation = navigation({ mode: 'loading' });
    observed.rows = [
      { id: 'output-0b', top: -10, bottom: 200 },
      { id: 'output-1a', top: 200, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBe('First prompt');
    const list = container!.querySelector('[data-web-shell-message-list]')!;
    const [first, second] = list.querySelectorAll<HTMLElement>(
      '[data-source-block-ids]',
    );
    first!.dataset.bottom = '50';
    second!.dataset.top = '50';
    act(() => {
      list.dispatchEvent(new Event('scroll'));
    });
    flushFrame();
    expect(pinnedText()).toBe('Second prompt');
  });

  it('follows the reading line, not the first visible row', () => {
    // The reading line is at 100. The viewport top and the first visible row
    // are both in turn 0, so only the reading line rule gives turn 1.
    observed.rows = [
      { id: 'output-0b', top: -10, bottom: 50 },
      { id: 'output-1a', top: 50, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBe('Second prompt');
  });

  it('renders nothing for a turn the index does not know', () => {
    observed.navigation = navigation({
      totalTurns: 1,
      effectiveTurnCount: 1,
      indexPages: new Map([
        [0, { turns: [{ ordinal: 0, turnId: 't0', label: 'First prompt' }] }],
      ]),
      locations: new Map([['t0', { blockId: 'prompt-0' }]]),
    });
    observed.rows = [
      { id: 'output-0b', top: -300, bottom: -10 },
      { id: 'output-1a', top: -10, bottom: 300 },
    ];
    renderViewport();
    expect(pinnedText()).toBeUndefined();
  });

  it.each([
    { images: [{ data: 'image', mimeType: 'image/png' }] },
    { files: [{ name: 'notes.txt', mimeType: 'text/plain', text: 'notes' }] },
  ])(
    'clears the previous label for an unindexed attachment-only prompt %o',
    (attachment) => {
      observed.rows = [{ id: 'reply', top: -10, bottom: 300 }];
      renderViewport({
        messages: [
          ...messages,
          { ...message('prompt-new'), content: '', ...attachment },
          message('reply'),
        ],
      });
      expect(pinnedText()).toBeUndefined();
    },
  );

  it('resumes the label at the next indexed turn after an unknown turn', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    renderViewport({
      messages: [
        ...messages.slice(0, 3),
        message('prompt-unknown'),
        message('reply'),
        ...messages.slice(3),
      ],
    });
    expect(pinnedText()).toBe('Second prompt');
  });

  it('keeps the rail on the turn before an unknown turn while the overlay names none', () => {
    observed.railVisible = true;
    observed.navigation = navigation({
      totalTurns: 1,
      effectiveTurnCount: 4,
      indexPages: new Map([
        [0, { turns: [{ ordinal: 0, turnId: 't0', label: 'First prompt' }] }],
      ]),
      locations: new Map([['t0', { blockId: 'prompt-0' }]]),
    });
    observed.rows = [
      { id: 'output-0b', top: -300, bottom: -10 },
      { id: 'output-1a', top: -10, bottom: 300 },
    ];
    renderViewport();
    expect(observed.railFollow?.current).toBe(0);
    expect(pinnedText()).toBeUndefined();
  });

  it.each([
    ['loading', () => (observed.loading = true), '[role="status"]'],
    ['error', () => (observed.error = 'failed'), '[role="alert"]'],
  ] as const)(
    'stacks below the history %s banner',
    (_name, showBanner, bannerSelector) => {
      observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
      showBanner();
      renderViewport();
      expect(pinnedText()).toBe('Second prompt');
      const stack = container!.querySelector('[data-transcript-top-stack]');
      const banner = container!.querySelector(bannerSelector)?.parentElement;
      const overlay = container!.querySelector(
        '[data-pinned-turn-prompt]',
      )?.parentElement;
      // In flow in one column, the second child starts below the first.
      expect([...stack!.children]).toEqual([banner, overlay]);
      // The top stack passes clicks through, so the banner takes them back.
      expect(banner!.className).toContain('pointer-events-auto');
    },
  );

  it('retries the history page from the error banner', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    observed.error = 'failed';
    renderViewport();
    act(() =>
      container!
        .querySelector<HTMLButtonElement>('[role="alert"] button')!
        .click(),
    );
    expect(observed.retry).toHaveBeenCalledTimes(1);
  });

  it('keeps a shell command row in the turn before it', () => {
    const shell = {
      ...message('shell-1'),
      role: 'user_shell',
    } as Message;
    observed.rows = [{ id: 'output-1c', top: -10, bottom: 300 }];
    renderViewport({
      messages: [...messages, shell, message('output-1c')],
    });
    expect(pinnedText()).toBe('Second prompt');
  });

  it('clears the label for a real prompt after the same shell command', () => {
    const shell = {
      ...message('shell-1'),
      role: 'user_shell',
      command: 'pwd',
    } as Message;
    const prompt = {
      ...message('prompt-2'),
      role: 'user',
      content: '$ pwd',
    } as Message;
    observed.rows = [{ id: 'output-2', top: -10, bottom: 300 }];
    renderViewport({
      messages: [...messages, shell, prompt, message('output-2')],
    });
    expect(pinnedText()).toBeUndefined();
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

  it('renders nothing without turn navigation', () => {
    observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
    observed.navigation = navigation({ mode: 'degraded' });
    renderViewport();
    expect(pinnedText()).toBeUndefined();
  });

  it.each([undefined, false])(
    'does not pin with pinnedPrompt=%s',
    (pinnedPrompt) => {
      observed.rows = [{ id: 'output-1a', top: -10, bottom: 300 }];
      renderViewport();
      expect(pinnedText()).toBe('Second prompt');
      updateViewport({ pinnedPrompt });
      flushFrame();
      expect(pinnedText()).toBeUndefined();
    },
  );
});
