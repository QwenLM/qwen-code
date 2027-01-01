// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonCapabilities,
  type DaemonSessionSummary,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let connectionState: {
  sessionId?: string;
  clientId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};
let otherWorkspaceSessions: Record<string, DaemonSessionSummary[]>;
let standaloneSessions: DaemonStandaloneSessionSummary[];

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
const standaloneListPage = vi.fn();

let workspaceActions: {
  deleteSession: ReturnType<typeof vi.fn>;
  archiveSession: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  bindSessionPr: ReturnType<typeof vi.fn>;
  unbindSessionPr: ReturnType<typeof vi.fn>;
  exportSession: ReturnType<typeof vi.fn>;
  restoreWorktreeSession: ReturnType<typeof vi.fn>;
  cancel?: ReturnType<typeof vi.fn>;
  releaseSession?: ReturnType<typeof vi.fn>;
};

let workspaceClient: {
  listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
  workspaceByCwd: ReturnType<typeof vi.fn>;
  archiveSessionsData: ReturnType<typeof vi.fn>;
  deleteSessionsData: ReturnType<typeof vi.fn>;
  listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
  renameStandaloneSession: ReturnType<typeof vi.fn>;
  exportStandaloneSession: ReturnType<typeof vi.fn>;
  archiveStandaloneSessions: ReturnType<typeof vi.fn>;
  deleteStandaloneSessions: ReturnType<typeof vi.fn>;
  detachSession: ReturnType<typeof vi.fn>;
  updateSessionMetadata: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  closeSession: ReturnType<typeof vi.fn>;
};

const emptyStatusReport = { full: { sessions: [] } };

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

const emptyLiveState = new Map();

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

function makeSession(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/ws-primary',
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...extra,
  };
}

function makeStandalone(
  id: string,
  extra: Partial<DaemonStandaloneSessionSummary> = {},
): DaemonStandaloneSessionSummary {
  return {
    ...makeSession(id, { workspaceCwd: '/internal/standalone' }),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    ...extra,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onOpenSession: ReturnType<typeof vi.fn>;

function renderPanel(language: WebShellLanguage = 'en'): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <SessionOverviewPanel onOpenSession={onOpenSession} />
      </I18nProvider>,
    );
  });
}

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

function rows(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('tbody tr'));
}

function bulkButton(kind: 'stop' | 'release'): HTMLButtonElement {
  return container!.querySelector(
    `[data-web-shell-overview-bulk-${kind}]`,
  ) as HTMLButtonElement;
}

function rowByTitle(title: string): HTMLElement {
  return rows().find(
    (tr) =>
      tr
        .querySelector('[data-web-shell-session-title]')
        ?.textContent?.trim() === title,
  )!;
}

function rowTitles(): string[] {
  return rows().map(
    (tr) =>
      tr.querySelector('[data-web-shell-session-title]')?.textContent?.trim() ??
      '',
  );
}

beforeEach(() => {
  window.localStorage.clear();
  onOpenSession = vi.fn();
  otherWorkspaceSessions = {};
  standaloneSessions = [];
  connectionState = {
    sessionId: 'current-idle',
    clientId: 'cli-1',
    workspaceCwd: '/ws-primary',
    capabilities: {
      features: [
        'session_archive',
        'workspace_qualified_rest_core',
        STANDALONE_SESSIONS_CAPABILITY,
      ],
      workspaceCwd: '/ws-primary',
      workspaces: [
        { cwd: '/ws-primary', primary: true, trusted: true },
        { cwd: '/ws-trusted', primary: false, trusted: true },
        { cwd: '/ws-untrusted', primary: false, trusted: false },
      ],
    },
  };
  sessionsState = { sessions: [], loading: false };
  sessionCatalogController.refreshWorkspace.mockReset();
  sessionsReload.mockClear();
  statusReload.mockClear();
  standaloneListPage.mockReset();
  standaloneListPage.mockImplementation(async () => ({
    sessions: standaloneSessions,
  }));
  workspaceActions = {
    deleteSession: vi.fn(async () => true),
    archiveSession: vi.fn(async () => true),
    renameSession: vi.fn(async () => ({ displayName: 'Renamed' })),
    bindSessionPr: vi.fn(async () => ({ prs: [] })),
    unbindSessionPr: vi.fn(async () => ({ prs: [] })),
    exportSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html',
    })),
    restoreWorktreeSession: vi.fn(),
    cancel: vi.fn(async () => {}),
    releaseSession: vi.fn(async () => {}),
  };
  workspaceClient = {
    listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
      sessions: otherWorkspaceSessions[cwd] ?? [],
    })),
    workspaceByCwd: vi.fn((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: otherWorkspaceSessions[cwd] ?? [],
      })),
      archiveSessionsData: vi.fn(async (ids: string[]) => ({
        archived: ids,
        alreadyArchived: [],
        notFound: [],
        errors: [],
      })),
      deleteSessionsData: vi.fn(async (ids: string[]) => ({
        removed: ids,
        notFound: [],
        errors: [],
      })),
      updateSessionMetadata: vi.fn(async () => ({ displayName: 'Renamed' })),
      exportSession: vi.fn(async () => ({
        content: '<html></html>',
        filename: 'session.html',
        mimeType: 'text/html',
        format: 'html',
      })),
    })),
    archiveSessionsData: vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    deleteSessionsData: vi.fn(async (ids: string[]) => ({
      removed: ids,
      notFound: [],
      errors: [],
    })),
    listStandaloneSessionsPage: standaloneListPage,
    renameStandaloneSession: vi.fn(async () => {}),
    exportStandaloneSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
    })),
    archiveStandaloneSessions: vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    deleteStandaloneSessions: vi.fn(async (ids: string[]) => ({
      removed: ids,
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    })),
    detachSession: vi.fn(async () => {}),
    updateSessionMetadata: vi.fn(async () => ({ prs: [] })),
    cancel: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
  };
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('SessionOverviewPanel mission-control filters, progress pills, and grouping', () => {
  it('selects collapsed descendants within the model and channel filters without opening a session', async () => {
    connectionState.capabilities!.features.push(
      'session_context',
      'session_set_model',
    );
    sessionsState.sessions = ['parent', 'child', 'other', 'different'].map(
      (id) =>
        makeSession(id, {
          clientCount: 1,
          parentSessionId: id === 'parent' ? undefined : 'parent',
        }),
    );
    Object.assign(workspaceClient, {
      sessionContext: async (sessionId: string) => ({
        sessionId,
        workspaceCwd: '/ws-primary',
        modelSwitchGuard: { workspaceCwd: '/ws-primary', token: sessionId },
        state: {
          models: {
            currentModelId: 'a',
            availableModels: [
              {
                modelId: 'a',
                _meta: {
                  authType: 'openai',
                  baseModelId: sessionId === 'different' ? 'beta' : 'alpha',
                  baseUrl:
                    sessionId === 'other'
                      ? 'https://b.example'
                      : 'https://a.example',
                },
              },
            ],
          },
        },
      }),
      setSessionModel: vi.fn(),
    });
    renderPanel();
    await flushAsync();
    const select = (name: string, value: string) =>
      act(() => {
        const el = container!.querySelector<HTMLSelectElement>(
          `select[aria-label="${name}"]`,
        )!;
        el.value = value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
    select('All models', 'alpha');
    select('All channels', 'openai · https://a.example/');
    const toggle = container!.querySelector(
      '[data-web-shell-overview-group-toggle]',
    )!;
    if (toggle.getAttribute('aria-pressed') !== 'true')
      act(() => click(toggle));
    expect(rows()).toHaveLength(1);
    act(() =>
      click(container!.querySelector('[aria-label="Select group: parent"]')!),
    );
    expect(onOpenSession).not.toHaveBeenCalled();
    const action = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Switch model',
    )!;
    act(() => click(action));
    const preview = document.querySelector('[role="dialog"]')!;
    expect(preview.querySelectorAll('li')).toHaveLength(2);
    expect(preview.textContent).toContain('child');
    expect(preview.textContent).not.toContain('other');
    expect(preview.textContent).not.toContain('different');
  });

  it('ignores a hidden model filter when switching to monitor cards view', async () => {
    connectionState.capabilities!.features.push(
      'session_context',
      'session_set_model',
    );
    sessionsState.sessions = [
      makeSession('alpha-session', {
        displayName: 'Alpha task',
        hasActivePrompt: true,
      }),
      makeSession('beta-session', {
        displayName: 'Beta task',
        hasActivePrompt: true,
      }),
    ];
    Object.assign(workspaceClient, {
      sessionContext: vi.fn(async (sessionId: string) => ({
        sessionId,
        workspaceCwd: '/ws-primary',
        modelSwitchGuard: { workspaceCwd: '/ws-primary', token: sessionId },
        state: {
          models: {
            currentModelId: 'a',
            availableModels: [
              {
                modelId: 'a',
                _meta: {
                  authType: 'openai',
                  baseModelId: sessionId === 'alpha-session' ? 'alpha' : 'beta',
                },
              },
            ],
          },
        },
      })),
      setSessionModel: vi.fn(),
    });
    renderPanel();
    await flushAsync();
    act(() => {
      const select = container!.querySelector<HTMLSelectElement>(
        'select[aria-label="All models"]',
      )!;
      select.value = 'alpha';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(rows()).toHaveLength(1);
    expect(rowTitles()).toEqual(['Alpha task']);

    act(() =>
      click(container!.querySelector('[data-testid="overview-view-cards"]')!),
    );
    await flushAsync();
    expect(
      container!.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(
      Array.from(
        container!.querySelectorAll<HTMLElement>(
          '[data-testid="live-monitor-card"]',
        ),
      ).map((card) => card.getAttribute('data-session-id')),
    ).toEqual(['alpha-session', 'beta-session']);
    expect(
      container!.querySelector('select[aria-label="All models"]'),
    ).toBeNull();
    expect(
      container!.querySelector('select[aria-label="All channels"]'),
    ).toBeNull();
  });

  it('refreshes model context on demand and keeps the model column populated', async () => {
    connectionState.capabilities!.features.push(
      'session_context',
      'session_set_model',
    );
    sessionsState.sessions = [makeSession('s1', { clientCount: 1 })];
    let current = 'alpha';
    const sessionContext = vi.fn(async (sessionId: string) => ({
      sessionId,
      workspaceCwd: '/ws-primary',
      modelSwitchGuard: {
        workspaceCwd: '/ws-primary',
        token: `guard-${current}`,
      },
      state: {
        models: {
          currentModelId: current,
          availableModels: [
            {
              modelId: 'alpha',
              _meta: { authType: 'openai', baseModelId: 'alpha' },
            },
            {
              modelId: 'beta',
              _meta: { authType: 'openai', baseModelId: 'beta' },
            },
          ],
        },
      },
    }));
    Object.assign(workspaceClient, {
      sessionContext,
      setSessionModel: vi.fn(),
    });
    renderPanel();
    await flushAsync();
    expect(sessionContext).toHaveBeenCalledTimes(1);
    expect(rows()[0]?.textContent).toContain('alpha');
    current = 'beta';
    const refresh = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Refresh models',
    )!;
    act(() => click(refresh));
    for (let i = 0; i < 6; i++) await flushAsync();
    expect(sessionContext).toHaveBeenCalledTimes(2);
    expect(rows()[0]?.textContent).toContain('beta');
  });

  it('disables switching when session_set_model is not advertised', async () => {
    connectionState.capabilities!.features.push('session_context');
    sessionsState.sessions = [makeSession('s1', { clientCount: 1 })];
    Object.assign(workspaceClient, {
      sessionContext: vi.fn(async (sessionId: string) => ({
        sessionId,
        workspaceCwd: '/ws-primary',
        modelSwitchGuard: { workspaceCwd: '/ws-primary', token: 'guard' },
        state: {
          models: {
            currentModelId: 'alpha',
            availableModels: [
              {
                modelId: 'alpha',
                _meta: { authType: 'openai', baseModelId: 'alpha' },
              },
            ],
          },
        },
      })),
      setSessionModel: vi.fn(),
    });
    renderPanel();
    await flushAsync();
    const checkbox = container!.querySelector('thead [data-slot="checkbox"]')!;
    act(() => click(checkbox));
    const action = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Switch model',
    )!;
    expect(action.disabled).toBe(true);
  });

  it('disables switching when the client lacks setSessionModel', async () => {
    connectionState.capabilities!.features.push(
      'session_context',
      'session_set_model',
    );
    sessionsState.sessions = [makeSession('s1', { clientCount: 1 })];
    Object.assign(workspaceClient, {
      sessionContext: vi.fn(async (sessionId: string) => ({
        sessionId,
        workspaceCwd: '/ws-primary',
        modelSwitchGuard: { workspaceCwd: '/ws-primary', token: 'guard' },
        state: {
          models: {
            currentModelId: 'alpha',
            availableModels: [
              {
                modelId: 'alpha',
                _meta: { authType: 'openai', baseModelId: 'alpha' },
              },
            ],
          },
        },
      })),
    });
    renderPanel();
    await flushAsync();
    const checkbox = container!.querySelector('thead [data-slot="checkbox"]')!;
    act(() => click(checkbox));
    const action = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Switch model',
    )!;
    expect(action.disabled).toBe(true);
    act(() => click(action));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('gates model previews for ambiguous, foreign-owner, and live-work cards and renders model cells', async () => {
    connectionState.capabilities!.features.push(
      'session_context',
      'session_set_model',
    );
    sessionsState.sessions = [
      makeSession('dup', { displayName: 'Primary Dup', clientCount: 1 }),
      makeSession('stale-owner', {
        displayName: 'Stale Owner',
        workspaceCwd: '/ws-unknown',
        clientCount: 1,
      }),
      makeSession('live-work', {
        displayName: 'Live Work',
        clientCount: 1,
        hasTurnError: true,
        activeWorkState: 'active',
      }),
      makeSession('no-model', { displayName: 'No Model', clientCount: 1 }),
    ];
    otherWorkspaceSessions = {
      '/ws-trusted': [
        makeSession('dup', {
          displayName: 'Trusted Dup',
          workspaceCwd: '/ws-trusted',
          clientCount: 1,
        }),
      ],
    };
    const workspaces: Record<string, string> = {
      dup: '/ws-primary',
      'stale-owner': '/ws-unknown',
      'live-work': '/ws-primary',
    };
    Object.assign(workspaceClient, {
      sessionContext: vi.fn(async (sessionId: string) => {
        const workspaceCwd = workspaces[sessionId] ?? '/ws-primary';
        if (sessionId === 'no-model')
          return { sessionId, workspaceCwd, state: {} };
        return {
          sessionId,
          workspaceCwd: `${workspaceCwd}/worktree`,
          modelSwitchGuard: { workspaceCwd, token: `guard-${sessionId}` },
          state: {
            models: {
              currentModelId: 'a',
              availableModels: [
                {
                  modelId: 'a',
                  _meta: {
                    authType: 'openai',
                    baseModelId: 'alpha',
                    baseUrl: 'https://models.example/v1',
                  },
                },
              ],
            },
          },
        };
      }),
      setSessionModel: vi.fn(),
    });
    renderPanel();
    await flushAsync();
    const dupRow = rowByTitle('Primary Dup');
    expect(dupRow.textContent).toContain('alpha');
    expect(dupRow.textContent).toContain('openai · https://models.example/v1');
    const modelCell = dupRow.querySelector<HTMLElement>(
      '[title="alpha · openai · https://models.example/v1"]',
    );
    expect(modelCell).not.toBeNull();
    expect(modelCell?.firstElementChild?.textContent).toBe('alpha');
    const mobileModel = (tr: HTMLElement) =>
      Array.from(tr.querySelectorAll<HTMLElement>('div'))
        .filter((el) => el.className.includes('md:hidden'))
        .map((el) => el.textContent);
    expect(mobileModel(dupRow)).toContain('alpha');
    const noModelRow = rowByTitle('No Model');
    expect(noModelRow.textContent).toContain('—');
    expect(mobileModel(noModelRow)).toContain('—');
    act(() => click(container!.querySelector('thead [data-slot="checkbox"]')!));
    const action = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Switch model',
    )!;
    act(() => click(action));
    const preview = document.querySelector('[role="dialog"]')!;
    const item = (name: string) =>
      Array.from(preview.querySelectorAll('li')).find((li) =>
        li.textContent?.includes(name),
      )!;
    expect(item('Primary Dup').textContent).toContain('Skipped: unsupported');
    expect(item('Stale Owner').textContent).toContain('Skipped: unsupported');
    expect(item('Live Work').textContent).toContain('Skipped: busy');
    expect(item('No Model').textContent).toContain('Skipped: unsupported');
  });

  it('renders error status, inline progress pills, mobile inline summary, and filters by error/background/PR states', async () => {
    sessionsState.sessions = [
      makeSession('s-err', {
        displayName: 'Errored task',
        hasTurnError: true,
        activeWorkState: 'idle',
      }),
      makeSession('s-run-bg', {
        displayName: 'Queued runner',
        hasActivePrompt: true,
        pendingPromptCount: 2,
        hasRunningBackgroundTasks: true,
        prs: [
          {
            number: 401,
            url: 'https://github.com/QwenLM/qwen-code/pull/401',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00Z',
              checks: 'failing',
              failingChecksTotal: 2,
            },
          },
        ],
      }),
      makeSession('s-merged', {
        displayName: 'Ready to closeout',
        prs: [
          {
            number: 402,
            url: 'https://github.com/QwenLM/qwen-code/pull/402',
            state: 'merged',
          },
        ],
      }),
    ];

    renderPanel('en');
    await flushAsync();

    // Error ranks ahead of Running and Idle.
    expect(rowTitles()).toEqual([
      'Errored task',
      'Queued runner',
      'Ready to closeout',
    ]);

    const errRow = rows()[0]!;
    expect(
      errRow.querySelector('[data-web-shell-session-status="error"]')
        ?.textContent,
    ).toBe('Error');
    expect(
      errRow.querySelector('[data-web-shell-session-status-cue="error"]'),
    ).not.toBeNull();
    // An errored session with no active/background work remains archivable & deletable.
    expect(
      (
        errRow.querySelector(
          'button[aria-label="Archive"]',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    expect(
      (errRow.querySelector('button[aria-label="Delete"]') as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    // High-density desktop progress pills + mobile inline summary strip.
    const runRow = rows()[1]!;
    expect(
      runRow.querySelector('[data-web-shell-session-queued="2"]')?.textContent,
    ).toContain('+2 queued');
    expect(
      runRow.querySelector('[data-web-shell-session-background="true"]')
        ?.textContent,
    ).toContain('Background');
    expect(
      runRow.querySelector('[data-web-shell-session-pr-status="failingCi"]')
        ?.textContent,
    ).toContain('CI failing (2)');
    const mobileSummary = runRow.querySelector(
      '[data-web-shell-overview-mobile-summary]',
    )!;
    expect(mobileSummary.textContent).toContain('Running');
    expect(mobileSummary.textContent).toContain('+2 queued');
    expect(mobileSummary.textContent).toContain('Background');
    expect(mobileSummary.textContent).toContain('CI failing (2)');

    // Filter chips: Errors, Background, PR needs action, PR merged.
    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-filter="error"]')!,
      ),
    );
    expect(rowTitles()).toEqual(['Errored task']);

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-filter="background"]',
        )!,
      ),
    );
    expect(rowTitles()).toEqual(['Queued runner']);

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-filter="prAttention"]',
        )!,
      ),
    );
    expect(rowTitles()).toEqual(['Queued runner']);

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-filter="prMerged"]',
        )!,
      ),
    );
    expect(rowTitles()).toEqual(['Ready to closeout']);
  });

  it('toggles parent/child grouping, aggregates child anomalies, expands children without opening, and preserves orphan children on filter', async () => {
    sessionsState.sessions = [
      makeSession('parent-a', {
        displayName: 'Parent Alpha',
        updatedAt: '2026-12-14T08:00:00Z',
      }),
      makeSession('child-err', {
        displayName: 'Child Failure',
        parentSessionId: 'parent-a',
        hasTurnError: true,
        updatedAt: '2026-12-14T08:05:00Z',
      }),
      makeSession('child-run', {
        displayName: 'Child Worker',
        parentSessionId: 'parent-a',
        hasActivePrompt: true,
        updatedAt: '2026-12-14T08:10:00Z',
      }),
      makeSession('idle-other', {
        displayName: 'Unrelated Idle',
        updatedAt: '2026-12-14T11:00:00Z',
      }),
    ];

    renderPanel('en');
    await flushAsync();
    // Flat by default.
    expect(rowTitles()).toHaveLength(4);

    // Enable parent/child grouping.
    const toggle = container!.querySelector(
      '[data-web-shell-overview-group-toggle]',
    ) as HTMLButtonElement;
    act(() => click(toggle));
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(rowTitles()).toEqual(['Parent Alpha', 'Unrelated Idle']);

    const parentRow = rows()[0]!;
    expect(
      parentRow.querySelector('[data-web-shell-overview-child-count="2"]')
        ?.textContent,
    ).toContain('2 sub-sessions');
    expect(
      parentRow.querySelector('[data-web-shell-overview-child-errors="1"]')
        ?.textContent,
    ).toContain('1 error');
    expect(
      parentRow.querySelector('[data-web-shell-overview-child-running="1"]')
        ?.textContent,
    ).toContain('1 running');

    // Expand parent without triggering session open or remounting the button.
    const expandBtn = parentRow.querySelector(
      '[data-web-shell-overview-group-expand]',
    ) as HTMLButtonElement;
    act(() => click(expandBtn));
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(expandBtn.isConnected).toBe(true);
    expect(expandBtn.getAttribute('aria-expanded')).toBe('true');
    expect(rowTitles()).toEqual([
      'Parent Alpha',
      'Child Failure',
      'Child Worker',
      'Unrelated Idle',
    ]);
    expect(
      rows()[1]!.querySelector('[data-web-shell-overview-child-row="true"]'),
    ).not.toBeNull();

    // Filtering to Errors surfaces the errored child as an orphan top-level row.
    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-filter="error"]')!,
      ),
    );
    expect(rowTitles()).toEqual(['Child Failure']);
    expect(
      rows()[0]!.querySelector('[data-web-shell-overview-orphan-child]'),
    ).not.toBeNull();
  });

  it('shows stack position, keeps stack numbering under filters, and opens the dependency chain', async () => {
    const stackPr = (number: number, head: string, base: string) => ({
      number,
      url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
      state: 'open' as const,
      headRefName: head,
      baseRefName: base,
    });
    sessionsState.sessions = [
      makeSession('base', {
        displayName: 'Base Task',
        prs: [stackPr(701, 'feat/base', 'main')],
      }),
      makeSession('middle', {
        displayName: 'Middle Task',
        hasTurnError: true,
        prs: [stackPr(702, 'feat/middle', 'feat/base')],
      }),
      makeSession('top', {
        displayName: 'Top Task',
        prs: [stackPr(703, 'feat/top', 'feat/middle')],
      }),
      makeSession('solo', { displayName: 'Solo Task' }),
    ];

    renderPanel('en');
    await flushAsync();

    const stackBadge = (title: string) =>
      rowByTitle(title).querySelector<HTMLElement>(
        '[data-web-shell-overview-stack]',
      );
    expect(stackBadge('Base Task')?.textContent?.trim()).toBe('1/3');
    expect(
      stackBadge('Middle Task')?.getAttribute('data-web-shell-overview-stack'),
    ).toBe('2/3');
    expect(stackBadge('Top Task')?.textContent?.trim()).toBe('3/3');
    expect(stackBadge('Solo Task')).toBeNull();

    // Filtering away sibling members must not renumber the remaining stack.
    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-filter="error"]')!,
      ),
    );
    expect(rowTitles()).toEqual(['Middle Task']);
    expect(
      stackBadge('Middle Task')?.getAttribute('data-web-shell-overview-stack'),
    ).toBe('2/3');

    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-filter="all"]')!,
      ),
    );
    const stackOnly = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-stack-only-toggle]',
    )!;
    act(() => click(stackOnly));
    expect(stackOnly.getAttribute('aria-pressed')).toBe('true');
    expect(rowTitles().sort()).toEqual([
      'Base Task',
      'Middle Task',
      'Top Task',
    ]);

    onOpenSession.mockClear();
    act(() => click(stackBadge('Middle Task')!));
    await flushAsync();
    expect(onOpenSession).not.toHaveBeenCalled();
    const details = document.body.querySelector(
      '[data-web-shell-overview-stack-details]',
    );
    expect(details?.textContent).toContain('Stack 2/3');
    const members = Array.from(
      details!.querySelectorAll('[data-web-shell-overview-stack-member]'),
    );
    expect(members.map((member) => member.textContent?.trim())).toEqual([
      '#701',
      '#702 (current)',
      '#703',
    ]);
    expect(
      details!.querySelector('[data-web-shell-overview-stack-current]')
        ?.textContent,
    ).toContain('#702');
    act(() => click(members[0]!));
    expect(onOpenSession).toHaveBeenCalledWith(
      'base',
      '/ws-primary',
      undefined,
    );
  });

  it('opens the filtered stack header without inferring verdicts or revealing hidden sessions', async () => {
    sessionsState.sessions = [
      makeSession('root', { displayName: 'Root', hasTurnError: true }),
      makeSession('left', {
        displayName: 'Left',
        hasTurnError: true,
        dependsOnSessionIds: ['root'],
      }),
      makeSession('right', {
        displayName: 'Hidden sibling',
        dependsOnSessionIds: ['root'],
      }),
      makeSession('join', {
        displayName: 'Join',
        hasTurnError: true,
        dependsOnSessionIds: ['left', 'right'],
      }),
    ];
    renderPanel();
    await flushAsync();
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-stack-group-toggle]',
        )!,
      ),
    );
    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-filter="error"]')!,
      ),
    );
    expect(rowTitles()).toEqual(['Root']);
    const selector = '[data-web-shell-overview-stack-details]';
    expect(document.querySelector(selector)).toBeNull();
    act(() =>
      click(
        rowByTitle('Root').querySelector('[data-web-shell-overview-stack]')!,
      ),
    );
    await flushAsync();
    const details = document.querySelector(selector)!;
    expect(details.textContent).toContain('3 stacked sessions');
    expect(details.textContent).toContain('Downstream: Left · —');
    expect(details.textContent).toContain('Upstream: Left · —');
    expect(details.textContent).not.toMatch(
      /Hidden sibling|right|blocked|satisfied|unknown/i,
    );
    expect(details.querySelectorAll('li')).toHaveLength(3);
    expect(rowTitles()).toEqual(['Root']);
    act(() =>
      click(
        details.querySelector('[aria-label="Open stacked session: Join"]')!,
      ),
    );
    expect(onOpenSession).toHaveBeenCalledWith(
      'join',
      '/ws-primary',
      undefined,
    );
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });

  it('switches between flat, parent, and stack grouping with stack-wide aggregates', async () => {
    const stackPr = (number: number, head: string, base: string) => ({
      number,
      url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
      state: 'open' as const,
      headRefName: head,
      baseRefName: base,
    });
    sessionsState.sessions = [
      makeSession('base', {
        displayName: 'Base Task',
        prs: [stackPr(701, 'feat/base', 'main')],
      }),
      makeSession('middle', {
        displayName: 'Middle Task',
        hasTurnError: true,
        prs: [stackPr(702, 'feat/middle', 'feat/base')],
      }),
      makeSession('top', {
        displayName: 'Top Task',
        prs: [stackPr(703, 'feat/top', 'feat/middle')],
      }),
      makeSession('parent', { displayName: 'Parent Task' }),
      makeSession('child', {
        displayName: 'Child Task',
        parentSessionId: 'parent',
      }),
      makeSession('solo', { displayName: 'Solo Task' }),
    ];

    renderPanel('en');
    await flushAsync();
    expect(rowTitles()).toHaveLength(6);
    const parentToggle = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-group-toggle]',
      )!;
    const stackToggle = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-stack-group-toggle]',
      )!;

    act(() => click(parentToggle()));
    expect(parentToggle().getAttribute('aria-pressed')).toBe('true');
    expect(stackToggle().getAttribute('aria-pressed')).toBe('false');
    expect(rowTitles()).toHaveLength(5);
    expect(rowTitles()).not.toContain('Child Task');

    act(() => click(stackToggle()));
    expect(parentToggle().getAttribute('aria-pressed')).toBe('false');
    expect(stackToggle().getAttribute('aria-pressed')).toBe('true');
    expect(
      window.localStorage.getItem(
        'qwen-web-shell-session-overview-group-by-parent',
      ),
    ).toBe('stack');
    expect(rowTitles().sort()).toEqual([
      'Base Task',
      'Child Task',
      'Parent Task',
      'Solo Task',
    ]);
    const stackRow = rowByTitle('Base Task');
    expect(
      stackRow.querySelector('[data-web-shell-overview-stack="1/3"]'),
    ).not.toBeNull();
    expect(
      stackRow.querySelector('[data-web-shell-overview-stack-group-count="3"]')
        ?.textContent,
    ).toContain('3 stacked sessions');
    expect(
      stackRow.querySelector('[data-web-shell-overview-child-errors="1"]')
        ?.textContent,
    ).toContain('1 error');
    const expand = stackRow.querySelector(
      '[data-web-shell-overview-group-expand]',
    ) as HTMLButtonElement;
    expect(expand.getAttribute('aria-label')).toBe(
      'Expand stacked sessions for Base Task',
    );
    act(() => click(expand));
    expect(expand.getAttribute('aria-expanded')).toBe('true');
    const expandedTitles = rowTitles();
    expect(expandedTitles.indexOf('Middle Task')).toBeLessThan(
      expandedTitles.indexOf('Top Task'),
    );
    expect(
      rowByTitle('Middle Task').querySelector(
        '[data-web-shell-overview-child-row="true"]',
      ),
    ).not.toBeNull();

    const stackOnly = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-stack-only-toggle]',
    )!;
    act(() => click(stackOnly));
    expect(rowTitles()).toEqual(['Base Task', 'Middle Task', 'Top Task']);
    const filter = (name: string) =>
      container!.querySelector(`[data-web-shell-overview-filter="${name}"]`)!;
    act(() => click(filter('error')));
    expect(rowTitles()).toEqual(['Middle Task']);
    const pill = rowByTitle('Middle Task').querySelector(
      '[data-web-shell-overview-stack]',
    )!;
    act(() => click(pill));
    await flushAsync();
    const chain = document.querySelector(
      '[data-web-shell-overview-stack-chain]',
    )!;
    expect(chain.textContent).toContain('#702');
    expect(chain.textContent).not.toMatch(/#701|#703|base|top/i);
    expect(chain.querySelector('button')).toBeNull();
    act(() => click(filter('all')));
    act(() => click(stackToggle()));
    expect(stackToggle().getAttribute('aria-pressed')).toBe('false');
    expect(parentToggle().getAttribute('aria-pressed')).toBe('false');
    expect(rowTitles().sort()).toEqual([
      'Base Task',
      'Middle Task',
      'Top Task',
    ]);
  });

  it('summarizes group merge progress, blockers, and queued prompts', async () => {
    sessionsState.sessions = [
      makeSession('base', {
        displayName: 'Base Task',
        prs: [
          {
            number: 901,
            url: 'https://github.com/QwenLM/qwen-code/pull/901',
            state: 'merged',
            headRefName: 'feat/base',
            baseRefName: 'main',
          },
        ],
      }),
      makeSession('ready', {
        displayName: 'Ready Task',
        prs: [
          {
            number: 902,
            url: 'https://github.com/QwenLM/qwen-code/pull/902',
            state: 'open',
            headRefName: 'feat/ready',
            baseRefName: 'feat/base',
            activity: {
              observedAt: '2026-12-14T10:00:00Z',
              commentsObservedAt: '2026-12-14T10:00:00Z',
              mergeStateStatus: 'clean',
              unresolvedReviewThreads: 0,
            },
          },
        ],
      }),
      makeSession('blocked', {
        displayName: 'Blocked Task',
        pendingPromptCount: 2,
        prs: [
          {
            number: 903,
            url: 'https://github.com/QwenLM/qwen-code/pull/903',
            state: 'open',
            headRefName: 'feat/blocked',
            baseRefName: 'feat/ready',
            activity: {
              observedAt: '2026-12-14T10:00:00Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
    ];

    renderPanel('en');
    await flushAsync();
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-stack-group-toggle]',
        )!,
      ),
    );
    const row = rowByTitle('Base Task');
    const progress = row.querySelector(
      '[data-web-shell-overview-child-progress="1/3"]',
    );
    expect(progress?.textContent).toContain('1/3 merged');
    expect(progress?.textContent).toContain('1 ready');
    expect(progress?.getAttribute('data-web-shell-overview-child-ready')).toBe(
      '1',
    );
    expect(
      row.querySelector('[data-web-shell-overview-child-blocked="1"]')
        ?.textContent,
    ).toContain('1 blocked');
    expect(
      row.querySelector('[data-web-shell-overview-child-queued="2"]')
        ?.textContent,
    ).toContain('+2 queued');
    expect(
      row.querySelector('[data-web-shell-overview-child-pr-alerts="1"]')
        ?.textContent,
    ).toContain('1 PR alert');
  });

  it('renders localized group progress and blocker summaries in zh-CN', async () => {
    sessionsState.sessions = [
      makeSession('base-zh', {
        displayName: '基础任务',
        prs: [
          {
            number: 911,
            url: 'https://github.com/QwenLM/qwen-code/pull/911',
            state: 'merged',
            headRefName: 'feat/zh-base',
            baseRefName: 'main',
          },
        ],
      }),
      makeSession('top-zh', {
        displayName: '阻塞任务',
        pendingPromptCount: 2,
        prs: [
          {
            number: 912,
            url: 'https://github.com/QwenLM/qwen-code/pull/912',
            state: 'open',
            headRefName: 'feat/zh-top',
            baseRefName: 'feat/zh-base',
            activity: {
              observedAt: '2026-12-14T10:00:00Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
    ];

    renderPanel('zh-CN');
    await flushAsync();
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-stack-group-toggle]',
        )!,
      ),
    );
    const text = rowByTitle('基础任务').textContent ?? '';
    expect(text).toContain('2 个堆叠会话');
    expect(text).toContain('1/2 已合并');
    expect(text).toContain('1 阻塞');
    expect(text).toContain('排队 +2');
    expect(text).toContain('1 PR 告警');
  });

  it('marks upstream waits and downstream impact on stacked rows and stack groups', async () => {
    sessionsState.sessions = [
      makeSession('base', {
        displayName: 'Base Task',
        prs: [
          {
            number: 1001,
            url: 'https://github.com/QwenLM/qwen-code/pull/1001',
            state: 'open',
            headRefName: 'feat/base',
            baseRefName: 'main',
            activity: {
              observedAt: '2026-12-14T10:00:00Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
      makeSession('mid', {
        displayName: 'Mid Task',
        prs: [
          {
            number: 1002,
            url: 'https://github.com/QwenLM/qwen-code/pull/1002',
            state: 'open',
            headRefName: 'feat/mid',
            baseRefName: 'feat/base',
          },
        ],
      }),
      makeSession('top', {
        displayName: 'Top Task',
        prs: [
          {
            number: 1003,
            url: 'https://github.com/QwenLM/qwen-code/pull/1003',
            state: 'open',
            headRefName: 'feat/top',
            baseRefName: 'feat/mid',
          },
        ],
      }),
    ];

    renderPanel('en');
    await flushAsync();
    const baseRow = rowByTitle('Base Task');
    expect(
      baseRow.querySelector('[data-web-shell-overview-downstream-impact="2"]')
        ?.textContent,
    ).toContain('2 downstream');
    expect(
      baseRow.querySelector('[data-web-shell-overview-waiting-upstream]'),
    ).toBeNull();
    expect(
      rowByTitle('Mid Task').querySelector(
        '[data-web-shell-overview-waiting-upstream="1"]',
      )?.textContent,
    ).toContain('Waiting upstream');
    expect(
      rowByTitle('Top Task').querySelector(
        '[data-web-shell-overview-waiting-upstream="1"]',
      )?.textContent,
    ).toContain('Waiting upstream');

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-stack-group-toggle]',
        )!,
      ),
    );
    const stackRow = rowByTitle('Base Task');
    expect(
      stackRow.querySelector('[data-web-shell-overview-child-downstream="2"]')
        ?.textContent,
    ).toContain('2 downstream');
    expect(
      stackRow.querySelector('[data-web-shell-overview-downstream-impact]'),
    ).toBeNull();
  });

  it('renders localized upstream waits and downstream impact in zh-CN', async () => {
    sessionsState.sessions = [
      makeSession('base-zh', {
        displayName: '基础任务',
        prs: [
          {
            number: 1011,
            url: 'https://github.com/QwenLM/qwen-code/pull/1011',
            state: 'open',
            headRefName: 'feat/zh-base',
            baseRefName: 'main',
            activity: {
              observedAt: '2026-12-14T10:00:00Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
      makeSession('top-zh', {
        displayName: '下游任务',
        prs: [
          {
            number: 1012,
            url: 'https://github.com/QwenLM/qwen-code/pull/1012',
            state: 'open',
            headRefName: 'feat/zh-top',
            baseRefName: 'feat/zh-base',
          },
        ],
      }),
    ];

    renderPanel('zh-CN');
    await flushAsync();
    expect(rowByTitle('基础任务').textContent).toContain('影响 1 下游');
    expect(rowByTitle('下游任务').textContent).toContain('等待上游');
  });

  it('renders localized zh-CN mission-control labels, progress pills, and confirmation dialogs', async () => {
    sessionsState.sessions = [
      makeSession('s-err-zh', {
        displayName: '失败任务',
        hasTurnError: true,
        activeWorkState: 'idle',
      }),
      makeSession('s-run-zh', {
        displayName: '运行任务',
        hasActivePrompt: true,
        pendingPromptCount: 2,
        hasRunningBackgroundTasks: true,
        prs: [
          {
            number: 501,
            url: 'https://github.com/QwenLM/qwen-code/pull/501',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00Z',
              checks: 'failing',
              failingChecksTotal: 2,
            },
          },
        ],
      }),
    ];

    renderPanel('zh-CN');
    await flushAsync();

    expect(
      container!.querySelector('[data-web-shell-overview-filter="error"]')
        ?.textContent,
    ).toContain('报错');
    expect(
      container!.querySelector('[data-web-shell-overview-filter="background"]')
        ?.textContent,
    ).toContain('后台任务');
    expect(
      container!.querySelector('[data-web-shell-overview-filter="prAttention"]')
        ?.textContent,
    ).toContain('PR 需处理');
    expect(
      container!.querySelector('[data-web-shell-overview-filter="prMerged"]')
        ?.textContent,
    ).toContain('PR 已合并待收尾');
    expect(
      container!.querySelector('[data-web-shell-overview-group-toggle]')
        ?.textContent,
    ).toContain('父子归组');
    expect(
      container!.querySelector('[data-web-shell-overview-stack-group-toggle]')
        ?.textContent,
    ).toContain('Stack 归组');
    expect(
      container!.querySelector('[data-web-shell-overview-stack-only-toggle]')
        ?.textContent,
    ).toContain('仅堆叠');

    const runRow = rows()[1]!;
    expect(runRow.textContent).toContain('排队 +2');
    expect(runRow.textContent).toContain('后台任务');
    expect(runRow.textContent).toContain('CI 失败 (2)');

    const stopBtn = runRow.querySelector(
      '[data-web-shell-session-stop]',
    ) as HTMLButtonElement;
    expect(stopBtn.getAttribute('aria-label')).toBe('停止回合');
    act(() => click(stopBtn));
    expect(document.body.textContent).toContain('停止当前回合？');
  });
});

describe('SessionOverviewPanel inline & batch stop/release controls', () => {
  it('supports inline Stop and Release with confirmation, enforces untrusted & ambiguous guards, and routes standalone refreshes separately', async () => {
    sessionsState.sessions = [
      makeSession('current-idle', {
        displayName: 'Current Idle',
        clientCount: 1,
      }),
      makeSession('detached-idle', {
        displayName: 'Detached Live Idle',
        clientCount: 0,
        activeWorkState: 'idle',
      }),
      makeSession('cold-idle', {
        displayName: 'Cold Disk Idle',
        clientCount: 0,
      }),
      makeSession('dup-live', {
        displayName: 'Primary Dup',
        hasActivePrompt: true,
      }),
    ];
    otherWorkspaceSessions = {
      '/ws-trusted': [
        makeSession('trusted-run', {
          workspaceCwd: '/ws-trusted',
          displayName: 'Trusted Runner',
          hasActivePrompt: true,
        }),
        makeSession('dup-live', {
          workspaceCwd: '/ws-trusted',
          displayName: 'Trusted Dup',
          hasActivePrompt: true,
        }),
      ],
      '/ws-untrusted': [
        makeSession('untrusted-run', {
          workspaceCwd: '/ws-untrusted',
          displayName: 'Untrusted Runner',
          hasActivePrompt: true,
        }),
      ],
    };
    standaloneSessions = [
      makeStandalone('sa-run', {
        displayName: 'Standalone Runner',
        hasActivePrompt: true,
      }),
    ];

    renderPanel('en');
    await flushAsync();

    // Cold disk session and current session must NOT render a Release button.
    expect(
      rowByTitle('Cold Disk Idle').querySelector(
        '[data-web-shell-session-release]',
      ),
    ).toBeNull();
    expect(
      rowByTitle('Current Idle').querySelector(
        '[data-web-shell-session-release]',
      ),
    ).toBeNull();

    // Ambiguous live session ID across two workspaces disables Stop with explanation.
    const dupStop = rowByTitle('Primary Dup').querySelector(
      '[data-web-shell-session-stop]',
    ) as HTMLButtonElement;
    expect(dupStop.disabled).toBe(true);
    expect(dupStop.title).toContain('same ID');

    // An untrusted workspace is never enumerated into the overview at all, so
    // its sessions cannot be mutated from here (the trust gate itself is pinned
    // by the stale-card test below, where such a card does reach the table).
    expect(rowTitles()).not.toContain('Untrusted Runner');

    // Inline Release on detached live idle session (clientCount: 0, activeWorkState: 'idle').
    const releaseBtn = rowByTitle('Detached Live Idle').querySelector(
      '[data-web-shell-session-release]',
    ) as HTMLButtonElement;
    expect(releaseBtn.disabled).toBe(false);
    act(() => click(releaseBtn));
    expect(document.body.textContent).toContain('Release idle session?');
    act(() =>
      click(document.querySelector('[data-slot="alert-dialog-action"]')!),
    );
    await flushAsync();
    expect(workspaceActions.releaseSession).toHaveBeenCalledWith(
      'detached-idle',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/ws-primary',
    );

    // Inline Stop on standalone session calls client.cancel and refreshes standalone (NEVER refreshWorkspace on internal root).
    sessionCatalogController.refreshWorkspace.mockClear();
    standaloneListPage.mockClear();
    const saStop = rowByTitle('Standalone Runner').querySelector(
      '[data-web-shell-session-stop]',
    ) as HTMLButtonElement;
    expect(saStop.disabled).toBe(false);
    act(() => click(saStop));
    expect(document.body.textContent).toContain('Stop active turn?');
    act(() =>
      click(document.querySelector('[data-slot="alert-dialog-action"]')!),
    );
    await flushAsync();
    expect(workspaceClient.cancel).toHaveBeenCalledWith('sa-run', undefined, {
      cancelReason: 'user',
    });
    expect(sessionCatalogController.refreshWorkspace).not.toHaveBeenCalled();
    expect(standaloneListPage).toHaveBeenCalled();
  });

  it('executes batch Stop and Release with partial failure retention and error summary', async () => {
    sessionsState.sessions = [
      makeSession('run-ok', {
        displayName: 'Run OK',
        hasActivePrompt: true,
      }),
      makeSession('run-fail', {
        displayName: 'Run Fail',
        hasActivePrompt: true,
      }),
      makeSession('idle-live', {
        displayName: 'Idle Live',
        clientCount: 1,
      }),
    ];
    workspaceClient.cancel.mockImplementation(async (id: string) => {
      if (id === 'run-fail') throw new Error('bridge busy');
    });

    renderPanel('en');
    await flushAsync();

    // Select all 3 mixed rows (2 running + 1 live idle).
    act(() => click(container!.querySelector('thead [data-slot="checkbox"]')!));

    const bulkStop = container!.querySelector(
      '[data-web-shell-overview-bulk-stop]',
    ) as HTMLButtonElement;
    const bulkRelease = container!.querySelector(
      '[data-web-shell-overview-bulk-release]',
    ) as HTMLButtonElement;
    expect(bulkStop.disabled).toBe(false);
    expect(bulkStop.textContent).toContain('Stop (2)');
    expect(bulkRelease.disabled).toBe(false);
    expect(bulkRelease.textContent).toContain('Release (1)');

    // Execute batch Stop: 1 succeeds, 1 fails.
    act(() => click(bulkStop));
    expect(document.body.textContent).toContain('Stop 2 active sessions?');
    act(() =>
      click(document.querySelector('[data-slot="alert-dialog-action"]')!),
    );
    await flushAsync();

    expect(workspaceClient.cancel).toHaveBeenCalledWith('run-ok', undefined, {
      cancelReason: 'user',
    });
    expect(workspaceClient.cancel).toHaveBeenCalledWith('run-fail', undefined, {
      cancelReason: 'user',
    });
    expect(container!.textContent).toContain(
      'Stopped 1 of 2 sessions; 1 failed (Run Fail: bridge busy)',
    );

    // Succeeded row is deselected; failed row and untouched idle row remain selected.
    const checkboxes = rows().map((tr) =>
      tr.querySelector('td [data-slot="checkbox"]')!.getAttribute('data-state'),
    );
    expect(checkboxes).toEqual(['unchecked', 'checked', 'checked']);
  });

  it('keeps child selections across a group collapse and still stops collapsed children', async () => {
    sessionsState.sessions = [
      makeSession('p', {
        displayName: 'Parent',
        updatedAt: '2026-12-14T08:00:00Z',
      }),
      makeSession('c1', {
        displayName: 'Child one',
        parentSessionId: 'p',
        hasActivePrompt: true,
        updatedAt: '2026-12-14T08:05:00Z',
      }),
      makeSession('c2', {
        displayName: 'Child two',
        parentSessionId: 'p',
        hasActivePrompt: true,
        updatedAt: '2026-12-14T08:10:00Z',
      }),
    ];
    renderPanel('en');
    await flushAsync();

    const expandBtn = () =>
      rows()[0]!.querySelector(
        '[data-web-shell-overview-group-expand]',
      ) as HTMLButtonElement;
    const checkState = (title: string) =>
      rowByTitle(title)
        .querySelector('td [data-slot="checkbox"]')!
        .getAttribute('data-state');

    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-group-toggle]')!,
      ),
    );
    act(() => click(expandBtn()));
    act(() =>
      click(
        rowByTitle('Child one').querySelector('td [data-slot="checkbox"]')!,
      ),
    );
    act(() =>
      click(
        rowByTitle('Child two').querySelector('td [data-slot="checkbox"]')!,
      ),
    );
    const footer = () =>
      container!.querySelector('[data-web-shell-session-footer]')!
        .textContent ?? '';
    expect(footer()).toContain('2 of 3 row(s) selected.');
    expect(bulkButton('stop').disabled).toBe(false);

    // Collapsing hides the child rows but must not destroy their selection.
    // The denominator stays the selection's universe, never the rendered rows.
    act(() => click(expandBtn()));
    expect(rowTitles()).toEqual(['Parent']);
    expect(footer()).toContain('2 of 3 row(s) selected.');
    expect(bulkButton('stop').disabled).toBe(false);

    // Re-expanding restores the very same checked rows.
    act(() => click(expandBtn()));
    expect(checkState('Child one')).toBe('checked');
    expect(checkState('Child two')).toBe('checked');

    // Toggling grouping is a view change too: it must not discard the batch.
    const groupToggle = () =>
      container!.querySelector('[data-web-shell-overview-group-toggle]')!;
    act(() => click(groupToggle()));
    expect(footer()).toContain('2 of 3 row(s) selected.');
    expect(bulkButton('stop').disabled).toBe(false);
    act(() => click(groupToggle()));
    act(() => click(expandBtn()));
    expect(rowTitles()).toEqual(['Parent']);
    expect(footer()).toContain('2 of 3 row(s) selected.');

    // The header must clear off-screen selections, not only arm them.
    const header = () =>
      container!.querySelector('thead [data-slot="checkbox"]')!;
    expect(header().getAttribute('data-state')).toBe('indeterminate');
    for (
      let i = 0;
      i < 3 && header().getAttribute('data-state') !== 'unchecked';
      i++
    ) {
      act(() => click(header()));
    }
    expect(header().getAttribute('data-state')).toBe('unchecked');
    expect(footer()).not.toContain('selected');
    expect(
      container!.querySelector('[data-web-shell-overview-bulk-stop]'),
    ).toBeNull();

    // Re-arm and confirm a batch launched while collapsed reaches both children.
    act(() => click(header()));
    expect(footer()).toContain('3 of 3 row(s) selected.');
    act(() => click(bulkButton('stop')));
    act(() =>
      click(document.querySelector('[data-slot="alert-dialog-action"]')!),
    );
    await flushAsync();
    expect(workspaceClient.cancel).toHaveBeenCalledWith('c1', undefined, {
      cancelReason: 'user',
    });
    expect(workspaceClient.cancel).toHaveBeenCalledWith('c2', undefined, {
      cancelReason: 'user',
    });
  });

  it('persists the grouping preference across a remount', async () => {
    sessionsState.sessions = [makeSession('solo', { displayName: 'Solo' })];
    renderPanel('en');
    await flushAsync();
    const toggle = () =>
      container!.querySelector(
        '[data-web-shell-overview-group-toggle]',
      ) as HTMLButtonElement;
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    act(() => click(toggle()));
    expect(
      window.localStorage.getItem(
        'qwen-web-shell-session-overview-group-by-parent',
      ),
    ).toBe('1');

    act(() => root!.unmount());
    root = null;
    container!.remove();
    container = null;
    renderPanel('en');
    await flushAsync();
    expect(toggle().getAttribute('aria-pressed')).toBe('true');

    const stackToggle = () =>
      container!.querySelector(
        '[data-web-shell-overview-stack-group-toggle]',
      ) as HTMLButtonElement;
    act(() => click(stackToggle()));
    expect(stackToggle().getAttribute('aria-pressed')).toBe('true');
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(
      window.localStorage.getItem(
        'qwen-web-shell-session-overview-group-by-parent',
      ),
    ).toBe('stack');

    act(() => root!.unmount());
    root = null;
    container!.remove();
    container = null;
    renderPanel('en');
    await flushAsync();
    expect(stackToggle().getAttribute('aria-pressed')).toBe('true');
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps a single batch in flight when stop is re-triggered mid-batch', async () => {
    sessionsState.sessions = [
      makeSession('r1', { displayName: 'Runner one', hasActivePrompt: true }),
      makeSession('r2', { displayName: 'Runner two', hasActivePrompt: true }),
    ];
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    workspaceClient.cancel.mockImplementation(() => gate);

    renderPanel('en');
    await flushAsync();
    act(() => click(container!.querySelector('thead [data-slot="checkbox"]')!));
    act(() => click(bulkButton('stop')));
    act(() =>
      click(document.querySelector('[data-slot="alert-dialog-action"]')!),
    );
    await flushAsync();
    expect(workspaceClient.cancel).toHaveBeenCalledTimes(2);

    // In flight: the confirm dialog is gone and every stop entry point is busy.
    expect(
      document.querySelector('[data-slot="alert-dialog-action"]'),
    ).toBeNull();
    expect(bulkButton('stop').disabled).toBe(true);
    for (const tr of rows()) {
      expect(
        (tr.querySelector('[data-web-shell-session-stop]') as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    }
    act(() => click(bulkButton('stop')));
    expect(
      document.querySelector('[data-slot="alert-dialog-action"]'),
    ).toBeNull();

    await act(async () => {
      openGate();
      await gate;
    });
    await flushAsync();
    expect(workspaceClient.cancel).toHaveBeenCalledTimes(2);
    expect(workspaceClient.cancel).toHaveBeenCalledWith('r1', undefined, {
      cancelReason: 'user',
    });
    expect(workspaceClient.cancel).toHaveBeenCalledWith('r2', undefined, {
      cancelReason: 'user',
    });
  });

  it('withholds Stop and Release for cards outside primary and trusted scopes', async () => {
    // A landed catalog page can outlive trust revocation or unregistration:
    // the card still renders, but no owner-routed mutation may target it.
    sessionsState.sessions = [
      makeSession('untrusted-stale', {
        workspaceCwd: '/ws-untrusted',
        displayName: 'Revoked trust',
        hasActivePrompt: true,
        clientCount: 1,
      }),
      makeSession('unknown-stale', {
        workspaceCwd: '/ws-unknown',
        displayName: 'Unregistered',
        activeWorkState: 'idle',
        clientCount: 1,
      }),
    ];
    renderPanel('en');
    await flushAsync();
    const stop = rowByTitle('Revoked trust').querySelector(
      '[data-web-shell-session-stop]',
    ) as HTMLButtonElement;
    const release = rowByTitle('Unregistered').querySelector(
      '[data-web-shell-session-release]',
    ) as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
    expect(release.disabled).toBe(true);
    expect(
      rowByTitle('Revoked trust').querySelector(
        '[data-web-shell-session-release]',
      ),
    ).toBeNull();
    act(() => click(stop));
    act(() => click(release));
    expect(
      document.querySelector('[data-slot="alert-dialog-action"]'),
    ).toBeNull();
    expect(workspaceClient.cancel).not.toHaveBeenCalled();
    expect(workspaceClient.closeSession).not.toHaveBeenCalled();
    expect(workspaceActions.releaseSession).not.toHaveBeenCalled();
  });

  it('offers neither Stop nor Release for a realtime voice session', async () => {
    sessionsState.sessions = [
      makeSession('voice-active', {
        displayName: 'Voice active',
        sourceType: 'qwen-live',
        hasActivePrompt: true,
        clientCount: 1,
      }),
      makeSession('voice-idle', {
        displayName: 'Voice idle',
        sourceId: 'realtime_voice:abc',
        activeWorkState: 'idle',
        clientCount: 1,
      }),
    ];
    renderPanel('en');
    await flushAsync();
    for (const title of ['Voice active', 'Voice idle']) {
      const tr = rows().find(
        (row) =>
          row
            .querySelector('[data-web-shell-session-title]')
            ?.textContent?.trim() === title,
      )!;
      expect(tr.querySelector('[data-web-shell-session-stop]')).toBeNull();
      expect(tr.querySelector('[data-web-shell-session-release]')).toBeNull();
      expect(
        (tr.querySelector('button[aria-label="Archive"]') as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      expect(
        (tr.querySelector('button[aria-label="Delete"]') as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    }
    // Bulk is where the eligibility terms bite: the render guard above cannot
    // hide a voice row from a selection-driven batch.
    act(() => click(container!.querySelector('thead [data-slot="checkbox"]')!));
    expect(bulkButton('stop').disabled).toBe(true);
    expect(bulkButton('release').disabled).toBe(true);
    expect(workspaceClient.cancel).not.toHaveBeenCalled();
    expect(workspaceActions.releaseSession).not.toHaveBeenCalled();
  });
});
