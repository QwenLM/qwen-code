// @vitest-environment jsdom
/**
 * Pins the leaf half of the transcript-subscription split: the App root stops
 * subscribing structurally, and these wrappers must be the ones that do.
 */
import { act, useContext, useSyncExternalStore } from 'react';
import { TurnToolJump } from './TurnToolOverview';
import { ToolDetailsActionContext } from './messages/tools/ToolDetailsContext';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { LiveMessageList, LiveRewindDialog } from './LiveTranscriptSections';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const live = vi.hoisted(() => ({
  blocks: [] as readonly DaemonTranscriptBlock[],
  listeners: new Set<() => void>(),
  options: [] as Array<{ structuralOnly?: boolean } | undefined>,
  detailsAvailable: false,
  viewportMessages: [] as readonly unknown[],
  rewindBlocks: [] as readonly DaemonTranscriptBlock[],
}));

vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => {
  const subscribe = (listener: () => void) => {
    live.listeners.add(listener);
    return () => live.listeners.delete(listener);
  };
  return {
    useAnimationFrameTranscriptSnapshot: (options?: {
      structuralOnly?: boolean;
    }) => {
      live.options.push(options);
      const blocks = useSyncExternalStore(
        subscribe,
        () => live.blocks,
        () => live.blocks,
      );
      return { blocks, blockChangeSummary: undefined };
    },
  };
});

vi.mock('../hooks/useMessages', () => ({
  useMessagesFromBlocks: (
    _t: unknown,
    blocks: readonly DaemonTranscriptBlock[],
  ) => blocks.map((b) => ({ id: b.id, role: 'user', content: b.id })),
}));

vi.mock('./TranscriptViewport', () => ({
  TranscriptViewport: (props: { messages: readonly unknown[] }) => {
    live.detailsAvailable = Boolean(useContext(ToolDetailsActionContext));
    live.viewportMessages = props.messages;
    return useContext(TurnToolJump) ? 'jump available' : null;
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
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    live.listeners.clear();
  });

  function mount(node: React.ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(node));
  }

  it('withdraws tool details while loading another transcript', () => {
    const props = { recapMessage: null, messagesRef: { current: [] }, t };
    mount(<LiveMessageList {...props} sessionKey="s1" />);
    expect(live.detailsAvailable).toBe(true);
    act(() =>
      root!.render(
        <LiveMessageList {...props} sessionKey="s2" loadingTranscript />,
      ),
    );
    expect(live.detailsAvailable).toBe(false);
  });

  it('LiveMessageList subscribes to the full live transcript (never structuralOnly) and renders its blocks', () => {
    mount(
      <LiveMessageList
        sessionKey="s1"
        recapMessage={null}
        messagesRef={{ current: [] }}
        t={t}
      />,
    );
    expect(live.options.length).toBeGreaterThan(0);
    expect(live.options).not.toContainEqual(
      expect.objectContaining({ structuralOnly: true }),
    );
    expect(live.viewportMessages.map((m) => (m as { id: string }).id)).toEqual([
      'live-1',
    ]);
  });

  it('withdraws turn jumps during reload and session mismatches', () => {
    const props = {
      sessionKey: 's1',
      sourceSessionId: 's1',
      trajectorySessionId: 's1',
      trajectoryOpenFromChat: vi.fn(),
      recapMessage: null,
      messagesRef: { current: [] },
      t,
    };
    mount(<LiveMessageList {...props} />);
    expect(container?.textContent).toBe('jump available');
    for (const change of [
      { loadingTranscript: true },
      { sourceSessionId: 's2' },
      { trajectorySessionId: 's2' },
      { sessionKey: 's2' },
    ]) {
      act(() => root!.render(<LiveMessageList {...props} {...change} />));
      expect(container?.textContent).toBe('');
    }
  });

  it('LiveMessageList forwards transcript blocks to its host on change', () => {
    const onTranscriptChange = vi.fn();
    const props = {
      sessionKey: 's1',
      recapMessage: null,
      messagesRef: { current: [] },
      onTranscriptChange,
      t,
    };
    mount(<LiveMessageList {...props} />);
    expect(onTranscriptChange).toHaveBeenLastCalledWith(live.blocks);
    live.blocks = [block('live-1'), block('live-2')];
    act(() => {
      for (const listener of live.listeners) listener();
    });
    expect(onTranscriptChange).toHaveBeenLastCalledWith(live.blocks);
    expect(onTranscriptChange.mock.lastCall?.[0].map((b) => b.id)).toEqual([
      'live-1',
      'live-2',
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

  it('LiveMessageList renders the recent-session preview instead of the live viewport', () => {
    mount(
      <LiveMessageList
        sessionKey="s1"
        recapMessage={null}
        messagesRef={{ current: [] }}
        preview={<div data-testid="preview">cached preview</div>}
        t={t}
      />,
    );
    expect(container?.querySelector('[data-testid="preview"]')).not.toBeNull();
    expect(live.viewportMessages).toEqual([]);
  });

  it('LiveRewindDialog subscribes structurally and forwards live blocks', () => {
    mount(<LiveRewindDialog onClose={() => {}} />);
    expect(live.options).toContainEqual({ structuralOnly: true });
    expect(live.rewindBlocks.map((b) => b.id)).toEqual(['live-1']);
  });
});
