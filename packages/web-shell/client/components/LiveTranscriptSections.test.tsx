// @vitest-environment jsdom
/**
 * Pins the leaf half of the transcript-subscription split: the App root stops
 * subscribing structurally, and these wrappers must be the ones that do.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  LiveMessageList,
  LiveRewindDialog,
  LiveWaitingMinigame,
} from './LiveTranscriptSections';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const live = vi.hoisted(() => ({
  blocks: [] as readonly DaemonTranscriptBlock[],
  options: [] as Array<{ structuralOnly?: boolean } | undefined>,
  viewportMessages: [] as readonly unknown[],
  rewindBlocks: [] as readonly DaemonTranscriptBlock[],
  minigameActivity: undefined as unknown,
}));

vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: (options?: {
    structuralOnly?: boolean;
  }) => {
    live.options.push(options);
    return { blocks: live.blocks, blockChangeSummary: undefined };
  },
}));

vi.mock('../hooks/useMessages', () => ({
  useMessagesFromBlocks: (
    _t: unknown,
    blocks: readonly DaemonTranscriptBlock[],
  ) => blocks.map((b) => ({ id: b.id, role: 'user', content: b.id })),
}));

vi.mock('./TranscriptViewport', () => ({
  TranscriptViewport: (props: { messages: readonly unknown[] }) => {
    live.viewportMessages = props.messages;
    return null;
  },
}));

vi.mock('./DaemonTranscriptViewport', () => ({
  DaemonTranscriptViewport: () => null,
}));

vi.mock('./dialogs/RewindDialog', () => ({
  RewindDialog: (props: { blocks: readonly DaemonTranscriptBlock[] }) => {
    live.rewindBlocks = props.blocks;
    return null;
  },
}));

vi.mock('./WaitingMinigame', () => ({
  WaitingMinigame: (props: { activity: unknown }) => {
    live.minigameActivity = props.activity;
    return null;
  },
}));

vi.mock('../utils/waitingActivity', () => ({
  buildWaitingActivity: (messages: readonly unknown[]) => ({
    from: messages.length,
  }),
  buildWaitingTokenUsage: () => ({}),
}));

const t = ((k: string) => k) as never;

function block(id: string): DaemonTranscriptBlock {
  return {
    id,
    kind: 'user',
    text: id,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('Live transcript wrappers', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    live.blocks = [block('live-1')];
    live.options = [];
    live.viewportMessages = [];
    live.rewindBlocks = [];
    live.minigameActivity = undefined;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  function mount(node: React.ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(node));
  }

  it('LiveMessageList subscribes to the live transcript and renders its blocks', () => {
    mount(
      <LiveMessageList
        sessionKey="s1"
        recapMessage={null}
        messagesRef={{ current: [] }}
        t={t}
      />,
    );
    expect(live.options.length).toBeGreaterThan(0);
    expect(live.viewportMessages.map((m) => (m as { id: string }).id)).toEqual([
      'live-1',
    ]);
  });

  it('LiveMessageList injects the welcome placeholder only while the live projection is empty', () => {
    const placeholder = { id: 'pending', role: 'user', content: 'hi' } as never;
    live.blocks = [];
    mount(
      <LiveMessageList
        sessionKey="s1"
        recapMessage={null}
        messagesRef={{ current: [] }}
        pendingWelcomeMessage={placeholder}
        t={t}
      />,
    );
    expect(live.viewportMessages.map((m) => (m as { id: string }).id)).toEqual([
      'pending',
    ]);
  });

  it('LiveRewindDialog subscribes structurally and forwards live blocks', () => {
    mount(<LiveRewindDialog onClose={() => {}} />);
    expect(live.options).toContainEqual({ structuralOnly: true });
    expect(live.rewindBlocks.map((b) => b.id)).toEqual(['live-1']);
  });

  it('LiveWaitingMinigame subscribes structurally and derives activity from live blocks', () => {
    mount(
      <LiveWaitingMinigame
        open
        onClose={() => {}}
        onSelectActivity={() => {}}
        gamesEnabled
        t={t}
        tokenUsageInput={{} as never}
        tokenCount={undefined as never}
        contextWindow={undefined as never}
      />,
    );
    expect(live.options).toContainEqual({ structuralOnly: true });
    expect(live.minigameActivity).toEqual({ from: 1 });
  });
});
