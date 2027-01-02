// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Row-level completion marker for Managed sessions.
 *
 * Local rows show an unread dot the moment a background session finishes;
 * hover-only rendering would leave the sidebar unchanged until the pointer
 * happens to pass over the row.
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import {
  ManagedCompactSessionRow,
  ManagedSessionUnreadSlot,
} from './ManagedSessionUnreadSlot';

afterEach(() => {
  document.body.replaceChildren();
});

function session(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 's1',
    title: 'Task',
    phase: 'completed',
    lifecycleStatus: 'active',
    createdAt: 1,
    updatedAt: 2,
    runtimeReady: true,
    workspace: { workspaceId: 'ws', cwdRelative: '.' },
    ...overrides,
  } as ManagedAgentSessionSummary;
}

async function renderRow(row: ManagedAgentSessionSummary, unread: boolean) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedSessionNavigationRow
          session={row}
          active={false}
          workspaceLabel="Repo"
          completedUnread={unread}
          onSelect={vi.fn()}
        />
      </I18nProvider>,
    );
  });
  return { container, root };
}

it('marks a finished row unread without waiting for hover', async () => {
  const { container, root } = await renderRow(session(), true);
  try {
    const dot = container.querySelector(
      '[data-web-shell-session-completed-unread]',
    );
    expect(dot).not.toBeNull();
    expect(dot?.closest('[data-managed-session-id="s1"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('keeps the running ring instead of the unread dot while the turn runs', async () => {
  const { container, root } = await renderRow(
    session({ phase: 'agent_running' }),
    true,
  );
  try {
    expect(
      container.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('names the finished state on a compact row for assistive tech', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedCompactSessionRow
            sessionId="s1"
            title="Task"
            stateLabel="Completed"
            active={false}
            unread
            onSelect={vi.fn()}
            actions={null}
          />
        </I18nProvider>,
      );
    });
    const row = container.querySelector<HTMLElement>(
      '[data-managed-session-id="s1"]',
    );
    // The title stays the accessible name's prefix, so title-anchored
    // locators keep matching.
    expect(row?.textContent?.startsWith('Task')).toBe(true);
    expect(row?.textContent).toContain('Finished');
    // The dot itself stays decorative so it is not announced separately.
    expect(
      row
        ?.querySelector('[data-managed-unread-slot]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it('does not repeat the completion word when the state label already says it', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedCompactSessionRow
            sessionId="s1"
            title="Task"
            // Russian renders both keys as "Завершено"; the row must not spell
            // the same word twice.
            stateLabel="Finished"
            active={false}
            unread
            onSelect={vi.fn()}
            actions={null}
          />
        </I18nProvider>,
      );
    });
    const row = container.querySelector<HTMLElement>(
      '[data-managed-session-id="s1"]',
    );
    expect(row?.textContent).toBe('TaskFinished');
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it('reserves the compact row slot even without a marker', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionUnreadSlot unread={false} />
        </I18nProvider>,
      );
    });
    const slot = container.firstElementChild as HTMLElement;
    expect(slot.className).toContain('w-4');
    expect(slot.getAttribute('aria-hidden')).toBe('true');
    expect(
      slot.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionUnreadSlot unread />
        </I18nProvider>,
      );
    });
    expect(
      slot.querySelector('[data-web-shell-session-completed-unread]'),
    ).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
