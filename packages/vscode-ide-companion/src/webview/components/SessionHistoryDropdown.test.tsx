/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SessionHistoryDropdown } from './SessionHistoryDropdown.js';
import { createChromeStrings } from '../strings.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const t = createChromeStrings('en');

function makeSession(
  sessionId: string,
  displayName: string,
): DaemonSessionSummary {
  const stamp = new Date().toISOString();
  return {
    sessionId,
    workspaceCwd: '/workspace',
    displayName,
    createdAt: stamp,
    updatedAt: stamp,
  };
}

const mounted: Array<{ container: HTMLElement; root: Root }> = [];

async function renderDropdown(hasMore = false) {
  const onClose = vi.fn();
  const onLoadMore = vi.fn();
  const onSelect = vi.fn();
  const onRename = vi.fn(async () => {});
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <SessionHistoryDropdown
        t={t}
        sessions={[makeSession('s1', 'First'), makeSession('s2', 'Second')]}
        currentSessionId="s1"
        searchQuery=""
        loading={false}
        hasMore={hasMore}
        onSearchChange={() => {}}
        onSelect={onSelect}
        onRename={onRename}
        onDelete={async () => {}}
        onLoadMore={onLoadMore}
        onClose={onClose}
      />,
    );
    await Promise.resolve();
  });
  mounted.push({ container, root });
  return { container, onClose, onLoadMore };
}

afterEach(() => {
  for (const { container, root } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe('SessionHistoryDropdown focus management', () => {
  it('restores focus inside the dialog when a rename ends, keeping Escape working', async () => {
    const { container, onClose } = await renderDropdown();

    const row = container.querySelector(
      '[data-session-id="s2"]',
    ) as HTMLElement;
    const renameButton = row.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      renameButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const input = row.querySelector('input') as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    // Commit the rename with Enter (the input blurs and unmounts).
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });

    // Focus must be back inside the dialog — otherwise Escape and the Tab
    // trap die with the unmounted input.
    const dialog = document.getElementById('qwen-session-history');
    expect(dialog).not.toBeNull();
    expect(dialog?.contains(document.activeElement)).toBe(true);

    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('still closes on Escape when focus has fallen to <body>', async () => {
    const { onClose } = await renderDropdown();

    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('pulls focus back into the dialog when Tab is pressed with focus outside', async () => {
    await renderDropdown();

    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement).toBe(outside);

    await act(async () => {
      outside.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });

    const dialog = document.getElementById('qwen-session-history');
    expect(dialog?.contains(document.activeElement)).toBe(true);
    outside.remove();
  });
});

describe('SessionHistoryDropdown pagination', () => {
  it('offers a focusable load-more control without requiring scroll overflow', async () => {
    const { container, onLoadMore } = await renderDropdown(true);
    expect(container.querySelector('[data-session-source]')).toBeNull();
    const loadMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t('session.loadMore'),
    );
    expect(loadMore).toBeDefined();
    loadMore!.focus();
    expect(document.activeElement).toBe(loadMore);
    await act(async () => loadMore!.click());
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });
});

describe('SessionHistoryDropdown calendar-week grouping', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function sessionAt(sessionId: string, updatedAt: Date): DaemonSessionSummary {
    const stamp = updatedAt.toISOString();
    return {
      sessionId,
      workspaceCwd: '/workspace',
      displayName: sessionId,
      createdAt: stamp,
      updatedAt: stamp,
    };
  }

  async function renderWithSessions(sessions: DaemonSessionSummary[]) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <SessionHistoryDropdown
          t={t}
          sessions={sessions}
          searchQuery=""
          loading={false}
          hasMore={false}
          onSearchChange={() => {}}
          onSelect={() => {}}
          onRename={async () => {}}
          onDelete={async () => {}}
          onLoadMore={() => {}}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
    });
    mounted.push({ container, root });
    return container;
  }

  function groupLabels(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll('[role="group"]')).map(
      (group) => group.getAttribute('aria-label') ?? '',
    );
  }

  it('buckets a Saturday session as older on the following Monday', async () => {
    // Monday 2026-11-02: a rolling 168h window would still call last Saturday
    // "this week", but the calendar week started today.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 2, 12));

    const container = await renderWithSessions([
      sessionAt('last-saturday', new Date(2026, 9, 31, 12)),
    ]);

    const labels = groupLabels(container);
    expect(labels).not.toContain(t('group.thisWeek'));
    expect(labels).toContain(t('group.older'));
    const row = container.querySelector('[data-session-id="last-saturday"]');
    expect(row?.closest('[role="group"]')?.getAttribute('aria-label')).toBe(
      t('group.older'),
    );
  });

  it('keeps a Wednesday session in this week on the following Friday', async () => {
    // Positive control: the This Week bucket still exists mid-week, so the
    // Monday assertion above cannot pass merely because the group never shows.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 6, 12));

    const container = await renderWithSessions([
      sessionAt('wednesday', new Date(2026, 10, 4, 12)),
    ]);

    const labels = groupLabels(container);
    expect(labels).toContain(t('group.thisWeek'));
    const row = container.querySelector('[data-session-id="wednesday"]');
    expect(row?.closest('[role="group"]')?.getAttribute('aria-label')).toBe(
      t('group.thisWeek'),
    );
  });
});

describe('SessionHistoryDropdown transcript search', () => {
  // Debounce only; Date stays real so the date buckets keep working.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function renderSearch(props: {
    searchQuery: string;
    onSearchTranscripts: (
      query: string,
      signal: AbortSignal,
    ) => Promise<
      ReadonlyArray<{ session: DaemonSessionSummary; snippet: string }>
    >;
    sessions?: DaemonSessionSummary[];
  }) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const defaultSessions = [
      makeSession('s1', 'First'),
      makeSession('s2', 'Second'),
    ];
    const render = async (
      searchQuery: string,
      sessions: DaemonSessionSummary[] = props.sessions ?? defaultSessions,
    ) => {
      await act(async () => {
        root.render(
          <SessionHistoryDropdown
            t={t}
            sessions={sessions}
            currentSessionId="s1"
            searchQuery={searchQuery}
            loading={false}
            hasMore={false}
            onSearchChange={() => {}}
            onSelect={() => {}}
            onRename={async () => {}}
            onDelete={async () => {}}
            onLoadMore={() => {}}
            onClose={() => {}}
            onSearchTranscripts={props.onSearchTranscripts}
          />,
        );
        await Promise.resolve();
      });
    };
    mounted.push({ container, root });
    return render(props.searchQuery, props.sessions).then(() => ({
      container,
      render,
    }));
  }

  it('adds transcript matches and shows the matching snippet', async () => {
    const onSearchTranscripts = vi.fn(async () => [
      { session: makeSession('s2', 'Second'), snippet: 'needle in the body' },
    ]);
    const { container } = await renderSearch({
      searchQuery: 'needle',
      onSearchTranscripts,
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    // s1 matches neither the name nor the scan.
    expect(container.querySelector('[data-session-id="s1"]')).toBeNull();
    const row = container.querySelector('[data-session-id="s2"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('needle in the body');
    expect(onSearchTranscripts).toHaveBeenCalledTimes(1);
  });

  it('adds a matching session that is not on the loaded page', async () => {
    const onSearchTranscripts = vi.fn(async () => [
      { session: makeSession('s9', 'Older thread'), snippet: 'needle here' },
    ]);
    const { container } = await renderSearch({
      searchQuery: 'needle',
      onSearchTranscripts,
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    const row = container.querySelector('[data-session-id="s9"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('needle here');
  });

  it('drops a scan whose query was replaced before it resolved', async () => {
    const pending: Array<
      (hits: Array<{ session: DaemonSessionSummary; snippet: string }>) => void
    > = [];
    const onSearchTranscripts = vi.fn(
      () =>
        new Promise<Array<{ session: DaemonSessionSummary; snippet: string }>>(
          (resolve) => {
            pending.push(resolve);
          },
        ),
    );
    const { container, render } = await renderSearch({
      searchQuery: 'ab',
      onSearchTranscripts,
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(pending).toHaveLength(1);

    await render('abc');
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(pending).toHaveLength(2);

    // The stale scan resolves after its controller was aborted.
    await act(async () => {
      pending[0]?.([
        { session: makeSession('s2', 'Second'), snippet: 'stale hit' },
      ]);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-session-id="s2"]')).toBeNull();

    await act(async () => {
      pending[1]?.([
        { session: makeSession('s1', 'First'), snippet: 'fresh hit' },
      ]);
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-session-id="s1"]')?.textContent,
    ).toContain('fresh hit');
  });

  it('clamps the daemon query to the route limit', async () => {
    const onSearchTranscripts = vi.fn(async () => []);
    const longQuery = 'x'.repeat(260);
    await renderSearch({ searchQuery: longQuery, onSearchTranscripts });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(onSearchTranscripts).toHaveBeenCalledTimes(1);
    const calledQuery = (
      onSearchTranscripts.mock.calls[0] as unknown[] | undefined
    )?.[0];
    expect(typeof calledQuery).toBe('string');
    expect((calledQuery as string).length).toBe(200);
  });

  it('matches a display name against the clamped query, not the raw query', async () => {
    const onSearchTranscripts = vi.fn(async () => []);
    // A name containing only the clamped 200-character prefix must still
    // match a 220-character query: the name branch and the scan share one
    // normalized key.
    const { container } = await renderSearch({
      searchQuery: 'x'.repeat(220),
      onSearchTranscripts,
      sessions: [makeSession('s1', 'x'.repeat(200))],
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(container.querySelector('[data-session-id="s1"]')).not.toBeNull();
  });

  it('keeps display-name matches when the daemon search fails', async () => {
    const onSearchTranscripts = vi.fn(async () => {
      throw new Error('404');
    });
    const { container } = await renderSearch({
      searchQuery: 'fir',
      onSearchTranscripts,
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(container.querySelector('[data-session-id="s1"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="s2"]')).toBeNull();
  });

  it('skips the scan for a single character and runs for two', async () => {
    const onSearchTranscripts = vi.fn(async () => []);
    const { render } = await renderSearch({
      searchQuery: 'a',
      onSearchTranscripts,
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(onSearchTranscripts).not.toHaveBeenCalled();

    await render('ab');
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(onSearchTranscripts).toHaveBeenCalledTimes(1);
    const called = (
      onSearchTranscripts.mock.calls[0] as unknown[] | undefined
    )?.[0];
    expect(typeof called).toBe('string');
    expect(called).toBe('ab');
  });

  it('drops a trailing lead surrogate split by the query clamp', async () => {
    const onSearchTranscripts = vi.fn(async () => []);
    const query = 'x'.repeat(199) + '😀';
    await renderSearch({ searchQuery: query, onSearchTranscripts });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(onSearchTranscripts).toHaveBeenCalledTimes(1);
    const called = (
      onSearchTranscripts.mock.calls[0] as unknown[] | undefined
    )?.[0] as string;
    const lastUnit = called.charCodeAt(called.length - 1);
    expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff).toBe(false);
    expect(called.length).toBeLessThanOrEqual(200);
  });

  it('prefers the live catalog over a stale hit after a rename', async () => {
    const onSearchTranscripts = vi.fn(async () => [
      { session: makeSession('s2', 'Second'), snippet: 'hit here' },
    ]);
    const { container, render } = await renderSearch({
      searchQuery: 'hit',
      onSearchTranscripts,
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    // Re-render with s2 renamed; the stale hit still carries "Second".
    await render('hit', [
      makeSession('s1', 'First'),
      makeSession('s2', 'Renamed'),
    ]);
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    const text = container.querySelector('[data-session-id="s2"]')?.textContent;
    expect(text).toContain('Renamed');
    expect(text).not.toContain('Second');
  });

  it('drops a deleted matched row when the catalog changes', async () => {
    const onSearchTranscripts = vi
      .fn()
      .mockResolvedValueOnce([
        { session: makeSession('s2', 'Second'), snippet: 'hit here' },
      ])
      .mockResolvedValue([]);
    const { container, render } = await renderSearch({
      searchQuery: 'hit',
      onSearchTranscripts,
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-session-id="s2"]')).not.toBeNull();

    // Re-render with s2 removed from the catalog; the re-scan no longer
    // returns it, so the row must not survive on the stale snapshot.
    await render('hit', [makeSession('s1', 'First')]);
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-session-id="s2"]')).toBeNull();
  });

  it('keeps settled hits across a catalog refresh that preserves membership', async () => {
    const onSearchTranscripts = vi.fn(async () => [
      { session: makeSession('s2', 'Second'), snippet: 'hit here' },
    ]);
    const { container, render } = await renderSearch({
      searchQuery: 'hit',
      onSearchTranscripts,
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-session-id="s2"]')?.textContent,
    ).toContain('hit here');

    // A new array with the same ids (a rename or a same-membership refresh)
    // must not blank the settled hit or schedule a redundant re-scan.
    await render('hit', [
      makeSession('s1', 'First'),
      makeSession('s2', 'Second'),
    ]);

    expect(
      container.querySelector('[data-session-id="s2"]')?.textContent,
    ).toContain('hit here');
    expect(onSearchTranscripts).toHaveBeenCalledTimes(1);
  });

  it('holds the empty state while a scan is still pending', async () => {
    const onSearchTranscripts = vi.fn(
      () =>
        new Promise<Array<{ session: DaemonSessionSummary; snippet: string }>>(
          () => {},
        ),
    );
    const { container } = await renderSearch({
      searchQuery: 'needle',
      onSearchTranscripts,
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain(t('session.emptyFiltered'));
    expect(container.querySelector('[role="status"]')).not.toBeNull();
  });

  it('keeps the scanning gate closed after a superseded scan resolves', async () => {
    const pending: Array<
      (hits: Array<{ session: DaemonSessionSummary; snippet: string }>) => void
    > = [];
    const onSearchTranscripts = vi.fn(
      () =>
        new Promise<Array<{ session: DaemonSessionSummary; snippet: string }>>(
          (resolve) => {
            pending.push(resolve);
          },
        ),
    );
    const { container, render } = await renderSearch({
      searchQuery: 'ab',
      onSearchTranscripts,
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(pending).toHaveLength(1);

    // A new keystroke aborts scan A and starts a fresh debounce for scan B.
    await render('abc');

    // Scan A settles after its controller was aborted; the real helper
    // resolves `[]` on abort rather than rejecting, so `.then` still runs.
    await act(async () => {
      pending[0]?.([]);
      await Promise.resolve();
    });

    // Scan B's timer has not fired yet, so the superseded settle must not
    // clear `scanning`: no empty state and the spinner stays put.
    expect(container.textContent).not.toContain(t('session.emptyFiltered'));
    expect(container.querySelector('[role="status"]')).not.toBeNull();
  });

  it('reopens the scanning gate when the query drops below the minimum length', async () => {
    const onSearchTranscripts = vi.fn(
      () =>
        new Promise<Array<{ session: DaemonSessionSummary; snippet: string }>>(
          () => {},
        ),
    );
    const { container, render } = await renderSearch({
      searchQuery: 'ab',
      onSearchTranscripts,
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    // Shortening below the two-character minimum aborts the scan and
    // schedules no replacement, so the gate must reopen instead of leaving
    // the spinner stuck forever.
    await render('a');

    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).toContain(t('session.emptyFiltered'));
  });

  it('keeps a pinned session ahead of a newer unpinned match', async () => {
    const onSearchTranscripts = vi.fn(async () => []);
    const older = new Date();
    older.setHours(10, 0, 0, 0);
    const newer = new Date();
    newer.setHours(11, 0, 0, 0);
    const pinned: DaemonSessionSummary = {
      ...makeSession('s1', 'needle one'),
      createdAt: older.toISOString(),
      updatedAt: older.toISOString(),
      isPinned: true,
    };
    const unpinned: DaemonSessionSummary = {
      ...makeSession('s2', 'needle two'),
      createdAt: newer.toISOString(),
      updatedAt: newer.toISOString(),
    };
    const { container } = await renderSearch({
      searchQuery: 'needle',
      onSearchTranscripts,
      sessions: [unpinned, pinned],
    });

    const ids = Array.from(container.querySelectorAll('[data-session-id]')).map(
      (row) => row.getAttribute('data-session-id'),
    );
    expect(ids.indexOf('s1')).toBeLessThan(ids.indexOf('s2'));
  });
});

describe('SessionHistoryDropdown truncation notice', () => {
  it('announces the truncation notice through a live region', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <SessionHistoryDropdown
          t={t}
          sessions={[makeSession('s1', 'First')]}
          searchQuery=""
          loading={false}
          hasMore={false}
          notice={t('session.historyIncomplete')}
          onSearchChange={() => {}}
          onSelect={() => {}}
          onRename={async () => {}}
          onDelete={async () => {}}
          onLoadMore={() => {}}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
    });
    mounted.push({ container, root });

    const status = container.querySelector(
      '#qwen-session-history [role="status"]',
    );
    expect(status?.textContent).toContain(t('session.historyIncomplete'));
  });
});
