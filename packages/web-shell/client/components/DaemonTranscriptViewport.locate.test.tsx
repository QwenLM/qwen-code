/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { createRoot, type Root } from 'react-dom/client';
import { act, forwardRef, useImperativeHandle, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import type { MessageListHandle } from './MessageList';
import { DaemonTranscriptViewport } from './DaemonTranscriptViewport';

const forwarded: unknown[][] = [];

vi.mock('./MessageList', () => ({
  MessageList: forwardRef(function MessageListStub(_props, ref) {
    useImperativeHandle(ref, () => ({
      scrollToMessage: (...args: unknown[]) => {
        forwarded.push(args);
        return true;
      },
      scrollToSearchHit: () => {},
      scrollToBottom: () => {},
    }));
    return <div data-web-shell-message-list />;
  }),
}));
vi.mock('../hooks/useTranscriptViewport', () => ({
  useTranscriptViewport: () => ({
    historical: true,
    loading: false,
    returnToLive: () => {},
    messages: [],
    viewKey: 'view',
    pin: undefined,
    toolSources: new Set(),
    selectSearchHit: () => {},
    continueLive: () => {},
    navigation: { mode: 'idle', effectiveTurnCount: 0 },
    blocks: [],
    target: undefined,
  }),
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonConnection: () => ({
    sessionId: 's1',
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
vi.mock('./GlobalTurnNavigation', () => ({ GlobalTurnNavigation: () => null }));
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

describe('DaemonTranscriptViewport locate forwarding', () => {
  it('forwards the records argument to the nested message list handle', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const handle: { current: MessageListHandle | null } = { current: null };
    function Harness() {
      return (
        <I18nProvider language="en">
          <DaemonTranscriptViewport
            ref={handle}
            messages={[]}
            pendingApproval={null}
          />
        </I18nProvider>
      );
    }
    await act(async () => {
      root.render(<Harness />);
    });
    forwarded.length = 0;
    await act(async () => {
      handle.current?.scrollToMessage('m1', 'c1', undefined, ['rec-1']);
    });
    expect(forwarded).toEqual([['m1', 'c1', undefined, ['rec-1']]]);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
