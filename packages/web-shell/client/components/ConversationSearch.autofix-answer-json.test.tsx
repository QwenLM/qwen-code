// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { ConversationSearchResult } from '../daemon/session/turn-navigation-store';
import { ConversationSearch } from './ConversationSearch';
import type { MessageListHandle } from './MessageList';

const mocks = vi.hoisted(() => ({
  transcript: { blocks: [] as DaemonTranscriptBlock[] },
  navigation: { mode: 'idle', sessionId: 'session' },
  viewport: { revision: 0, connected: true },
  scan: vi.fn(),
  t: (key: string) => key,
}));
vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => mocks.transcript,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => historyStore,
}));
vi.mock('../i18n', () => ({ useI18n: () => ({ t: mocks.t }) }));

const historyStore = {
  subscribe: () => () => {},
  getSnapshot: () => mocks.navigation,
  getViewportSnapshot: () => mocks.viewport,
  scanConversation: mocks.scan,
};

const ANSWER = JSON.stringify({
  verified: true,
  verification: 'passed',
  audit: 'clean',
  realEnv: 'verified',
  commits: [],
  items: [],
});
const ASSISTANT_TEXT = [
  'Summary prose plaintext',
  '',
  '```json',
  ANSWER,
  '```',
].join('\n');

let root: Root | undefined;
let container: HTMLDivElement;

const props = {
  messageListRef: {
    current: { scrollToMessage: vi.fn(), scrollToSearchHit: vi.fn() },
  },
} as unknown as ComponentProps<typeof ConversationSearch>;

function block(
  overrides: Partial<DaemonTranscriptBlock>,
): DaemonTranscriptBlock {
  return {
    id: 'block',
    kind: 'user',
    text: '',
    streaming: false,
    createdAt: 0,
    updatedAt: 0,
    clientReceivedAt: 0,
    ...overrides,
  } as DaemonTranscriptBlock;
}

async function typeQuery(query: string) {
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.transcript = {
    blocks: [
      block({
        id: 'user-1',
        kind: 'user',
        text: '/autofix-pr 42',
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      }),
      block({
        id: 'assistant-1',
        kind: 'assistant',
        text: ASSISTANT_TEXT,
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      }),
    ],
  };
  mocks.scan.mockReset().mockResolvedValue({
    hits: [],
    messageCount: 2,
    matchCount: 0,
    complete: true,
    truncated: false,
  } satisfies ConversationSearchResult);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  vi.useRealTimers();
});

it('searches the displayed autofix reply without the stripped Answer JSON', async () => {
  const scrollToMessage = vi.fn(() => true);
  await act(async () =>
    root!.render(
      <ConversationSearch
        {...props}
        threshold={0}
        messageListRef={{ current: { scrollToMessage } as MessageListHandle }}
      />,
    ),
  );
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="chat.searchConversation"]',
      )!
      .click();
  });

  await typeQuery('realEnv');
  expect(document.querySelector('mark')).toBeNull();

  await typeQuery('Summary prose');
  expect(document.querySelector('mark')?.textContent).toBe('Summary prose');
  const dialogText =
    document.querySelector('[role="dialog"]')?.textContent ?? '';
  expect(dialogText).not.toContain('verified');
  expect(dialogText).not.toContain('realEnv');
});
