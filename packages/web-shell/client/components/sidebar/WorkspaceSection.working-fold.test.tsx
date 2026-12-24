// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { EXPANDED_WORKING_SECTIONS_STORAGE_KEY } from './collapsedSessionSections';

const { catalogState, pickerWorkspaceClient } = vi.hoisted(() => {
  const catalogState: {
    sessions: DaemonSessionSummary[];
    loading: boolean;
  } = {
    sessions: [],
    loading: false,
  };
  const pickerWorkspaceClient = {
    workspaceByCwd: () => ({
      workspaceGit: vi.fn().mockResolvedValue(null),
      workspaceGitBranches: vi.fn().mockResolvedValue({ branches: [] }),
      workspaceGitCheckout: vi.fn().mockResolvedValue(undefined),
      workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
      workspaceGitPush: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      workspaceGitPull: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    }),
  };
  return { catalogState, pickerWorkspaceClient };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: pickerWorkspaceClient,
      capabilities: { features: [] },
    }),
  };
});

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogQuery: () => ({
    page: { sessions: catalogState.sessions },
    sessions: catalogState.sessions,
    nextCursor: undefined,
    loading: catalogState.loading,
    error: undefined,
    stale: false,
    truncated: false,
    reload: vi.fn().mockResolvedValue(undefined),
  }),
  useSessionCatalogController: () => ({
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
}));

const { I18nProvider } = await import('../../i18n');
const { WorkspaceSection } = await import('./WorkspaceSection');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/repos/demo',
    displayName: `Session ${id}`,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    ...overrides,
  };
}

function makeWorkspace(
  overrides: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return {
    id: 'ws-demo',
    cwd: '/repos/demo',
    trusted: true,
    primary: false,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.localStorage.clear();
  catalogState.sessions = [];
  catalogState.loading = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

function renderSection(
  props: Partial<React.ComponentProps<typeof WorkspaceSection>> = {},
) {
  const client = {
    workspaceByCwd: () => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(catalogState.sessions),
      listSessionGroups: vi
        .fn()
        .mockResolvedValue({ groups: [], colorOptions: [] }),
    }),
  } as unknown as DaemonClient;

  act(() => {
    root.render(
      <I18nProvider locale="en">
        <WorkspaceSection
          workspace={makeWorkspace()}
          client={client}
          reloadToken={0}
          expanded
          untrustedLabel="Untrusted"
          readOnlyLabel="Read only"
          trustToOpenLabel="Trust to open"
          noSessionsLabel="No sessions"
          loadErrorLabel="Failed to load"
          organizationEnabled={false}
          ungroupedLabel="Ungrouped"
          showSessionDetails={false}
          renderSession={(session, opts) => (
            <div
              key={session.sessionId}
              data-testid="session-row"
              data-session-id={session.sessionId}
              data-stack-pos={
                opts?.tree?.stack
                  ? `${opts.tree.stack.stackPosition}/${opts.tree.stack.stackSize}`
                  : ''
              }
            >
              {session.displayName}
            </div>
          )}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

function visibleRowIds(): string[] {
  return Array.from(
    container.querySelectorAll('[data-testid="session-row"]'),
  ).map((node) => node.getAttribute('data-session-id') ?? '');
}

describe('WorkspaceSection working fold', () => {
  it('renders nothing folded when foldWorking is off (default)', () => {
    catalogState.sessions = [
      makeSession('idle-1'),
      makeSession('work-1', { hasActivePrompt: true }),
    ];
    renderSection();
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(visibleRowIds()).toEqual(['idle-1', 'work-1']);
  });

  it('folds clean running sessions while keeping exempt sessions and attention-child parents active', () => {
    catalogState.sessions = [
      makeSession('idle-1'),
      makeSession('work-1', { hasActivePrompt: true }),
      makeSession('work-bg', { hasRunningBackgroundTasks: true }),
      makeSession('perm-1', {
        hasActivePrompt: true,
        isWaitingForPermission: true,
      }),
      makeSession('err-1', {
        hasRunningBackgroundTasks: true,
        hasTurnError: true,
      }),
      makeSession('current-1', { hasActivePrompt: true }),
      makeSession('unread-1', { hasRunningBackgroundTasks: true }),
      makeSession('parent-attention', { hasActivePrompt: true }),
      makeSession('child-approval', {
        parentSessionId: 'parent-attention',
        isWaitingForPermission: true,
      }),
      makeSession('parent-waiting'),
      makeSession('child-running', {
        parentSessionId: 'parent-waiting',
        hasActivePrompt: true,
      }),
    ];

    renderSection({
      foldWorking: true,
      limitSessions: false,
      activeSessionId: 'current-1',
      isSessionUnread: (s) => s.sessionId === 'unread-1',
    });

    // Active top-level rows stay visible; 3 working root families (work-1, work-bg, parent-waiting) are folded.
    expect(visibleRowIds().sort()).toEqual([
      'current-1',
      'err-1',
      'idle-1',
      'parent-attention',
      'perm-1',
      'unread-1',
    ]);
    const fold = container.querySelector('[data-web-shell-working-fold]');
    expect(fold?.getAttribute('data-expanded')).toBe('false');
    expect(fold?.querySelector('button')?.textContent).toBe('Working· 3');

    // Expanding reveals the 3 working root families and persists across remount.
    act(() => {
      fold?.querySelector('button')?.click();
    });
    expect(visibleRowIds().sort()).toEqual([
      'current-1',
      'err-1',
      'idle-1',
      'parent-attention',
      'parent-waiting',
      'perm-1',
      'unread-1',
      'work-1',
      'work-bg',
    ]);

    act(() => root.unmount());
    root = createRoot(container);
    renderSection({
      foldWorking: true,
      limitSessions: false,
      activeSessionId: 'current-1',
      isSessionUnread: (s) => s.sessionId === 'unread-1',
    });
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('true');
    expect(visibleRowIds()).toContain('work-1');
  });

  it('does not let folded working sessions consume the active preview quota', () => {
    catalogState.sessions = [
      makeSession('work-1', {
        hasActivePrompt: true,
        updatedAt: '2026-12-22T09:00:00.000Z',
      }),
      makeSession('work-2', {
        hasActivePrompt: true,
        updatedAt: '2026-12-22T08:00:00.000Z',
      }),
      makeSession('work-3', {
        hasActivePrompt: true,
        updatedAt: '2026-12-22T07:00:00.000Z',
      }),
      makeSession('idle-1', { updatedAt: '2026-12-22T06:00:00.000Z' }),
      makeSession('idle-2', { updatedAt: '2026-12-22T05:00:00.000Z' }),
      makeSession('idle-3', { updatedAt: '2026-12-22T04:00:00.000Z' }),
      makeSession('idle-4', { updatedAt: '2026-12-22T03:00:00.000Z' }),
      makeSession('idle-5', { updatedAt: '2026-12-22T02:00:00.000Z' }),
    ];
    renderSection({ foldWorking: true, limitSessions: true });
    // All 5 idle sessions stay visible in the main preview without being pushed behind "Show more".
    expect(visibleRowIds()).toEqual([
      'idle-1',
      'idle-2',
      'idle-3',
      'idle-4',
      'idle-5',
    ]);
    expect(
      container.querySelector('[data-web-shell-working-fold] button')
        ?.textContent,
    ).toBe('Working· 3');
  });

  it('renders zero fold chrome when no sessions are working', () => {
    catalogState.sessions = [
      makeSession('idle-1'),
      makeSession('perm-1', {
        hasActivePrompt: true,
        isWaitingForPermission: true,
      }),
    ];
    renderSection({ foldWorking: true });
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(visibleRowIds()).toEqual(['idle-1', 'perm-1']);
  });

  it('does not show the empty-state notice when every session is folded into Working', () => {
    catalogState.sessions = [
      makeSession('work-1', { hasActivePrompt: true }),
      makeSession('work-2', { hasRunningBackgroundTasks: true }),
    ];
    renderSection({ foldWorking: true });
    expect(container.textContent).not.toContain('No sessions');
    const fold = container.querySelector('[data-web-shell-working-fold]');
    expect(fold?.querySelector('button')?.textContent).toBe('Working· 2');
  });

  it('auto-expands the Working fold while searching without persisting expansion', () => {
    catalogState.sessions = [
      makeSession('idle-other', { displayName: 'Docs cleanup' }),
      makeSession('work-match', {
        displayName: 'Deploy pipeline',
        hasActivePrompt: true,
      }),
    ];
    renderSection({ foldWorking: true, searchQuery: '' });
    expect(visibleRowIds()).toEqual(['idle-other']);
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');

    renderSection({ foldWorking: true, searchQuery: 'Deploy' });
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('true');
    expect(visibleRowIds()).toEqual(['work-match']);
    expect(
      window.localStorage.getItem(EXPANDED_WORKING_SECTIONS_STORAGE_KEY),
    ).toBeNull();

    // Clearing the query collapses the Working fold back to the stored preference.
    renderSection({ foldWorking: true, searchQuery: '' });
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');
    expect(visibleRowIds()).toEqual(['idle-other']);
  });

  it('preserves PR stack metadata across active and folded working sessions', () => {
    catalogState.sessions = [
      makeSession('stack-1', {
        hasActivePrompt: true,
        branch: { name: 'feat/part-1' },
        worktree: {
          path: '/repos/demo-wt-1',
          branch: 'feat/part-1',
          baseBranch: 'main',
          linked: true,
        },
      }),
      makeSession('stack-2', {
        hasActivePrompt: false,
        branch: { name: 'feat/part-2' },
        worktree: {
          path: '/repos/demo-wt-2',
          branch: 'feat/part-2',
          baseBranch: 'feat/part-1',
          linked: true,
        },
      }),
    ];

    renderSection({ foldWorking: true });
    // Downstream stack-2 stays active and still knows it is 2/2.
    const activeRow = container.querySelector('[data-session-id="stack-2"]');
    expect(activeRow?.getAttribute('data-stack-pos')).toBe('2/2');

    // Expanding Working shows upstream stack-1 with 1/2 intact.
    act(() => {
      container.querySelector('[data-web-shell-working-fold] button')?.click();
    });
    const foldedRow = container.querySelector('[data-session-id="stack-1"]');
    expect(foldedRow?.getAttribute('data-stack-pos')).toBe('1/2');
  });

  it('suspends folding during bulk selection mode so all rows remain selectable', () => {
    catalogState.sessions = [
      makeSession('idle-1'),
      makeSession('work-1', { hasActivePrompt: true }),
    ];
    renderSection({
      foldWorking: true,
      selectionToggle: {
        isSelectable: () => true,
        isSelected: () => false,
        onToggleAll: vi.fn(),
        selectAllLabel: 'Select all',
        deselectAllLabel: 'Clear',
        selectAllAriaLabel: 'Select all',
        deselectAllAriaLabel: 'Clear',
      },
    });
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
    expect(visibleRowIds()).toEqual(['idle-1', 'work-1']);
  });

  it('keeps a running child of a pinned parent visible once in a grouped workspace', () => {
    catalogState.sessions = [
      makeSession('blue-1', { color: 'blue' }),
      makeSession('pinned-parent', { isPinned: true }),
      makeSession('child-running', {
        parentSessionId: 'pinned-parent',
        hasActivePrompt: true,
      }),
    ];
    renderSection({
      foldWorking: true,
      organizationEnabled: true,
      excludePinned: true,
      isPinnedSectionMember: (session) => Boolean(session.isPinned),
    });
    expect(visibleRowIds().sort()).toEqual(['blue-1', 'child-running']);
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
  });

  it('temporarily expands a collapsed color group while its session is being edited', () => {
    catalogState.sessions = [
      makeSession('blue-idle', { color: 'blue' }),
      makeSession('blue-edit', { color: 'blue' }),
    ];
    const renderWithEditing = (editingSessionId?: string) =>
      renderSection({
        organizationEnabled: true,
        editingSessionId,
        renderSession: (session) => (
          <div
            key={session.sessionId}
            data-testid="session-row"
            data-session-id={session.sessionId}
          >
            {session.sessionId === editingSessionId ? (
              <input data-testid="rename-input" />
            ) : (
              session.displayName
            )}
          </div>
        ),
      });
    const blueHeader = () =>
      Array.from(container.querySelectorAll('button[aria-expanded]')).find(
        (button) => button.textContent?.includes('Blue'),
      );

    renderWithEditing(undefined);
    expect(blueHeader()?.getAttribute('aria-expanded')).toBe('true');
    act(() => {
      blueHeader()?.click();
    });
    expect(blueHeader()?.getAttribute('aria-expanded')).toBe('false');

    renderWithEditing('blue-edit');
    expect(blueHeader()?.getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelector('[data-testid="rename-input"]'),
    ).not.toBeNull();

    renderWithEditing(undefined);
    expect(blueHeader()?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="rename-input"]')).toBeNull();
  });

  it('matches editing sessions by workspace so same-id sessions elsewhere stay folded and collapsed', () => {
    catalogState.sessions = [
      makeSession('blue-idle', {
        workspaceCwd: '/repos/demo',
        color: 'blue',
      }),
      makeSession('shared-run', {
        workspaceCwd: '/repos/demo',
        color: 'blue',
        hasActivePrompt: true,
      }),
    ];
    const renderForEditing = (workspaceCwd?: string) =>
      renderSection({
        foldWorking: true,
        organizationEnabled: true,
        editingSessionId: 'shared-run',
        editingSessionWorkspaceCwd: workspaceCwd,
        renderSession: (session) => (
          <div
            key={session.sessionId}
            data-testid="session-row"
            data-session-id={session.sessionId}
          >
            {session.sessionId === 'shared-run' &&
            workspaceCwd === '/repos/demo' ? (
              <input data-testid="rename-input" />
            ) : (
              session.displayName
            )}
          </div>
        ),
      });
    const blueHeader = () =>
      Array.from(container.querySelectorAll('button[aria-expanded]')).find(
        (button) => button.textContent?.includes('Blue'),
      );

    renderSection({ foldWorking: true, organizationEnabled: true });
    expect(blueHeader()?.getAttribute('aria-expanded')).toBe('true');
    act(() => {
      blueHeader()?.click();
    });
    expect(blueHeader()?.getAttribute('aria-expanded')).toBe('false');

    renderForEditing('/repos/other');
    expect(blueHeader()?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="rename-input"]')).toBeNull();
    expect(
      container.querySelector('[data-web-shell-working-fold] > div > button')
        ?.textContent,
    ).toBe('Working· 1');

    renderForEditing('/repos/demo');
    expect(blueHeader()?.getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelector('[data-testid="rename-input"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-web-shell-working-fold]')).toBeNull();
  });
});
