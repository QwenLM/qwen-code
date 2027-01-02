// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { I18nProvider } from '../../i18n';
import { SessionRenameDialog } from '../dialogs/SessionRenameDialog';
import { SessionDetailsContent } from './SessionDetailsTooltip';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import {
  invalidateSessionTitleHistoryCache,
  isSessionTitleHistorySupported,
  pickTooltipPriorTitle,
  useSessionTitleHistory,
  type SessionTitleHistoryLoader,
  type SessionTitleHistoryResult,
} from './sessionTitleHistory';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

afterEach(() => {
  cleanup();
  invalidateSessionTitleHistoryCache();
});

const SAMPLE_HISTORY: SessionTitleHistoryResult = {
  sessionId: 'sess-1',
  current: {
    displayName: 'Off-topic worktree title',
    source: 'auto',
    updatedAt: '2027-01-01T03:39:36.000Z',
  },
  history: [
    {
      displayName: 'Midway manual title',
      source: 'manual',
      updatedAt: '2027-01-01T02:00:00.000Z',
    },
    {
      displayName: 'Local Managed Agent dogfooding goal',
      source: 'prompt',
      updatedAt: '2026-12-31T12:10:08.000Z',
    },
  ],
};

describe('sessionTitleHistory helpers', () => {
  it('checks capability flag and prefers earliest distinct prompt for tooltip', () => {
    expect(
      isSessionTitleHistorySupported({ features: ['session_title_history'] }),
    ).toBe(true);
    expect(isSessionTitleHistorySupported({ features: ['session_list'] })).toBe(
      false,
    );
    expect(isSessionTitleHistorySupported(undefined)).toBe(false);

    expect(
      pickTooltipPriorTitle(SAMPLE_HISTORY.history, 'Off-topic worktree title'),
    ).toMatchObject({
      displayName: 'Local Managed Agent dogfooding goal',
      source: 'prompt',
    });

    expect(
      pickTooltipPriorTitle(SAMPLE_HISTORY.history, undefined),
    ).toMatchObject({
      displayName: 'Local Managed Agent dogfooding goal',
      source: 'prompt',
    });
    expect(pickTooltipPriorTitle(SAMPLE_HISTORY.history, '')).toMatchObject({
      displayName: 'Local Managed Agent dogfooding goal',
    });

    // Falls back to newest distinct title when prompt matches current label.
    expect(
      pickTooltipPriorTitle(
        SAMPLE_HISTORY.history,
        'Local Managed Agent dogfooding goal',
      ),
    ).toMatchObject({
      displayName: 'Midway manual title',
      source: 'manual',
    });
  });
});

describe('SessionRenameDialog title history', () => {
  it('renders loaded title history entries and fills the input when clicked', async () => {
    const onChange = vi.fn();
    const loader = vi.fn(async () => SAMPLE_HISTORY);

    render(
      <I18nProvider language="en">
        <SessionRenameDialog
          value="Off-topic worktree title"
          busy={false}
          onChange={onChange}
          onSubmit={vi.fn()}
          onClose={vi.fn()}
          onLoadTitleHistory={loader}
          titleHistoryCacheKey="ws:sess-1:Off-topic worktree title"
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Title history')).toBeTruthy();
    });
    expect(loader).toHaveBeenCalledOnce();
    const promptBtn = screen.getByRole('button', {
      name: /Local Managed Agent dogfooding goal/,
    });
    fireEvent.click(promptBtn);
    expect(onChange).toHaveBeenCalledWith(
      'Local Managed Agent dogfooding goal',
    );
    expect(promptBtn.className).toContain('focus-visible:outline-2');
  });

  it('renders all source badges and clamps long history titles on click', async () => {
    const onChange = vi.fn();
    const longPrompt = 'P'.repeat(300);
    const loader = vi.fn(async () => ({
      sessionId: 'sess-badges',
      current: {
        displayName: 'Current title',
        source: 'manual' as const,
        updatedAt: null,
      },
      history: [
        {
          displayName: 'Manual history title',
          source: 'manual' as const,
          updatedAt: null,
        },
        {
          displayName: 'Auto history title',
          source: 'auto' as const,
          updatedAt: null,
        },
        {
          displayName: longPrompt,
          source: 'prompt' as const,
          updatedAt: null,
        },
      ],
    }));

    render(
      <I18nProvider language="en">
        <SessionRenameDialog
          value="Current title"
          busy={false}
          onChange={onChange}
          onSubmit={vi.fn()}
          onClose={vi.fn()}
          onLoadTitleHistory={loader}
          titleHistoryCacheKey="ws:sess-badges:Current title"
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Title history')).toBeTruthy();
    });
    expect(screen.getAllByText('Manual').length).toBeGreaterThan(0);
    expect(screen.getByText('Auto')).toBeTruthy();
    expect(screen.getByText('Original prompt')).toBeTruthy();
    const longBtn = screen.getByRole('button', {
      name: new RegExp(longPrompt),
    });
    fireEvent.click(longBtn);
    expect(onChange).toHaveBeenCalledWith('P'.repeat(256));
  });
});

describe('SessionDetailsContent prior title', () => {
  it('lazily loads and renders original prompt and auto badge, reusing cache on reopen', async () => {
    const loader = vi.fn(async () => SAMPLE_HISTORY);
    const onOpenTitleHistory = vi.fn();
    const session: DaemonSessionSummary = {
      sessionId: 'sess-1',
      displayName: 'Off-topic worktree title',
      titleSource: 'auto',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;

    const { rerender } = render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          onOpenTitleHistory={onOpenTitleHistory}
          resetSignal={true}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByText('Local Managed Agent dogfooding goal'),
      ).toBeTruthy();
    });
    expect(loader).toHaveBeenCalledOnce();
    fireEvent.click(
      screen.getByRole('button', {
        name: /Local Managed Agent dogfooding goal/,
      }),
    );
    expect(onOpenTitleHistory).toHaveBeenCalledOnce();
    expect(screen.getByText('Auto')).toBeTruthy();

    // Closing and reopening with same label reuses the cache without re-fetching.
    rerender(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          resetSignal={false}
        />
      </I18nProvider>,
    );
    rerender(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          resetSignal={true}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(
        screen.getByText('Local Managed Agent dogfooding goal'),
      ).toBeTruthy();
    });
    expect(loader).toHaveBeenCalledOnce();
  });

  it('keeps a readOnly row actionable and derives the auto badge from history', async () => {
    const loader = vi.fn(async () => SAMPLE_HISTORY);
    const onOpenTitleHistory = vi.fn();
    const session: DaemonSessionSummary = {
      sessionId: 'sess-2',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;

    render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          readOnly
          onLoadTitleHistory={loader}
          onOpenTitleHistory={onOpenTitleHistory}
          resetSignal={true}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByText('Local Managed Agent dogfooding goal'),
      ).toBeTruthy();
    });
    const priorButton = screen.getByRole('button', {
      name: /Local Managed Agent dogfooding goal/,
    });
    expect(priorButton.className).toContain('sessionDetailsRowButton');
    fireEvent.click(priorButton);
    expect(onOpenTitleHistory).toHaveBeenCalledOnce();
    expect(screen.getByText('Auto')).toBeTruthy();
  });

  it('does not restart an in-flight load when the parent recreates the loader', async () => {
    let resolveFirst!: (value: SessionTitleHistoryResult) => void;
    const firstLoader = vi.fn(
      () =>
        new Promise<SessionTitleHistoryResult>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const secondLoader = vi.fn(async () => SAMPLE_HISTORY);
    const session: DaemonSessionSummary = {
      sessionId: 'sess-3',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;

    const renderContent = (loader: typeof firstLoader) => (
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          resetSignal={true}
        />
      </I18nProvider>
    );

    const { rerender } = render(renderContent(firstLoader));
    await waitFor(() => {
      expect(firstLoader).toHaveBeenCalledOnce();
    });

    rerender(renderContent(secondLoader));
    expect(secondLoader).not.toHaveBeenCalled();

    await act(async () => {
      resolveFirst(SAMPLE_HISTORY);
    });
    await waitFor(() => {
      expect(
        screen.getByText('Local Managed Agent dogfooding goal'),
      ).toBeTruthy();
    });
    expect(secondLoader).not.toHaveBeenCalled();
  });

  it('does not show the previous session history while a new session loads', async () => {
    const loadedSession: DaemonSessionSummary = {
      sessionId: 'sess-4',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;
    const pendingSession: DaemonSessionSummary = {
      sessionId: 'sess-5',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:40:36.000Z',
    } as DaemonSessionSummary;
    const loadedLoader = vi.fn(async () => SAMPLE_HISTORY);
    let resolvePending!: (value: SessionTitleHistoryResult) => void;
    const pendingLoader = vi.fn(
      () =>
        new Promise<SessionTitleHistoryResult>((resolve) => {
          resolvePending = resolve;
        }),
    );

    const { rerender } = render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={loadedSession}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loadedLoader}
          resetSignal={true}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(
        screen.getByText('Local Managed Agent dogfooding goal'),
      ).toBeTruthy();
    });

    rerender(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={pendingSession}
          label="Another session title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={pendingLoader}
          resetSignal={true}
        />
      </I18nProvider>,
    );

    expect(pendingLoader).toHaveBeenCalledOnce();
    expect(
      screen.queryByText('Local Managed Agent dogfooding goal'),
    ).toBeNull();

    await act(async () => {
      resolvePending({
        sessionId: 'sess-5',
        current: {
          displayName: 'Another session title',
          source: 'manual',
          updatedAt: null,
        },
        history: [
          {
            displayName: 'Another session original prompt',
            source: 'prompt',
            updatedAt: null,
          },
        ],
      });
    });
    await waitFor(() => {
      expect(screen.getByText('Another session original prompt')).toBeTruthy();
    });
  });

  it('shows the Auto badge from session titleSource without a loader and hides it otherwise', () => {
    const autoSession: DaemonSessionSummary = {
      sessionId: 'sess-auto',
      titleSource: 'auto',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;
    render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={autoSession}
          label="Auto titled session"
          time="1m"
          completedUnread={false}
        />
      </I18nProvider>,
    );
    expect(screen.getByText('Auto')).toBeTruthy();

    cleanup();
    const manualSession: DaemonSessionSummary = {
      sessionId: 'sess-manual',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;
    render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={manualSession}
          label="Manual titled session"
          time="1m"
          completedUnread={false}
        />
      </I18nProvider>,
    );
    expect(screen.queryByText('Auto')).toBeNull();
  });

  it('calls onActionTriggered before opening title history and tolerates a missing callback', async () => {
    const order: string[] = [];
    const loader = vi.fn(async () => SAMPLE_HISTORY);
    const session: DaemonSessionSummary = {
      sessionId: 'sess-order',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;
    render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          onOpenTitleHistory={() => order.push('open')}
          onActionTriggered={() => order.push('action')}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(
        screen.getByText('Local Managed Agent dogfooding goal'),
      ).toBeTruthy();
    });
    fireEvent.click(
      screen.getByRole('button', {
        name: /Local Managed Agent dogfooding goal/,
      }),
    );
    expect(order).toEqual(['action', 'open']);

    cleanup();
    render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
        />
      </I18nProvider>,
    );
  });

  it('starts loading when onLoadTitleHistory arrives on a later render', async () => {
    const loader = vi.fn(async () => SAMPLE_HISTORY);
    const session: DaemonSessionSummary = {
      sessionId: 'sess-late-loader',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;
    const { rerender } = render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          resetSignal={true}
        />
      </I18nProvider>,
    );
    expect(loader).not.toHaveBeenCalled();

    rerender(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          resetSignal={true}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(loader).toHaveBeenCalledOnce();
      expect(
        screen.getByText('Local Managed Agent dogfooding goal'),
      ).toBeTruthy();
    });
  });

  it('clears loading on a rejected load and retries when reopened', async () => {
    const loader = vi
      .fn<SessionTitleHistoryLoader>()
      .mockRejectedValueOnce(new Error('403'))
      .mockResolvedValueOnce(SAMPLE_HISTORY);
    const session: DaemonSessionSummary = {
      sessionId: 'sess-reject',
      workspaceCwd: '/repo',
      updatedAt: '2027-01-01T03:39:36.000Z',
    } as DaemonSessionSummary;
    const { rerender } = render(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          resetSignal={true}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(loader).toHaveBeenCalledOnce();
    });
    expect(
      screen.queryByText('Local Managed Agent dogfooding goal'),
    ).toBeNull();

    rerender(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          resetSignal={false}
        />
      </I18nProvider>,
    );
    rerender(
      <I18nProvider language="en">
        <SessionDetailsContent
          session={session}
          label="Off-topic worktree title"
          time="1m"
          completedUnread={false}
          onLoadTitleHistory={loader}
          resetSignal={true}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(2);
      expect(
        screen.getByText('Local Managed Agent dogfooding goal'),
      ).toBeTruthy();
    });
  });

  it('never renders the previous cache key result synchronously after a key switch', async () => {
    function Probe({
      cacheKey,
      loader,
    }: {
      cacheKey: string;
      loader: SessionTitleHistoryLoader;
    }) {
      const { result } = useSessionTitleHistory(loader, cacheKey, true);
      return (
        <div>
          {result
            ? result.history.map((entry) => entry.displayName).join('|')
            : 'empty'}
        </div>
      );
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const loaderA = vi.fn(async () => SAMPLE_HISTORY);
    act(() => {
      flushSync(() => {
        root.render(
          <Probe cacheKey="ws:sess-key-a:title-a" loader={loaderA} />,
        );
      });
    });
    await waitFor(() => {
      expect(container.textContent).toContain(
        'Local Managed Agent dogfooding goal',
      );
    });

    const loaderB: SessionTitleHistoryLoader = vi.fn(
      () => new Promise<SessionTitleHistoryResult>(() => {}),
    );
    flushSync(() => {
      root.render(<Probe cacheKey="ws:sess-key-b:title-b" loader={loaderB} />);
    });
    expect(container.textContent).not.toContain(
      'Local Managed Agent dogfooding goal',
    );
    expect(container.textContent).toBe('empty');

    act(() => {
      root.unmount();
    });
    container.remove();
  });
});
