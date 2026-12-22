/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  ArchivedSessionsLayout,
  type ArchivedSessionsLayoutProps,
} from './ArchivedSessionsLayout';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// A deliberately non-daemon row shape: the layout must drive any backend's
// sessions through renderSession without importing an SDK type.
interface Row {
  id: string;
  title: string;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

function pointerClick(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.click();
}

function baseProps(
  overrides: Partial<ArchivedSessionsLayoutProps<Row>> = {},
): ArchivedSessionsLayoutProps<Row> {
  return {
    searchQuery: '',
    onSearchQueryChange: vi.fn(),
    typeFilter: 'all',
    onTypeFilterChange: vi.fn(),
    typeOptions: [
      { value: 'all', label: 'All conversations' },
      { value: 'tasks', label: 'Tasks' },
    ],
    sortBy: 'updatedAt',
    onSortByChange: vi.fn(),
    sortOptions: [
      { value: 'updatedAt', label: 'Updated' },
      { value: 'alphabetical', label: 'Alphabetical' },
    ],
    workspaceFilter: 'all',
    onWorkspaceFilterChange: vi.fn(),
    workspaceOptions: [{ value: '/tmp/qwen', label: 'qwen-code', count: 1 }],
    showWorkspaceFilter: true,
    workspaceGroups: [
      {
        cwd: '/tmp/qwen',
        label: 'qwen-code',
        sessions: [{ id: 's1', title: 'Row 1' }],
        hasMore: true,
        loadingMore: false,
      },
    ],
    renderSession: (session) => (
      <div key={session.id} data-testid="row">
        {session.title}
      </div>
    ),
    onLoadMoreWorkspace: vi.fn(),
    showPaginationSortHint: false,
    emptyState: 'none',
    showFooterRetry: false,
    onRetry: vi.fn(),
    onClearFilters: vi.fn(),
    onShowAllWorkspaces: vi.fn(),
    formatGroupCount: (count, hasMore) =>
      hasMore ? `${count}+ conversations` : `${count} conversations`,
    ...overrides,
  };
}

async function renderLayout(
  overrides: Partial<ArchivedSessionsLayoutProps<Row>> = {},
) {
  const props = baseProps(overrides);
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ArchivedSessionsLayout<Row> {...props} />
      </I18nProvider>,
    );
  });
  return props;
}

it('clears a non-empty archive query on Escape', async () => {
  const props = await renderLayout({ searchQuery: 'archived project' });
  const search = container.querySelector('input')!;
  expect(search.value).toBe('archived project');
  await act(async () => {
    search.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(props.onSearchQueryChange).toHaveBeenCalledWith('');
});

it('renders generic rows, group counts and content slots', async () => {
  await renderLayout({
    managedContent: <div data-testid="managed-slot" />,
    standaloneContent: <div data-testid="standalone-slot" />,
  });
  expect(container.querySelector('[data-testid="row"]')?.textContent).toBe(
    'Row 1',
  );
  expect(container.textContent).toContain('1+ conversations');
  expect(
    container.querySelector('[data-testid="managed-slot"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-testid="standalone-slot"]'),
  ).not.toBeNull();
});

it('wires per-group load more and error retry to the group cwd', async () => {
  const onLoadMoreWorkspace = vi.fn();
  await renderLayout({
    onLoadMoreWorkspace,
    workspaceGroups: [
      {
        cwd: '/tmp/qwen',
        label: 'qwen-code',
        sessions: [{ id: 's1', title: 'Row 1' }],
        hasMore: true,
        loadingMore: false,
        loadMoreError: 'Cursor expired',
      },
    ],
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'Cursor expired',
  );
  const loadMore = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Load more',
  )!;
  await act(async () => loadMore.click());
  expect(onLoadMoreWorkspace).toHaveBeenCalledWith('/tmp/qwen');

  const retry = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Try again',
  )!;
  await act(async () => retry.click());
  expect(onLoadMoreWorkspace).toHaveBeenCalledTimes(2);
});

it('passes string filter values back to the caller', async () => {
  const props = await renderLayout();
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Filter and sort archived conversations"]',
  )!;
  await act(async () => {
    pointerClick(trigger);
    await Promise.resolve();
  });
  const radios = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  );
  await act(async () => {
    pointerClick(radios.find((item) => item.textContent === 'Tasks')!);
    await Promise.resolve();
  });
  expect(props.onTypeFilterChange).toHaveBeenCalledWith('tasks');
});

it('renders the empty states and footer retry', async () => {
  const props = await renderLayout({
    workspaceGroups: [],
    emptyState: 'filtered',
    showFooterRetry: true,
  });
  expect(container.textContent).toContain(
    'No matching archived conversations.',
  );
  const clearFilters = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Clear filters',
  )!;
  await act(async () => clearFilters.click());
  expect(props.onClearFilters).toHaveBeenCalledOnce();

  const retryButtons = Array.from(container.querySelectorAll('button')).filter(
    (button) => button.textContent?.includes('Failed to load'),
  );
  expect(retryButtons).toHaveLength(1);
  await act(async () => retryButtons[0]!.click());
  expect(props.onRetry).toHaveBeenCalledOnce();
});
