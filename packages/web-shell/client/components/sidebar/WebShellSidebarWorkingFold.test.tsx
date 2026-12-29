// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  useSidebarWorkingFold,
  type UseSidebarWorkingFoldParams,
} from './WebShellSidebarWorkingFold';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/repo/demo',
    displayName: `Session ${id}`,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useSidebarWorkingFold> | null;

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  latest = null;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

function Probe({ params }: { params: UseSidebarWorkingFoldParams }) {
  latest = useSidebarWorkingFold(params);
  return null;
}

function renderHook(params: UseSidebarWorkingFoldParams): void {
  act(() => {
    root.render(<Probe params={params} />);
  });
}

function baseParams(
  overrides: Partial<UseSidebarWorkingFoldParams> = {},
): UseSidebarWorkingFoldParams {
  return {
    primaryWorkspaceExpansionId: 'ws-1',
    filteredSessions: [],
    sourceScopedSessions: [],
    primaryPagedSessions: {
      hasMore: false,
      loadingMore: false,
      loadMoreError: undefined,
      loadMore: vi.fn().mockResolvedValue({
        addedSessions: 0,
        addedTopLevel: 0,
        addedTopLevelIds: [],
      }),
    },
    onExpandVisible: vi.fn(),
    selectionMode: false,
    isCurrentSession: () => false,
    isSessionUnread: () => false,
    isPinnedSectionMember: () => false,
    editingSessionIdentity: null,
    getIdentityForSession: (session) =>
      `${session.workspaceCwd}:${session.sessionId}`,
    connection: {
      sessionContext: { kind: 'primary' },
      sessionId: 'primary-1',
    },
    ...overrides,
  };
}

describe('useSidebarWorkingFold recentProps', () => {
  it('exempts the currently viewed standalone session in RecentSessions even when session.workspaceCwd is defined', () => {
    renderHook(
      baseParams({
        connection: {
          sessionContext: { kind: 'standalone' },
          sessionId: 'standalone-current',
        },
      }),
    );

    const currentStandalone = makeSession('standalone-current', {
      sourceType: 'standalone',
      workspaceCwd: '/standalone/workspace',
      hasActivePrompt: true,
    });
    expect(
      latest?.recentProps.isCurrentSession(
        currentStandalone,
        currentStandalone.workspaceCwd,
      ),
    ).toBe(true);

    const otherStandalone = makeSession('standalone-other', {
      sourceType: 'standalone',
      workspaceCwd: '/standalone/workspace',
      hasActivePrompt: true,
    });
    expect(
      latest?.recentProps.isCurrentSession(
        otherStandalone,
        otherStandalone.workspaceCwd,
      ),
    ).toBe(false);
  });

  it('keeps primary session matching workspace-qualified while treating standalone sessions as non-unread and non-editing', () => {
    renderHook(
      baseParams({
        isCurrentSession: (session) =>
          session.workspaceCwd === '/repo/demo' &&
          session.sessionId === 'primary-current',
        isSessionUnread: (session) => session.sessionId === 'unread-primary',
        editingSessionIdentity: '/repo/demo:editing-primary',
      }),
    );

    const primaryCurrent = makeSession('primary-current', {
      workspaceCwd: '/repo/demo',
      hasActivePrompt: true,
    });
    expect(
      latest?.recentProps.isCurrentSession(
        primaryCurrent,
        primaryCurrent.workspaceCwd,
      ),
    ).toBe(true);

    const standalone = makeSession('standalone-unread', {
      sourceType: 'standalone',
      workspaceCwd: '/standalone/workspace',
      hasActivePrompt: true,
    });
    expect(
      latest?.recentProps.isSessionUnread(standalone, standalone.workspaceCwd),
    ).toBe(false);
    expect(
      latest?.recentProps.isEditingSession(standalone, standalone.workspaceCwd),
    ).toBe(false);
  });

  it('forwards editingRecent to RecentSessions and ActivityDateSessions', () => {
    renderHook(baseParams({ editingRecent: true }));
    expect(latest?.recentProps.editingRecent).toBe(true);
    expect(latest?.activityDateProps.editingRecent).toBe(true);
    renderHook(baseParams({ editingRecent: false }));
    expect(latest?.recentProps.editingRecent).toBe(false);
    expect(latest?.activityDateProps.editingRecent).toBe(false);
  });
});
