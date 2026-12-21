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
import { SessionSearchDialog } from '../sidebar/SessionSearchDialog';
import {
  readWorkspaceFilter,
  writeWorkspaceFilter,
} from '../sidebar/SessionSortMenu';
import { ManagedArchivedSessions } from './ManagedArchivedSessions';
import {
  appendManagedArchivedWorkspaceOptions,
  buildManagedWorkspaceLabelMap,
  filterManagedNavigationSessionsForQuery,
  shouldHideManagedWorkspaces,
  shouldResetArchivedWorkspaceFilter,
  toManagedWorkspaceFilterValue,
  type ManagedSidebarSearchCandidate,
} from './managed-sidebar-bridge';
import { useManagedSessionRename } from './use-managed-session-rename';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from './managed-agent-provider';

function makeSession(
  id: string,
  title: string,
  workspaceId: string,
  lifecycleStatus: 'active' | 'archived' = 'active',
): ManagedAgentSessionSummary {
  return {
    sessionId: id,
    title,
    phase: 'idle',
    lifecycleStatus,
    updatedAt: 1_000,
    workspace: { workspaceId },
    capabilities: { canSend: true, canCancel: false, canRename: true },
  };
}

describe('V1 managed sidebar parity (search, archive, workspace filter, rename)', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('matches Managed sessions by workspace name and supports managed workspace filter persistence', () => {
    const workspaces: ManagedAgentWorkspace[] = [
      { workspaceId: 'ws-beta', displayName: 'Beta Workspace' },
      { workspaceId: 'ws-alpha', displayName: 'Alpha Workspace' },
    ];
    const labels = buildManagedWorkspaceLabelMap(workspaces);
    const sessions = [
      makeSession('m-1', 'Orbit Sync', 'ws-beta'),
      makeSession('m-2', 'Other Task', 'ws-alpha'),
    ];
    const matches = filterManagedNavigationSessionsForQuery(
      sessions,
      'Beta Workspace',
      labels,
    );
    expect(matches.map((s) => s.sessionId)).toEqual(['m-1']);

    const filter = toManagedWorkspaceFilterValue('ws-beta');
    writeWorkspaceFilter('test-host', filter as `managed:${string}`);
    expect(readWorkspaceFilter('test-host')).toBe('managed:ws-beta');
    expect(shouldHideManagedWorkspaces('all')).toBe(false);
    expect(shouldHideManagedWorkspaces('managed:ws-beta')).toBe(false);
    expect(shouldHideManagedWorkspaces('workspace:/tmp/local')).toBe(true);
    expect(shouldHideManagedWorkspaces('standalone')).toBe(true);
    expect(shouldResetArchivedWorkspaceFilter('cloud', 'managed:ws-beta')).toBe(
      false,
    );
    expect(
      shouldResetArchivedWorkspaceFilter('cloud', 'workspace:/tmp/local'),
    ).toBe(true);
    expect(shouldResetArchivedWorkspaceFilter('local', 'managed:ws-beta')).toBe(
      true,
    );
    expect(shouldResetArchivedWorkspaceFilter('all', 'managed:ws-beta')).toBe(
      false,
    );
    expect(
      shouldResetArchivedWorkspaceFilter('channels', '__standalone__'),
    ).toBe(true);
  });

  it('renders Managed candidates as first-class listbox options in SessionSearchDialog with keyboard selection and no conflicting empty state', async () => {
    const onSelectManaged = vi.fn();
    const onClose = vi.fn();
    const managedCandidates: ManagedSidebarSearchCandidate[] = [
      {
        sessionId: 'm-cloud-1',
        title: 'CloudOnly Orbit Sync',
        workspaceId: 'ws-beta',
        workspaceLabel: 'Beta Workspace',
        onSelect: onSelectManaged,
      },
    ];

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionSearchDialog
            workspaces={[]}
            initialSessions={[]}
            onClose={onClose}
            onSelect={vi.fn()}
            restoreFocus={null}
            managedCandidates={managedCandidates}
            onQueryChange={vi.fn()}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });

    const input = document.body.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    expect(input).toBeTruthy();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'Beta Workspace');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    const options = [...document.body.querySelectorAll('[role="option"]')];
    expect(options.length).toBe(1);
    expect(options[0]?.textContent).toContain('CloudOnly Orbit Sync');
    expect(document.body.textContent).not.toContain('No sessions found');
    expect(input?.getAttribute('aria-activedescendant')).toBe(options[0]?.id);

    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });

    expect(onSelectManaged).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('filters ManagedArchivedSessions by searchQuery and workspaceFilter without leaks', async () => {
    const archivedSessions = [
      makeSession('arch-a', 'Archived Alpha Task', 'ws-alpha', 'archived'),
      makeSession('arch-b', 'Archived Beta Task', 'ws-beta', 'archived'),
    ];
    const provider = {
      listSessions: vi.fn().mockResolvedValue({
        sessions: archivedSessions,
        nextCursor: undefined,
      }),
    } as unknown as ManagedAgentProvider;
    const workspaceNames = new Map([
      ['ws-alpha', 'Alpha Workspace'],
      ['ws-beta', 'Beta Workspace'],
    ]);
    const onStatusChange = vi.fn();

    const renderArchived = async (
      searchQuery: string,
      workspaceFilter: string,
    ) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedArchivedSessions
              provider={provider}
              clientId="c1"
              active={false}
              searchQuery={searchQuery}
              workspaceFilter={workspaceFilter}
              workspaceNames={workspaceNames}
              onSelectSession={vi.fn()}
              renderSessionActions={() => null}
              onSessionsChange={vi.fn()}
              onStatusChange={onStatusChange}
            />
          </I18nProvider>,
        );
        for (let i = 0; i < 15; i++) await Promise.resolve();
      });
    };

    // Unmatched search hides all cloud archived rows.
    await renderArchived('nonexistent-xyz', 'all');
    expect(container.textContent).not.toContain('Archived Alpha Task');
    expect(container.textContent).not.toContain('Archived Beta Task');
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ count: 2, matchedCount: 0 }),
    );

    // Local workspace filter excludes cloud archived rows.
    await renderArchived('', '/tmp/local-daemon-workspace');
    expect(container.textContent).not.toContain('Archived Beta Task');
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ matchedCount: 0 }),
    );

    // Managed workspace filter keeps only that managed workspace.
    await renderArchived('', 'managed:ws-beta');
    expect(container.textContent).toContain('Archived Beta Task');
    expect(container.textContent).not.toContain('Archived Alpha Task');

    const combined = appendManagedArchivedWorkspaceOptions(
      [{ value: '/tmp/local', label: 'Local', count: 1 }],
      onStatusChange.mock.calls.at(-1)?.[0]?.workspaces,
      'managed:ws-beta',
    );
    expect(combined.map((item) => item.value)).toEqual([
      '/tmp/local',
      'managed:ws-alpha',
      'managed:ws-beta',
    ]);
  });

  it('keeps load-more reachable when a filter empties the first archived page and reveals matches from older pages', async () => {
    const listSessions = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          makeSession('arch-1', 'Unrelated First Page', 'ws-alpha', 'archived'),
        ],
        nextCursor: 'archived-cursor-2',
      })
      .mockResolvedValueOnce({
        sessions: [
          makeSession('arch-2', 'Filtered Match Older', 'ws-alpha', 'archived'),
        ],
        nextCursor: undefined,
      });
    const provider = { listSessions } as unknown as ManagedAgentProvider;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedArchivedSessions
            provider={provider}
            clientId="c1"
            active={false}
            searchQuery="Filtered Match"
            workspaceFilter="all"
            onSelectSession={vi.fn()}
            renderSessionActions={() => null}
            onSessionsChange={vi.fn()}
          />
        </I18nProvider>,
      );
      for (let i = 0; i < 15; i++) await Promise.resolve();
    });

    expect(container.textContent).not.toContain('Unrelated First Page');
    const loadMore = container.querySelector<HTMLButtonElement>(
      '[data-managed-archived-sessions] button[aria-label]',
    );
    expect(loadMore).toBeTruthy();
    await act(async () => {
      loadMore!.click();
      for (let i = 0; i < 15; i++) await Promise.resolve();
    });
    expect(listSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'archived-cursor-2' }),
    );
    expect(container.textContent).toContain('Filtered Match Older');
  });

  it('allows renaming a Managed sidebar session even while viewing a Daemon session (interactive=false)', async () => {
    const renameSession = vi.fn().mockResolvedValue({
      sessionId: 'm-1',
      displayName: 'Renamed From Daemon',
    });
    const onRenamed = vi.fn();
    const provider = {
      renameSession,
    } as unknown as ManagedAgentProvider;
    const session = makeSession('m-1', 'Old Title', 'ws-alpha');
    let api: ReturnType<typeof useManagedSessionRename> | undefined;

    function Harness() {
      api = useManagedSessionRename(
        provider,
        'client-1',
        undefined,
        undefined,
        false,
        onRenamed,
      );
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    expect(api?.canRename(session)).toBe(true);
    await act(async () => {
      api?.open(session);
      await Promise.resolve();
    });
    expect(api?.editor?.value).toBe('Old Title');

    await act(async () => {
      await api?.submit('Renamed From Daemon');
    });
    expect(renameSession).toHaveBeenCalledWith(
      'm-1',
      'Renamed From Daemon',
      expect.objectContaining({ clientId: 'client-1' }),
    );
    expect(onRenamed).toHaveBeenCalledWith('m-1', 'Renamed From Daemon');
  });
});
