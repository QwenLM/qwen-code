// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { RefObject } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { Message } from '../../adapters/types';
import type { MessageListHandle } from '../MessageList';
import { useUsageNavigation } from './useUsageNavigation';
import type { UsageNavigationResolver } from './UsageHistory';

const STATUS = { sessionId: 's1', workspaceCwd: '/w' };

function mountUsageNavigation(
  options: {
    blocks?: Array<{ id: string; promptId: string }>;
    messages?: Array<{ id: string; sourceBlockIds: string[] }>;
    connection?: { sessionId?: string; workspaceCwd?: string };
    panelCoversChat?: boolean;
  } = {},
) {
  const scrollToMessage = vi.fn().mockReturnValue(true);
  const closeArtifactPanel = vi.fn();
  const blocks = (options.blocks ?? [{ id: 'b1', promptId: 'p1' }]).map(
    (block) => ({ ...block, kind: 'user' }) as unknown as DaemonTranscriptBlock,
  );
  const messages = (
    options.messages ?? [
      { id: 'm1', sourceBlockIds: ['b1'], content: 'Hello world' },
    ]
  ).map((message) => ({ ...message, role: 'user' }) as unknown as Message);
  const connection = options.connection ?? STATUS;
  const messageListRef = {
    current: { scrollToMessage },
  } as unknown as RefObject<MessageListHandle | null>;
  let resolver: UsageNavigationResolver | undefined;
  function Probe() {
    resolver = useUsageNavigation(
      blocks,
      messages,
      connection,
      messageListRef,
      options.panelCoversChat ?? false,
      closeArtifactPanel,
    );
    return null;
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<Probe />));
  return {
    navigate: (status: typeof STATUS, promptId: string) =>
      resolver!(status, promptId),
    getPromptPreview: (status: typeof STATUS, promptId: string) =>
      resolver!.getPromptPreview?.(status, promptId),
    scrollToMessage,
    closeArtifactPanel,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('useUsageNavigation', () => {
  it('scrolls immediately while the chat is visible', () => {
    const view = mountUsageNavigation();
    act(() => view.navigate(STATUS, 'p1')!());
    expect(view.scrollToMessage).toHaveBeenCalledWith('m1');
    expect(view.closeArtifactPanel).not.toHaveBeenCalled();
    view.unmount();
  });

  it('refuses a foreign session and a foreign workspace', () => {
    const view = mountUsageNavigation();
    expect(
      view.navigate({ sessionId: 'other', workspaceCwd: '/w' }, 'p1'),
    ).toBeUndefined();
    expect(
      view.navigate({ sessionId: 's1', workspaceCwd: '/elsewhere' }, 'p1'),
    ).toBeUndefined();
    expect(view.navigate(STATUS, 'p1')).toBeTypeOf('function');
    expect(
      view.getPromptPreview({ sessionId: 'other', workspaceCwd: '/w' }, 'p1'),
    ).toBeUndefined();
    expect(
      view.getPromptPreview(
        { sessionId: 's1', workspaceCwd: '/elsewhere' },
        'p1',
      ),
    ).toBeUndefined();
    expect(view.getPromptPreview(STATUS, 'p1')).toBe('Hello world');
    view.unmount();
  });

  it('skips the workspace check when the connection has no cwd', () => {
    const view = mountUsageNavigation({ connection: { sessionId: 's1' } });
    expect(
      view.navigate({ sessionId: 's1', workspaceCwd: '/anything' }, 'p1'),
    ).toBeTypeOf('function');
    view.unmount();
  });

  it('leaves an ambiguous prompt and an unknown prompt unlinked', () => {
    const view = mountUsageNavigation({
      blocks: [
        { id: 'b1', promptId: 'p1' },
        { id: 'b2', promptId: 'p1' },
      ],
      messages: [
        { id: 'm1', sourceBlockIds: ['b1'] },
        { id: 'm2', sourceBlockIds: ['b2'] },
      ],
    });
    expect(view.navigate(STATUS, 'p1')).toBeUndefined();
    expect(view.navigate(STATUS, 'nope')).toBeUndefined();
    view.unmount();
  });

  it('closes the covering panel first and scrolls on the next frame', () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        frames.push(cb);
        return frames.length;
      });
    const view = mountUsageNavigation({ panelCoversChat: true });
    act(() => view.navigate(STATUS, 'p1')!());
    expect(view.closeArtifactPanel).toHaveBeenCalledTimes(1);
    expect(view.scrollToMessage).not.toHaveBeenCalled();
    act(() => {
      while (frames.length) frames.shift()!(16);
    });
    expect(view.scrollToMessage).toHaveBeenCalledWith('m1');
    raf.mockRestore();
    view.unmount();
  });
});
