// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { RecentSessions, sortRecentSessions } from './RecentSessions';

const { t } = vi.hoisted(() => ({ t: vi.fn((key: string) => key) }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const session = (
  sessionId: string,
  updatedAt: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary => ({
  sessionId,
  workspaceCwd: '/project',
  displayName: sessionId,
  updatedAt,
  ...extra,
});

let root: Root;
let container: HTMLDivElement;
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
let listSessionsCatalog: ReturnType<typeof vi.fn>;
let client: DaemonClient;

async function render(
  options: {
    refreshPaused?: boolean;
    refreshKey?: number;
    workspaceListRef?: { current: HTMLDivElement };
    workspaces?: DaemonWorkspaceCapability[];
    includeStandalone?: boolean;
    onNewSession?: () => void;
    newSessionDisabled?: boolean;
  } = {},
) {
  await act(async () =>
    root.render(
      <RecentSessions
        client={client}
        refreshKey={options.refreshKey}
        workspaceListRef={options.workspaceListRef}
        onNewSession={options.onNewSession ?? (() => {})}
        newSessionDisabled={options.newSessionDisabled ?? false}
        workspaces={
          options.workspaces ?? [
            { id: 'p', cwd: '/project', primary: true, trusted: true },
            { id: 'other', cwd: '/other', primary: false, trusted: true },
          ]
        }
        includeStandalone={options.includeStandalone ?? true}
        sourceMetadataEnabled
        organizationEnabled
        currentSessionId="standalone"
        refreshPaused={options.refreshPaused ?? false}
        renderSession={(entry) => (
          <button
            title={`${entry.session.displayName} · ${entry.workspaceCwd?.slice(1) ?? 'sidebar.noWorkspace'}`}
          >
            {entry.session.displayName}
          </button>
        )}
      />,
    ),
  );
}

it.each([false, true])(
  'finds newly hidden rows on refresh without polling (existing row: %s)',
  async (existing) => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:recent-sessions',
      'false',
    );
    const tree = document.createElement('div');
    const visible = session('seen', '2026-10-20');
    if (existing) {
      tree.dataset.workspaceRow = JSON.stringify(['/project', 'seen']);
      listWorkspaceSessionsPage.mockImplementation(async (cwd) => ({
        sessions: cwd === '/project' ? [visible] : [],
      }));
    }
    const options = { workspaceListRef: { current: tree } };
    const surface = document.createElement('div');
    surface.appendChild(tree);
    await render(options);
    expect(container.childElementCount).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(listStandaloneSessionsPage).toHaveBeenCalledOnce();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('new', '2026-10-21', { sourceType: 'standalone' })],
    });
    await render({ ...options, refreshKey: 1 });
    const toggle = container.querySelector<HTMLButtonElement>('button')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await click(toggle);
    expect(rowButtons().map((button) => button.textContent)).toEqual(['new']);
  },
);

function rowButtons() {
  return [
    ...container.querySelectorAll<HTMLButtonElement>(
      'button[title]:not([aria-label])',
    ),
  ];
}

async function click(button: HTMLButtonElement) {
  await act(async () => button.click());
}

beforeEach(() => {
  t.mockClear();
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  listStandaloneSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  listSessionsCatalog = vi.fn().mockResolvedValue({ v: 1, workspaces: [] });
  client = {
    listWorkspaceSessionsPage,
    listStandaloneSessionsPage,
    listSessionsCatalog,
  } as unknown as DaemonClient;
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('recent sessions scope reset and header controls', () => {
  it('clears a previous scope failure when switching scope even while refreshPaused is true', async () => {
    listWorkspaceSessionsPage.mockRejectedValue(
      new Error('workspace unavailable'),
    );
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        session('standalone', '2026-10-20', { sourceType: 'standalone' }),
      ],
    });
    await render();
    expect(container.textContent).toContain('sidebar.loadFailed');
    expect(rowButtons()).toHaveLength(1);

    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await render({
      refreshPaused: true,
      workspaces: [
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    });
    expect(container.textContent).not.toContain('sidebar.loadFailed');
    expect(container.childElementCount).toBe(0);
    expect(rowButtons()).toHaveLength(0);
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();

    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        session('other-chat', '2026-10-21', { workspaceCwd: '/other' }),
      ],
    });
    await render({
      refreshPaused: false,
      workspaces: [
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    });
    expect(container.textContent).not.toContain('sidebar.loadFailed');
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(rowButtons().map((button) => button.title)).toEqual([
      'other-chat · other',
    ]);
  });

  it('respects newSessionDisabled and expands and persists Recent on new-task click', async () => {
    const onNewSession = vi.fn();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('chat', '2026-10-20', { sourceType: 'standalone' })],
    });
    await render({ onNewSession, newSessionDisabled: true });
    const toggle = () =>
      container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    const newTaskButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="sidebar.newTask"]',
      )!;

    await click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(newTaskButton().disabled).toBe(true);
    await click(newTaskButton());
    expect(onNewSession).not.toHaveBeenCalled();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');

    await render({ onNewSession, newSessionDisabled: false });
    expect(newTaskButton().disabled).toBe(false);
    await click(newTaskButton());
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');

    await act(async () => root.unmount());
    root = createRoot(container);
    await render({ onNewSession, newSessionDisabled: false });
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('uses createdAt as a lower bound when sorting recent sessions by activity', () => {
    const entries = [
      {
        session: session('older-updated', '2026-10-20T12:00:00Z', {
          createdAt: '2026-10-20T11:00:00Z',
        }),
      },
      {
        session: session('newer-created', '2026-10-20T10:00:00Z', {
          createdAt: '2026-10-20T13:00:00Z',
        }),
      },
    ];
    expect(
      sortRecentSessions(entries).map((entry) => entry.session.sessionId),
    ).toEqual(['newer-created', 'older-updated']);
  });

  it('moves focus to the first revealed row when Show more unmounts', async () => {
    const sessions = Array.from({ length: 12 }, (_, index) =>
      session(
        `s${index + 1}`,
        new Date(Date.UTC(2026, 9, 20, 0, 30 - index)).toISOString(),
      ),
    );
    listWorkspaceSessionsPage.mockImplementation(async (cwd) => ({
      sessions: cwd === '/project' ? sessions : [],
    }));
    await render();
    const showMore = container.querySelector<HTMLButtonElement>(
      '[data-focus-key="show-all"]',
    )!;
    expect(showMore).not.toBeNull();
    showMore.focus();
    await click(showMore);
    expect(container.querySelector('[data-focus-key="show-all"]')).toBeNull();
    expect(document.activeElement?.getAttribute('title')).toBe('s6 · project');
  });
});
