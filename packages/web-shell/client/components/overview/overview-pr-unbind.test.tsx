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
  DaemonCapabilities,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let connectionState: {
  sessionId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
};

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
const emptyStatusReport = { full: { sessions: [] } };
const emptyLiveState = new Map();

let workspaceActions: {
  deleteSession: ReturnType<typeof vi.fn>;
  archiveSession: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  bindSessionPr: ReturnType<typeof vi.fn>;
  unbindSessionPr: ReturnType<typeof vi.fn>;
  exportSession: ReturnType<typeof vi.fn>;
  restoreWorktreeSession: ReturnType<typeof vi.fn>;
};

let workspaceClient: {
  listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
  workspaceByCwd: ReturnType<typeof vi.fn>;
  updateSessionMetadata: ReturnType<typeof vi.fn>;
  archiveSessionsData: ReturnType<typeof vi.fn>;
  deleteSessionsData: ReturnType<typeof vi.fn>;
  listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  closeSession: ReturnType<typeof vi.fn>;
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: () => ({
    report: emptyStatusReport,
    reload: statusReload,
  }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    ...sessionsState,
    reload: sessionsReload,
  }),
}));

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => emptyLiveState,
}));

vi.mock(
  '../../session-catalog/session-catalog-hooks',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../session-catalog/session-catalog-hooks')
    >()),
    useSessionCatalogController: () => sessionCatalogController,
  }),
);

const { SessionOverviewPanel } = await import('../SessionOverviewPanel');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function click(el: Element): void {
  el.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );
}

beforeEach(() => {
  window.localStorage.clear();
  connectionState = {
    sessionId: 's1',
    workspaceCwd: '/w',
    capabilities: {
      qwenCodeVersion: '0.30.1',
      features: ['session_pr_unbind'],
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: true }],
    },
  };
  sessionsState = { sessions: [], loading: false };
  workspaceActions = {
    deleteSession: vi.fn(),
    archiveSession: vi.fn(),
    renameSession: vi.fn(),
    bindSessionPr: vi.fn(async () => ({ prs: [] })),
    unbindSessionPr: vi.fn(async () => ({ prs: [] })),
    exportSession: vi.fn(),
    restoreWorktreeSession: vi.fn(),
  };
  workspaceClient = {
    listWorkspaceSessionsPage: vi.fn(async () => ({
      sessions: [],
      hasMore: false,
    })),
    workspaceByCwd: vi.fn(() => ({
      updateSessionMetadata: vi.fn(async () => ({ prs: [] })),
    })),
    updateSessionMetadata: vi.fn(async () => ({ prs: [] })),
    archiveSessionsData: vi.fn(async () => ({ results: [] })),
    deleteSessionsData: vi.fn(async () => ({ results: [] })),
    listStandaloneSessionsPage: vi.fn(async () => ({
      sessions: [],
      hasMore: false,
    })),
    cancel: vi.fn(),
    closeSession: vi.fn(),
  };
  sessionCatalogController.refreshWorkspace.mockClear();
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
});

describe('SessionOverviewPanel PR unbind', () => {
  it('unbinds a PR from the current session inside BindSessionPrDialog and keeps the dialog open with updated bindings', async () => {
    const pr1 = {
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      state: 'open' as const,
    };
    const pr2 = {
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
      state: 'open' as const,
    };
    workspaceActions.unbindSessionPr.mockResolvedValueOnce({
      sessionId: 's1',
      prs: [pr1],
    });
    sessionsState.sessions = [
      {
        sessionId: 's1',
        workspaceCwd: '/w',
        displayName: 'One',
        updatedAt: '2026-12-15T10:00:00.000Z',
        prs: [pr1, pr2],
      },
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <SessionOverviewPanel onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    await flushAsync();

    const row = container.querySelector('tbody tr')!;
    const bindBtn = Array.from(row.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === 'Bind PR',
    )!;
    expect(bindBtn).toBeDefined();
    act(() => click(bindBtn));

    const remove200 = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove PR #200"]',
    );
    expect(remove200).not.toBeNull();
    act(() => click(remove200!));
    await flushAsync();

    expect(workspaceActions.unbindSessionPr).toHaveBeenCalledWith({
      number: 200,
      url: pr2.url,
    });
    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('button[aria-label="Remove PR #200"]'),
    ).toBeNull();
    expect(
      document.querySelector('button[aria-label="Remove PR #100"]'),
    ).not.toBeNull();
  });

  it('hides remove controls without session_pr_unbind and surfaces error when response omits prs (R1-22)', async () => {
    const pr1 = {
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      state: 'open' as const,
    };
    connectionState.capabilities = {
      qwenCodeVersion: '0.30.1',
      features: ['workspace_session_metadata'],
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: true }],
    };
    sessionsState.sessions = [
      {
        sessionId: 's1',
        workspaceCwd: '/w',
        displayName: 'One',
        updatedAt: '2026-12-15T10:00:00.000Z',
        prs: [pr1],
      },
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <SessionOverviewPanel onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    await flushAsync();

    const row = container.querySelector('tbody tr')!;
    const bindBtn = Array.from(row.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === 'Bind PR',
    )!;
    act(() => click(bindBtn));
    expect(
      document.querySelector('button[aria-label="Remove PR #100"]'),
    ).toBeNull();
    act(() => root!.unmount());

    // Re-render with capability enabled and daemon returning `{}` (missing prs).
    connectionState.capabilities = {
      qwenCodeVersion: '0.30.1',
      features: ['workspace_session_metadata', 'session_pr_unbind'],
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: true }],
    };
    workspaceActions.unbindSessionPr.mockResolvedValueOnce({});
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <SessionOverviewPanel onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    await flushAsync();
    const row2 = container.querySelector('tbody tr')!;
    const bindBtn2 = Array.from(row2.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === 'Bind PR',
    )!;
    act(() => click(bindBtn2));
    act(() =>
      click(
        document.querySelector<HTMLButtonElement>(
          'button[aria-label="Remove PR #100"]',
        )!,
      ),
    );
    await flushAsync();

    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Unbind PR failed',
    );
    expect(
      document.querySelector('button[aria-label="Remove PR #100"]'),
    ).not.toBeNull();
  });
});
