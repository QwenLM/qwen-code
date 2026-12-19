// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

vi.mock('../MessageList', () => ({
  MessageList: () => <div data-testid="mock-message-list" />,
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef(() => <div data-testid="mock-chat-editor" />),
  };
});

import { ManagedSessionsPage } from './ManagedSessionsPage';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary as makeSummary,
  makeManagedSessionTranscript as makeTranscript,
} from './managed-sessions-page.test-helpers';
import { stubMatchMedia } from './managed-right-panel.test-helpers';

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
}

describe('ManagedSessionsPage background session polling visibility gating', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    setDocumentHidden(false);
    window.localStorage.clear();
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setDocumentHidden(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('pauses background running-session polling while hidden and polls immediately on visibility restore', async () => {
    const selected = makeSummary('s1', { phase: 'completed', updatedAt: 100 });
    const background = makeSummary('s2', {
      phase: 'agent_running',
      updatedAt: 100,
    });
    const getSession = vi.fn(async (id: string) =>
      id === 's1' ? selected : background,
    );
    const provider = {
      storageKey: 'test-bg-poll',
      listSessions: vi.fn().mockResolvedValue({
        sessions: [selected, background],
        nextCursor: undefined,
        hasMore: false,
      }),
      getSession,
      getTranscript: vi.fn().mockResolvedValue(makeTranscript()),
      subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
    } as unknown as ManagedAgentProvider;

    const backgroundCalls = () =>
      getSession.mock.calls.filter(([id]) => id === 's2').length;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      );
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(backgroundCalls()).toBe(0);

    // While visible, background running session polls after 3s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(backgroundCalls()).toBe(1);

    // Hide the tab: zero additional background polls over 15s.
    setDocumentHidden(true);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(backgroundCalls()).toBe(1);

    // Restore visibility: background poll runs immediately.
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(backgroundCalls()).toBe(2);
  });
});
