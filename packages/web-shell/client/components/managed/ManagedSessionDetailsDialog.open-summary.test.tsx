// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Snapshot settling for an already-open Session details target.
 *
 * The attention merge in `resolveManagedDetailsSession` returns a fresh object
 * on every render, so an identity check in the snapshot effect re-armed itself
 * forever whenever the detail endpoint (which does not project attention)
 * disagreed with a list row (which always projects it). These cases pin that
 * opening details terminates and that a later attention change still lands.
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import { useManagedSessionDetails } from './ManagedSessionDetailsDialog';

const STABLE_PROVIDER = {};
const STABLE_LABELS = new Map<string, string>();
const STABLE_OPEN_SUMMARY = summary();

function summary(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 's1',
    title: 'Task',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    workspace: { workspaceId: 'ws', cwdRelative: '.' },
    ...overrides,
  };
}

it('settles the snapshot for an open session instead of looping, and still tracks attention changes', async () => {
  let renders = 0;
  let details: ReturnType<typeof useManagedSessionDetails> | undefined;

  function Probe({ rows }: { rows: readonly ManagedAgentSessionSummary[] }) {
    renders += 1;
    // A re-armed snapshot effect blocks the event loop, so vitest's timeout
    // can never fire; failing here turns the hang into a readable failure.
    if (renders > 50) throw new Error('render loop while opening details');
    details = useManagedSessionDetails({
      sessions: rows,
      searchSessions: rows,
      archivedSessions: [],
      // /sessions/get does not project attention, so the open summary lacks it
      // while every list row carries explicit booleans.
      openSummary: STABLE_OPEN_SUMMARY,
      activeSessionId: undefined,
      provider: STABLE_PROVIDER,
      clientId: 'c1',
      workspaceLabels: STABLE_LABELS,
      isSessionListed: (id) => rows.some((row) => row.sessionId === id),
      getPrActions: () => ({}),
    });
    return (
      <>
        <button type="button" onClick={() => details?.openDetails(rows[0]!)}>
          open
        </button>
        {details?.dialog}
      </>
    );
  }

  const rows = [summary({ pendingApproval: false, pendingQuestion: false })];
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe rows={rows} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(details?.dialog).toBeDefined();
    expect(renders).toBeLessThan(10);
    // The dialog must be wired to the session that was opened, not just exist.
    const dialog = document.querySelector(
      '[data-web-shell-session-details-dialog]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('s1');

    const settled = renders;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe
            rows={[summary({ pendingApproval: true, pendingQuestion: true })]}
          />
        </I18nProvider>,
      );
    });
    expect(renders).toBeGreaterThan(settled);
    expect(renders - settled).toBeLessThan(10);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it('closes once the session stays gone past the grace window', async () => {
  vi.useFakeTimers();
  let details: ReturnType<typeof useManagedSessionDetails> | undefined;
  function Probe({ rows }: { rows: ManagedAgentSessionSummary[] }) {
    details = useManagedSessionDetails({
      sessions: rows,
      searchSessions: rows,
      archivedSessions: [],
      listsComplete: true,
      // The selected session keeps its last /sessions/get summary after a
      // delete elsewhere, so presence must come from the lists.
      openSummary: STABLE_OPEN_SUMMARY,
      activeSessionId: undefined,
      provider: STABLE_PROVIDER,
      clientId: 'c1',
      workspaceLabels: STABLE_LABELS,
      isSessionListed: (id) => rows.some((row) => row.sessionId === id),
      getPrActions: () => ({}),
    });
    return (
      <>
        <button
          type="button"
          onClick={() => details?.openDetails(rows[0]!, null)}
        >
          open
        </button>
        {details.dialog}
      </>
    );
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe rows={[summary()]} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-web-shell-session-details-dialog]'),
    ).not.toBeNull();

    // Both lists lose the session; a refetch would finish well inside the grace.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe rows={[]} />
        </I18nProvider>,
      );
    });
    expect(
      document.querySelector('[data-web-shell-session-details-dialog]'),
    ).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(8_000);
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-web-shell-session-details-dialog]'),
    ).toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});

it('keeps the dialog when the list has more pages to load', async () => {
  vi.useFakeTimers();
  let details: ReturnType<typeof useManagedSessionDetails> | undefined;
  function Probe({ rows }: { rows: ManagedAgentSessionSummary[] }) {
    details = useManagedSessionDetails({
      sessions: rows,
      searchSessions: rows,
      archivedSessions: [],
      listsComplete: false,
      openSummary: STABLE_OPEN_SUMMARY,
      activeSessionId: undefined,
      provider: STABLE_PROVIDER,
      clientId: 'c1',
      workspaceLabels: STABLE_LABELS,
      isSessionListed: (id) => rows.some((row) => row.sessionId === id),
      getPrActions: () => ({}),
    });
    return (
      <>
        <button
          type="button"
          onClick={() => details?.openDetails(rows[0]!, null)}
        >
          open
        </button>
        {details.dialog}
      </>
    );
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe rows={[summary()]} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    // A page-2 row leaves the loaded page on a refresh; it is not deleted.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe rows={[]} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(20_000);
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-web-shell-session-details-dialog]'),
    ).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});

it('does not close when no caller declared the lists complete', async () => {
  vi.useFakeTimers();
  let details: ReturnType<typeof useManagedSessionDetails> | undefined;
  function Probe({ rows }: { rows: ManagedAgentSessionSummary[] }) {
    // `listsComplete` is omitted on purpose: an undeclared completeness must
    // not be read as proof that a missing row was deleted.
    details = useManagedSessionDetails({
      sessions: rows,
      searchSessions: rows,
      archivedSessions: [],
      openSummary: STABLE_OPEN_SUMMARY,
      activeSessionId: undefined,
      provider: STABLE_PROVIDER,
      clientId: 'c1',
      workspaceLabels: STABLE_LABELS,
      isSessionListed: (id) => rows.some((row) => row.sessionId === id),
      getPrActions: () => ({}),
    });
    return (
      <>
        <button
          type="button"
          onClick={() => details?.openDetails(rows[0]!, null)}
        >
          open
        </button>
        {details.dialog}
      </>
    );
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe rows={[summary()]} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe rows={[]} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(20_000);
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-web-shell-session-details-dialog]'),
    ).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});

it.each(['row', 'nav', 'archive'])(
  'restores focus in the opening sidebar after trigger removal (%s)',
  async (fallback) => {
    const rows = [summary({ pendingApproval: false, pendingQuestion: false })];
    const archived = fallback === 'archive';

    function Probe({ refresh }: { refresh: boolean }) {
      const details = useManagedSessionDetails({
        sessions: archived ? [] : rows,
        archivedSessions: archived ? rows : [],
        provider: STABLE_PROVIDER,
        workspaceLabels: STABLE_LABELS,
        isSessionListed: () => !archived,
        getPrActions: () => ({}),
      });
      const content = (
        <>
          {!refresh && (
            <button
              type="button"
              onClick={(event) =>
                details.openDetails(rows[0]!, event.currentTarget)
              }
            >
              open
            </button>
          )}
          {fallback !== 'nav' && (
            <div data-managed-session-id="s1" role="button" tabIndex={0}>
              row
            </div>
          )}
        </>
      );
      return (
        <>
          <nav data-managed-sessions-nav tabIndex={-1}>
            <div data-managed-session-id="s1" role="button" tabIndex={0}>
              other shell
            </div>
          </nav>
          {archived ? (
            <div
              key={Number(refresh)}
              ref={details.archivedNavRef}
              data-managed-archived-sessions
              tabIndex={-1}
            >
              {content}
            </div>
          ) : (
            <nav data-managed-sessions-nav tabIndex={-1}>
              {content}
            </nav>
          )}
          {details.dialog}
        </>
      );
    }

    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const render = (refresh: boolean) =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            <Probe refresh={refresh} />
          </I18nProvider>,
        );
      });
    try {
      await render(false);
      await act(async () => container.querySelector('button')!.click());
      expect(
        document.querySelector('[data-web-shell-session-details-dialog]'),
      ).not.toBeNull();
      await render(true);
      const nav = container.children[1]!;
      const expected =
        fallback === 'nav'
          ? nav
          : nav.querySelector('[data-managed-session-id]');
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(document.activeElement).toBe(expected);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  },
);
