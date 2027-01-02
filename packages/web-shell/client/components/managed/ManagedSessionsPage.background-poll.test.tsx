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
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

const { messageListRenderSpy } = vi.hoisted(() => ({
  messageListRenderSpy: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

vi.mock('../MessageList', () => ({
  MessageList: () => {
    messageListRenderSpy();
    return <div data-testid="mock-message-list" />;
  },
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef(() => <div data-testid="mock-chat-editor" />),
  };
});

import { ManagedSessionsPage } from './ManagedSessionsPage';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';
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
    messageListRenderSpy.mockClear();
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

  function renderBackgroundPollFixture(
    initialBackground: ManagedAgentSessionSummary,
    nextBackground: () => ManagedAgentSessionSummary,
    options: { gateway?: boolean } = {},
  ) {
    const selected = makeSummary('s1', { phase: 'completed', updatedAt: 100 });
    const getSession = vi.fn(async (id: string) =>
      id === 's1' ? selected : nextBackground(),
    );
    const openStream = (
      _id: string,
      options?: { signal?: AbortSignal; onEstablished?: () => void },
    ): AsyncIterable<never> => ({
      [Symbol.asyncIterator]: () => {
        options?.onEstablished?.();
        return {
          next: () =>
            new Promise<IteratorResult<never>>((resolve) => {
              const finish = () => resolve({ value: undefined, done: true });
              if (options?.signal?.aborted) {
                finish();
                return;
              }
              options?.signal?.addEventListener('abort', finish, {
                once: true,
              });
            }),
        };
      },
    });
    const provider = {
      storageKey: 'test-bg-poll-equality',
      ...(options.gateway ? { titleSearch: true } : {}),
      listSessions: vi.fn().mockResolvedValue({
        sessions: [selected, initialBackground],
        nextCursor: undefined,
        hasMore: false,
      }),
      getSession,
      getTranscript: vi.fn().mockResolvedValue(makeTranscript()),
      subscribeEvents: vi.fn().mockImplementation(openStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
    } as unknown as ManagedAgentProvider;

    return {
      provider,
      backgroundCalls: () =>
        getSession.mock.calls.filter(([id]) => id === 's2').length,
      mount: async () => {
        const page = (
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
          />
        );
        await act(async () => {
          root.render(
            <I18nProvider language="en">
              {options.gateway ? (
                <ManagedGatewayContext.Provider value={true}>
                  {page}
                </ManagedGatewayContext.Provider>
              ) : (
                page
              )}
            </I18nProvider>,
          );
          await vi.advanceTimersByTimeAsync(0);
        });
      },
    };
  }

  it('polls only the list until a completed turn loses its last background task', async () => {
    const done = makeSummary('s2', { phase: 'completed' });
    const fixture = renderBackgroundPollFixture(
      { ...done, hasRunningBackgroundTasks: true },
      () => done,
    );
    await fixture.mount();
    const list = vi.mocked(fixture.provider.listSessions);
    expect(list).toHaveBeenCalledOnce();
    list.mockResolvedValue({ sessions: [makeSummary('s1'), done] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(fixture.backgroundCalls()).toBe(0);
  });

  it('skips re-rendering when a background poll returns an equal updatedAt with identical fields', async () => {
    const initial = makeSummary('s2', {
      title: 'Background Task',
      phase: 'agent_running',
      updatedAt: 200,
    });
    const fixture = renderBackgroundPollFixture(initial, () => ({
      ...makeSummary('s2', {
        title: 'Background Task',
        phase: 'agent_running',
        updatedAt: 200,
      }),
      // Fresh cloned object with an extra explicit undefined optional key.
      failure: undefined,
    }));

    await fixture.mount();
    const rendersBeforePoll = messageListRenderSpy.mock.calls.length;
    expect(rendersBeforePoll).toBeGreaterThan(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });

    expect(fixture.backgroundCalls()).toBe(3);
    expect(messageListRenderSpy.mock.calls.length).toBe(rendersBeforePoll);
    expect(container.textContent).toContain('Background Task');
  });

  it('keeps list attention flags through an equal updatedAt background detail poll', async () => {
    const initial = makeSummary('s2', {
      title: 'Background Task',
      phase: 'agent_running',
      updatedAt: 200,
      pendingApproval: true,
      pendingQuestion: true,
    });
    const fixture = renderBackgroundPollFixture(
      initial,
      () =>
        makeSummary('s2', {
          title: 'Background Task',
          phase: 'agent_running',
          updatedAt: 200,
        }),
      { gateway: true },
    );

    await fixture.mount();
    const rendersBeforePoll = messageListRenderSpy.mock.calls.length;
    const row = () => container.querySelector('[data-managed-session-id="s2"]');
    expect(row()?.textContent).toContain(
      'Waiting for approval · User input needed',
    );

    for (const expectedPolls of [1, 2]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });

      expect(fixture.backgroundCalls()).toBe(expectedPolls);
      expect(row()?.textContent).toContain(
        'Waiting for approval · User input needed',
      );
      expect(messageListRenderSpy.mock.calls.length).toBe(rendersBeforePoll);
    }
  });

  it('updates and re-renders when a background poll returns an equal updatedAt with a changed field', async () => {
    const initial = makeSummary('s2', {
      title: 'Background Task',
      phase: 'agent_running',
      updatedAt: 200,
    });
    const fixture = renderBackgroundPollFixture(initial, () =>
      makeSummary('s2', {
        title: 'Background Task Renamed',
        phase: 'completed',
        updatedAt: 200,
      }),
    );

    await fixture.mount();
    const rendersBeforePoll = messageListRenderSpy.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(fixture.backgroundCalls()).toBe(1);
    expect(messageListRenderSpy.mock.calls.length).toBeGreaterThan(
      rendersBeforePoll,
    );
    expect(container.textContent).toContain('Background Task Renamed');

    // Once phase transitions to completed, background polling stops.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(fixture.backgroundCalls()).toBe(1);
  });

  it('syncs the unfiltered catalog so the gateway list shows a background rename at an equal updatedAt', async () => {
    const initial = makeSummary('s2', {
      title: 'Stale Catalog Title',
      phase: 'agent_running',
      updatedAt: 200,
    });
    const fixture = renderBackgroundPollFixture(
      initial,
      () =>
        makeSummary('s2', {
          title: 'Fresh Catalog Title',
          phase: 'agent_running',
          updatedAt: 200,
        }),
      { gateway: true },
    );

    await fixture.mount();
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          'aside [aria-label="Search session titles"]',
        )!
        .click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain('Stale Catalog Title');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(fixture.backgroundCalls()).toBe(1);
    // The gateway search list seeds from the unfiltered catalog first and only
    // replaces an entry on a strictly newer updatedAt, so an equal-timestamp
    // rename is visible only if the poll also synced that catalog.
    expect(container.textContent).toContain('Fresh Catalog Title');
    expect(document.body.textContent).not.toContain('Stale Catalog Title');
  });

  it('ignores stale background poll responses with an older updatedAt without re-rendering', async () => {
    const initial = makeSummary('s2', {
      title: 'Fresh Title',
      phase: 'agent_running',
      updatedAt: 300,
    });
    const fixture = renderBackgroundPollFixture(initial, () =>
      makeSummary('s2', {
        title: 'Stale Title',
        phase: 'completed',
        updatedAt: 250,
      }),
    );

    await fixture.mount();
    const rendersBeforePoll = messageListRenderSpy.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(fixture.backgroundCalls()).toBe(1);
    expect(messageListRenderSpy.mock.calls.length).toBe(rendersBeforePoll);
    expect(container.textContent).toContain('Fresh Title');
    expect(container.textContent).not.toContain('Stale Title');
  });

  it('updates and re-renders when a background poll returns a newer updatedAt', async () => {
    const initial = makeSummary('s2', {
      title: 'Initial Title',
      phase: 'agent_running',
      updatedAt: 200,
    });
    const fixture = renderBackgroundPollFixture(initial, () =>
      makeSummary('s2', {
        title: 'Updated Title',
        phase: 'agent_running',
        updatedAt: 250,
      }),
    );

    await fixture.mount();
    const rendersBeforePoll = messageListRenderSpy.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(fixture.backgroundCalls()).toBe(1);
    expect(messageListRenderSpy.mock.calls.length).toBeGreaterThan(
      rendersBeforePoll,
    );
    expect(container.textContent).toContain('Updated Title');
  });
});
