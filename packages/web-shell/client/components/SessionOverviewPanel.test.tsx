// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionClient,
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../daemon/session/types';
import { DaemonAvailabilityContext } from '../daemon/availability-context.js';
import {
  DaemonUnavailableError,
  type DaemonAvailability,
  type DaemonAvailabilityState,
} from '../daemon/availability.js';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';
import { I18nProvider } from '../i18n';
import {
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiOwner,
} from '../mcpAppHostContext';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// jsdom lacks PointerEvent; radix popovers/dropdowns dispatch pointer events
// to open, so the test helper needs a usable constructor (mirrors the sidebar
// tests).
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
// radix Select calls hasPointerCapture during pointer handling; jsdom does not
// implement it (mirrors the sidebar tests).
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

// --- Mutable mock state, reset in beforeEach ---
let connectionState: {
  sessionId?: string;
  clientId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
let workspaceCapabilities: DaemonCapabilities | undefined;
let generatedUiOwner: McpAppGeneratedUiOwner | undefined;
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};
let statusState: {
  report?: { full?: { sessions: DaemonStatusReportSession[] } };
};
// Live sessions the mock daemon returns per non-primary workspace cwd.
let otherWorkspaceSessions: Record<string, DaemonSessionSummary[]>;
// Standalone pages queued (FIFO) for the mocked listStandaloneSessionsPage.
let standalonePages: {
  sessions: DaemonStandaloneSessionSummary[];
  nextCursor?: string;
}[];
const standaloneListPage = vi.fn();
// Options captured from the (mocked) useScopedSessions call, so tests can
// assert the live-state vs catalog-poll fallback.
let scopedSessionsOptions: { pollIntervalMs?: number };
let workspaceLiveStateOptions: {
  enabled: boolean;
  pollIntervalMs?: number;
  workspaceCwds?: string[];
  maxBatchWorkspaces?: number;
};
let statusReportOptions: { autoLoad?: boolean; detail?: string };
const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
// Stable client object (per test) so the other-workspace hook's load callback
// keeps a stable identity and its effect doesn't loop.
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
};
const catalog = () =>
  getSessionCatalogStore(workspaceClient as unknown as DaemonClient);
// Primary-workspace actions surfaced by useWorkspace / useActions.
let workspaceActions: {
  deleteSession: ReturnType<typeof vi.fn>;
  archiveSession: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  bindSessionPr: ReturnType<typeof vi.fn>;
  unbindSessionPr: ReturnType<typeof vi.fn>;
  exportSession: ReturnType<typeof vi.fn>;
  restoreWorktreeSession: ReturnType<typeof vi.fn>;
};

const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => statusState.report);
// useDaemonResource arms its fetch from a passive effect keyed on autoLoad, so
// any commit that renders autoLoad=true issues the request and a later
// re-render cannot cancel it. Record that arming boundary, not just the last
// options object.
const statusAutoLoadFetch = vi.fn();
let statusAutoLoadArmed = false;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: (options: { autoLoad?: boolean; detail?: string } = {}) => {
    statusReportOptions = options;
    const autoLoad = options.autoLoad === true;
    if (autoLoad && !statusAutoLoadArmed) {
      statusAutoLoadArmed = true;
      statusAutoLoadFetch();
    } else if (!autoLoad) {
      statusAutoLoadArmed = false;
    }
    return { ...statusState, reload: statusReload };
  },
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: workspaceCapabilities ?? connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: (
    _workspaceCwd: string | undefined,
    options: { pollIntervalMs?: number } = {},
  ) => {
    scopedSessionsOptions = options;
    const inFlight = React.useRef(false);
    React.useEffect(() => {
      if (options.pollIntervalMs === undefined) return;
      const timer = setInterval(() => {
        if (document.hidden || inFlight.current) return;
        inFlight.current = true;
        void sessionsReload().finally(() => {
          inFlight.current = false;
        });
      }, options.pollIntervalMs);
      return () => clearInterval(timer);
    }, [options.pollIntervalMs]);
    return { ...sessionsState, reload: sessionsReload };
  },
}));

// The live-state channel itself is exercised by the session-catalog tests;
// the panel just needs its group-catalog return (always empty here).
vi.mock('../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: (
    _client: unknown,
    options: {
      enabled: boolean;
      workspaceCwds?: string[];
      pollIntervalMs?: number;
      maxBatchWorkspaces?: number;
    },
  ) => {
    workspaceLiveStateOptions = options;
    return new Map();
  },
}));

vi.mock('../session-catalog/session-catalog-hooks', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../session-catalog/session-catalog-hooks')
  >()),
  useSessionCatalogController: () => sessionCatalogController,
}));

const { SessionOverviewPanel, deriveSessionCards } = await import(
  './SessionOverviewPanel'
);

function session(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/w',
    updatedAt: '2026-07-06T10:00:00.000Z',
    ...extra,
  };
}

function standaloneSession(
  id: string,
  extra: Partial<DaemonStandaloneSessionSummary> = {},
): DaemonStandaloneSessionSummary {
  return {
    ...session(id, { workspaceCwd: '/standalone' }),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    ...extra,
  };
}

function statusSession(
  id: string,
  extra: Partial<DaemonStatusReportSession> = {},
): DaemonStatusReportSession {
  return {
    sessionId: id,
    workspaceCwd: '/w',
    createdAt: '2026-07-06T09:00:00.000Z',
    clientCount: 0,
    subscriberCount: 0,
    attachCount: 0,
    pendingPromptCount: 0,
    pendingPermissionCount: 0,
    hasActivePrompt: false,
    lastEventId: 0,
    eventRingCount: 0,
    eventRingBytes: 0,
    eventRingEvictedEvents: 0,
    eventRingEvictedBytes: 0,
    availableCommandsSnapshotBytes: 0,
    ...extra,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let onOpenSession: ReturnType<typeof vi.fn>;
let onCurrentSessionRemoved: ReturnType<typeof vi.fn>;
let openSpy: ReturnType<typeof vi.fn>;
let anchorClick: ReturnType<typeof vi.fn>;
const originalOpen = window.open;
const originalAnchorClick = HTMLAnchorElement.prototype.click;

beforeEach(() => {
  window.localStorage.clear();
  connectionState = {
    sessionId: 's-run',
    capabilities: {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
    },
    workspaceCwd: '/w',
  };
  workspaceCapabilities = undefined;
  generatedUiOwner = undefined;
  sessionsState = { sessions: [], loading: false };
  statusState = { report: { full: { sessions: [] } } };
  otherWorkspaceSessions = {};
  standalonePages = [];
  standaloneListPage.mockReset();
  standaloneListPage.mockImplementation(
    async () => standalonePages.shift() ?? { sessions: [] },
  );
  scopedSessionsOptions = {};
  workspaceLiveStateOptions = { enabled: false };
  statusReportOptions = {};
  sessionCatalogController.refreshWorkspace.mockReset();
  sessionCatalogController.renamed.mockReset();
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
      refreshSessionPr: vi.fn(async (_sessionId: string, prNumber: number) => ({
        number: prNumber,
        url: `https://github.com/o/r/pull/${prNumber}`,
        state: 'open' as const,
      })),
      workspaceGitHubPullRequests: vi.fn(async () => ({
        v: 1,
        workspaceCwd: cwd,
        available: true,
        pullRequests: [],
      })),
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
  };
  sessionsReload.mockClear();
  statusReload.mockClear();
  statusAutoLoadFetch.mockClear();
  statusAutoLoadArmed = false;
  onOpenSession = vi.fn();
  onCurrentSessionRemoved = vi.fn(async () => {});
  openSpy = vi.fn().mockReturnValue({ focus: vi.fn() });
  window.open = openSpy as unknown as typeof window.open;
  anchorClick = vi.fn();
  HTMLAnchorElement.prototype.click = anchorClick;
  URL.createObjectURL = vi.fn(() => 'blob:test');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  window.open = originalOpen;
  HTMLAnchorElement.prototype.click = originalAnchorClick;
});

function render(
  props: {
    onOpenSplit?: (ids: string[]) => void;
    onCurrentSessionRemoved?: (session: {
      sessionId: string;
      workspaceCwd: string;
    }) => Promise<boolean | void> | boolean | void;
    manageLiveState?: boolean;
    workspaceCwd?: string;
    onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
    hostLiveStateWorkspaceCwds?: readonly string[];
    availability?: DaemonAvailability;
  } = {},
): void {
  const { availability, ...panelProps } = props;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <DaemonAvailabilityContext.Provider value={availability}>
        <I18nProvider language="en">
          <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
            <SessionOverviewPanel
              onOpenSession={onOpenSession}
              {...panelProps}
            />
          </McpAppGeneratedUiOwnerContext.Provider>
        </I18nProvider>
      </DaemonAvailabilityContext.Provider>,
    ),
  );
}

function rerender(
  props: {
    pollingPaused?: boolean;
    onOpenSplit?: (ids: string[]) => void;
    onCurrentSessionRemoved?: (session: {
      sessionId: string;
      workspaceCwd: string;
    }) => Promise<boolean | void> | boolean | void;
    manageLiveState?: boolean;
    workspaceCwd?: string;
    onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
    hostLiveStateWorkspaceCwds?: readonly string[];
    availability?: DaemonAvailability;
  } = {},
): void {
  const { availability, ...panelProps } = props;
  act(() =>
    root!.render(
      <DaemonAvailabilityContext.Provider value={availability}>
        <I18nProvider language="en">
          <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
            <SessionOverviewPanel
              onOpenSession={onOpenSession}
              {...panelProps}
            />
          </McpAppGeneratedUiOwnerContext.Provider>
        </I18nProvider>
      </DaemonAvailabilityContext.Provider>,
    ),
  );
}

// Flush the other-workspace hook's async fan-out (Promise.allSettled + the
// effect's `.then` setState). Three ticks so the state update lands in `act`.
async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function rows(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('tbody tr'));
}
function rowTitles(): string[] {
  return rows().map((tr) => {
    const title = tr.querySelector('[data-web-shell-session-title]');
    return title?.textContent?.trim() ?? '';
  });
}
function selectAllCheckbox(): HTMLElement {
  return container!.querySelector(
    'thead [data-slot="checkbox"]',
  ) as HTMLElement;
}
function rowCheckbox(row: HTMLElement): HTMLElement {
  return row.querySelector('td [data-slot="checkbox"]') as HTMLElement;
}
function rowActionButton(row: HTMLElement, label: string): HTMLButtonElement {
  return row.querySelector(
    `button[aria-label="${label}"]`,
  ) as HTMLButtonElement;
}
function titleTrigger(row: HTMLElement): HTMLElement {
  return row.querySelector('[data-web-shell-session-title]') as HTMLElement;
}
function footerButton(label: string): HTMLButtonElement | null {
  const footer = container!.querySelector('[data-web-shell-session-footer]');
  return (
    Array.from(footer?.querySelectorAll('button') ?? []).find((button) =>
      button.textContent?.includes(label),
    ) ??
    Array.from(container!.querySelectorAll('button')).find((button) =>
      button.textContent?.includes(label),
    ) ??
    null
  );
}

// Radix popovers/dropdowns/selects open on pointerdown and Tabs activate on
// mousedown; the native click alone is not enough in jsdom (mirrors the
// sidebar's test helper, extended with the mousedown radix needs).
function click(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function statusFilterButton(label: string): HTMLButtonElement {
  return Array.from(
    container!.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Filter by session status"] button',
    ),
  ).find((button) => button.textContent?.startsWith(label))!;
}

function deletionOwner(
  captureSessionDeletion: McpAppGeneratedUiOwner['captureSessionDeletion'],
): McpAppGeneratedUiOwner {
  return {
    scopeId: 'overview-owner',
    workspaceCwd: '/w',
    subscribeInvalidation: () => () => {},
    invalidate: vi.fn(),
    captureSessionDeletion,
  };
}

describe('deriveSessionCards', () => {
  it('ranks needs-approval above user-input above running above idle, then by recency', () => {
    const sessions = [
      session('s-idle', { displayName: 'idle' }),
      session('s-run', { displayName: 'run', hasActivePrompt: true }),
      session('s-q', { displayName: 'q', isWaitingForUserQuestion: true }),
      session('s-appr', { displayName: 'appr', isWaitingForPermission: true }),
    ];
    const cards = deriveSessionCards(sessions, 's-run');
    expect(cards.map((c) => c.sessionId)).toEqual([
      's-appr',
      's-q',
      's-run',
      's-idle',
    ]);
    expect(cards.map((c) => c.status)).toEqual([
      'needsApproval',
      'askUserQuestion',
      'running',
      'idle',
    ]);
  });

  it('ranks newer sessions first when status is equal', () => {
    const cards = deriveSessionCards([
      session('older', { updatedAt: '2026-01-01T00:00:00.000Z' }),
      session('newer', { updatedAt: '2026-01-02T00:00:00.000Z' }),
    ]);
    expect(cards.map((card) => card.sessionId)).toEqual(['newer', 'older']);
  });

  it('needs-approval wins even when the prompt is also active (blocked turn)', () => {
    const cards = deriveSessionCards(
      [session('s', { hasActivePrompt: true, isWaitingForPermission: true })],
      undefined,
    );
    expect(cards[0].status).toBe('needsApproval');
  });

  it('user-input wins over a running turn when both flags are set', () => {
    const cards = deriveSessionCards(
      [session('s', { hasActivePrompt: true, isWaitingForUserQuestion: true })],
      undefined,
    );
    expect(cards[0].status).toBe('askUserQuestion');
  });

  it('treats sessions without live flags as idle', () => {
    const cards = deriveSessionCards([session('cold')], undefined);
    expect(cards[0].status).toBe('idle');
  });

  it('labels with displayName, falling back to a short id, and flags current', () => {
    const cards = deriveSessionCards(
      [
        session('abcdef1234567890', {}),
        session('named', { displayName: '  Named  ' }),
      ],
      'named',
    );
    const byId = new Map(cards.map((c) => [c.sessionId, c]));
    expect(byId.get('abcdef1234567890')!.label).toBe('abcdef12');
    expect(byId.get('named')!.label).toBe('Named');
    expect(byId.get('named')!.isCurrent).toBe(true);
    expect(byId.get('abcdef1234567890')!.isCurrent).toBe(false);
  });

  it('uses workspace and id together to identify the current session', () => {
    const cards = deriveSessionCards(
      [
        session('same', { workspaceCwd: '/w' }),
        session('same', { workspaceCwd: '/other' }),
      ],
      'same',
      [],
      '/other',
    );
    expect(cards.find((card) => card.workspaceCwd === '/w')?.isCurrent).toBe(
      false,
    );
    expect(
      cards.find((card) => card.workspaceCwd === '/other')?.isCurrent,
    ).toBe(true);
  });

  it('matches a standalone current session by context kind, not cwd', () => {
    const cards = deriveSessionCards(
      [
        {
          ...session('st1', { workspaceCwd: '/conversations' }),
          sourceType: 'standalone',
        },
        session('st1', { workspaceCwd: '/w' }),
      ],
      'st1',
      [],
      '/w',
      'standalone',
    );
    expect(
      cards.find((card) => card.workspaceCwd === '/conversations')?.isCurrent,
    ).toBe(true);
    expect(cards.find((card) => card.workspaceCwd === '/w')?.isCurrent).toBe(
      false,
    );
  });

  it('uses status-report approval details as a compatibility fallback', () => {
    const cards = deriveSessionCards([session('s')], undefined, [
      statusSession('s', {
        pendingPermissionCount: 1,
      }),
    ]);
    expect(cards[0].status).toBe('needsApproval');
  });

  it('uses status-report running details as a compatibility fallback', () => {
    const cards = deriveSessionCards([session('s')], undefined, [
      statusSession('s', { hasActivePrompt: true }),
    ]);
    expect(cards[0].status).toBe('running');
  });

  it('does not merge status from another workspace with the same session id', () => {
    const cards = deriveSessionCards(
      [session('s', { workspaceCwd: '/a' })],
      undefined,
      [
        statusSession('s', {
          workspaceCwd: '/b',
          pendingPermissionCount: 1,
        }),
      ],
    );
    expect(cards[0].status).toBe('idle');
  });

  it('passes bound PRs through to the card', () => {
    const prs = [
      { number: 9500, url: 'https://github.com/o/r/pull/9500' },
      { number: 9517, url: 'https://github.com/o/r/pull/9517' },
    ];
    const cards = deriveSessionCards([session('s', { prs })], undefined);
    expect(cards[0].prs).toEqual(prs);
    const bare = deriveSessionCards([session('bare')], undefined);
    expect(bare[0].prs).toBeUndefined();
  });
});

describe('SessionOverviewPanel', () => {
  it('disables single and batch cleanup of idle Qwen Live tasks', () => {
    sessionsState.sessions = [
      session('live', {
        displayName: 'Live task',
        sourceType: 'qwen-live',
        clientCount: 1,
        hasActivePrompt: false,
      }),
    ];
    render();
    expect(rowTitles()).toEqual(['Live task']);
    for (const action of ['Archive', 'Delete']) {
      expect(rowActionButton(rows()[0]!, action).disabled).toBe(true);
    }
    act(() => click(selectAllCheckbox()));
    expect(footerButton('Archive')!.disabled).toBe(true);
    expect(footerButton('Delete')!.disabled).toBe(true);
    expect(workspaceClient.deleteSessionsData).not.toHaveBeenCalled();
    expect(workspaceClient.archiveSessionsData).not.toHaveBeenCalled();
  });

  it('disables cleanup for a session whose only activity is background work', () => {
    // The card grades this session idle, so the grade alone would offer both
    // destructive actions while the sidebar refuses them.
    sessionsState.sessions = [
      session('background-only', {
        displayName: 'Background task',
        clientCount: 1,
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      }),
    ];
    render();
    expect(rowTitles()).toEqual(['Background task']);
    for (const action of ['Archive', 'Delete']) {
      expect(rowActionButton(rows()[0]!, action).disabled).toBe(true);
    }
    act(() => click(selectAllCheckbox()));
    expect(footerButton('Archive')!.disabled).toBe(true);
    expect(footerButton('Delete')!.disabled).toBe(true);
    expect(workspaceClient.archiveSessionsData).not.toHaveBeenCalled();
    expect(workspaceClient.deleteSessionsData).not.toHaveBeenCalled();
  });

  it.each(['FEATURE/TOPIC', '1234', '#1234', 'SESSION-SEARCH'])(
    'searches branch, PR and ID metadata: %s',
    (query) => {
      sessionsState.sessions = [
        session('session-search', {
          displayName: 'Match',
          branch: { name: 'feature/topic', baseBranch: 'main' },
          prs: [{ number: 1234, url: 'https://github.com/o/r/pull/1234' }],
        }),
        session('other', { displayName: 'Other' }),
      ];
      render();
      act(() => setInputValue(container!.querySelector('input')!, query));
      expect(rowTitles()).toEqual(['Match']);
    },
  );

  it('groups approval and question sessions as needing attention and drops stale selections', () => {
    sessionsState.sessions = [
      session('approval', {
        displayName: 'Approval',
        isWaitingForPermission: true,
      }),
      session('question', {
        displayName: 'Question',
        isWaitingForUserQuestion: true,
      }),
      session('running', { displayName: 'Run', hasActivePrompt: true }),
      session('idle', { displayName: 'Idle' }),
    ];
    render();
    act(() => click(statusFilterButton('Needs attention')));
    expect(rowTitles()).toEqual(['Approval', 'Question']);
    expect(
      statusFilterButton('Needs attention').getAttribute('aria-pressed'),
    ).toBe('true');
    act(() => click(rowCheckbox(rows()[0]!)));
    sessionsState.sessions = sessionsState.sessions.map((s) =>
      s.sessionId === 'approval'
        ? { ...s, isWaitingForPermission: false, hasActivePrompt: true }
        : s,
    );
    rerender();
    expect(rowTitles()).toEqual(['Question']);
    expect(footerButton('Open in new tab')).toBeNull();
    expect(statusFilterButton('Running').textContent).toContain('2');
  });

  it('resets page and selection on status changes and combines them with search', () => {
    window.localStorage.setItem(
      'qwen-web-shell-session-overview-page-size',
      '10',
    );
    sessionsState.sessions = [
      ...Array.from({ length: 12 }, (_, i) =>
        session(`run-${i}`, { displayName: `Run ${i}`, hasActivePrompt: true }),
      ),
      session('idle', { displayName: 'Idle match' }),
    ];
    render();
    act(() => click(footerButton('Next')!));
    act(() => click(rowCheckbox(rows()[0]!)));
    act(() => click(statusFilterButton('Idle')));
    expect(rowTitles()).toEqual(['Idle match']);
    expect(container!.textContent).toContain('Page 1 of 1');
    expect(footerButton('Open in new tab')).toBeNull();
    act(() => setInputValue(container!.querySelector('input')!, 'Run'));
    expect(container!.textContent).toContain('No matching sessions');
    act(() => click(statusFilterButton('Running')));
    expect(rowTitles()).toHaveLength(10);
    expect(statusFilterButton('Idle').textContent).toContain('0');
  });

  it('distinguishes a status filter with no matches from first use', () => {
    sessionsState.sessions = [];
    render();
    act(() => click(statusFilterButton('Needs attention')));
    const empty = container!.querySelector('[data-slot="data-table-empty"]');
    expect(empty?.textContent).toBe('No matching sessions');
  });

  it('renders an empty state when there are no sessions', () => {
    render();
    const empty = container!.querySelector('[data-slot="data-table-empty"]');
    expect(empty?.closest('tbody')).not.toBeNull();
    expect(empty?.textContent).toContain('Send a message to start a session');
    act(() => setInputValue(container!.querySelector('input')!, 'zzz'));
    expect(empty?.textContent).toBe('No matching sessions');
    expect(footerButton('Refresh')).not.toBeNull();
  });

  it('waits for sessions before showing guidance', () => {
    sessionsState.loading = true;
    render();
    const empty = container!.querySelector('[data-slot="data-table-empty"]');
    expect(empty?.textContent).toBe('Loading sessions…');
  });

  it('keeps manual refresh available when the initial load fails', async () => {
    sessionsState.error = new Error('offline');
    render();
    expect(
      container!.querySelector('[data-slot="data-table-empty"]')?.textContent,
    ).toBe('Failed to load sessions: offline');
    act(() => click(footerButton('Refresh')!));
    await flushAsync();
    expect(sessionsReload).toHaveBeenCalledOnce();
  });

  it('renders rows ranked with needs-approval first', () => {
    sessionsState.sessions = [
      session('s-idle', { displayName: 'Bravo' }),
      session('s-run', { displayName: 'Alpha', hasActivePrompt: true }),
      session('s-appr', { displayName: 'Charlie' }),
    ];
    statusState.report = {
      full: {
        sessions: [statusSession('s-appr', { pendingPermissionCount: 1 })],
      },
    };
    render();
    expect(rowTitles()).toEqual(['Charlie', 'Alpha', 'Bravo']);
  });

  it('distinguishes actionable states and only spins for running turns', () => {
    sessionsState.sessions = [
      session('s-run', { displayName: 'Run', hasActivePrompt: true }),
      session('s-appr', {
        displayName: 'Approval',
        isWaitingForPermission: true,
        hasActivePrompt: true,
      }),
      session('s-q', {
        displayName: 'Question',
        isWaitingForUserQuestion: true,
        hasActivePrompt: true,
      }),
      session('s-idle', { displayName: 'Still' }),
    ];
    render();
    const states = rows().map((row) =>
      row.querySelector('[data-web-shell-session-status]'),
    );
    expect(states.map((state) => state?.textContent)).toEqual([
      'Needs approval',
      'User input needed',
      'Running',
      'Idle',
    ]);
    expect(
      states.map(
        (state) => !!state?.querySelector('[data-web-shell-session-loading]'),
      ),
    ).toEqual([false, false, true, false]);
    expect(
      states[0]?.querySelector('svg.lucide-shield-question-mark'),
    ).not.toBeNull();
    expect(
      states[1]?.querySelector('svg.lucide-circle-question-mark'),
    ).not.toBeNull();
    expect(states[3]?.querySelector('svg.lucide-circle')).not.toBeNull();
    // The attention cue and the status column pick their icon twice; pin
    // them to the same glyph so the mappings cannot drift apart.
    for (const index of [0, 1]) {
      const cueIcon = rows()[index]!.querySelector(
        '[data-web-shell-session-status-cue] svg',
      );
      expect(cueIcon?.outerHTML).toBe(
        states[index]?.querySelector('svg')?.outerHTML,
      );
    }
    const runningCue = rows()[2]!.querySelector(
      '[data-web-shell-session-status-cue="running"] [data-running-ring]',
    );
    const statusSpinner = states[2]?.querySelector(
      '[data-web-shell-session-loading] [data-running-ring]',
    );
    expect(runningCue).toBeTruthy();
    expect(runningCue?.outerHTML).toBe(statusSpinner?.outerHTML);
    // An idle row renders no attention cue at all.
    expect(
      rows()[3]!.querySelector('[data-web-shell-session-status-cue]'),
    ).toBeNull();
  });

  it('counts background work as running even without an active prompt', () => {
    sessionsState.sessions = [
      session('s-bg', {
        displayName: 'Background',
        hasActivePrompt: false,
        activeWorkState: 'active',
      }),
      session('s-idle', { displayName: 'Plain idle' }),
    ];
    render();
    const state = rows()[0]!.querySelector('[data-web-shell-session-status]');
    expect(state?.textContent).toBe('Running');
    expect(
      state?.querySelector('[data-web-shell-session-loading]'),
    ).not.toBeNull();
    expect(statusFilterButton('Running').textContent).toContain('1');
    expect(statusFilterButton('Idle').textContent).toContain('1');
    // A session with live background work is not safe to archive or delete.
    expect(rowActionButton(rows()[0]!, 'Archive').disabled).toBe(true);
    expect(rowActionButton(rows()[0]!, 'Delete').disabled).toBe(true);
  });

  it('opens the owning session on row click and selects only with the checkbox', () => {
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    render();
    act(() => click(rows()[0]!.querySelectorAll('td')[2] as HTMLElement));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's-run',
      '/w',
      undefined,
    );
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
      'unchecked',
    );
    onOpenSession.mockClear();
    act(() => click(rowCheckbox(rows()[0]!)));
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe('checked');
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('keeps text selection in the overview without navigating', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    const cell = rows()[0]!.querySelectorAll('td')[2]!;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(cell);
    selection.addRange(range);
    try {
      act(() => click(cell));
      expect(onOpenSession).not.toHaveBeenCalled();
      const title = titleTrigger(rows()[0]!);
      act(() =>
        title.dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 1 }),
        ),
      );
      expect(onOpenSession).not.toHaveBeenCalled();
      act(() => title.click());
      expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
        's1',
        '/w',
        undefined,
      );
      onOpenSession.mockClear();
    } finally {
      selection.removeAllRanges();
    }
    act(() => click(cell));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's1',
      '/w',
      undefined,
    );
  });

  it('keeps an inline rename draft when clicking a plain row cell', () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector<HTMLInputElement>(
      'input[aria-label="Rename: One"]',
    )!;
    act(() => setInputValue(input, 'Renamed'));
    // The editor keeps native mousedown so the caret can be placed.
    const editorMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() => input.dispatchEvent(editorMouseDown));
    expect(editorMouseDown.defaultPrevented).toBe(false);
    // In-row controls get a prevented mousedown instead: no blur-cancel may
    // remount the pressed node before mouseup, so their click still lands.
    const actionMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() =>
      rowActionButton(rows()[0]!, 'Rename').dispatchEvent(actionMouseDown),
    );
    expect(actionMouseDown.defaultPrevented).toBe(true);
    expect(input.value).toBe('Renamed');
    const cell = rows()[0]!.querySelectorAll('td')[2]!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      cell.dispatchEvent(mouseDown);
      if (!mouseDown.defaultPrevented) input.blur();
    });
    expect(mouseDown.defaultPrevented).toBe(true);
    act(() => click(cell));
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('Renamed');
    expect(document.activeElement).toBe(input);
  });

  it('keeps an inline rename draft when clicking the details button', () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector<HTMLInputElement>(
      'input[aria-label="Rename: One"]',
    )!;
    act(() => setInputValue(input, 'Renamed'));
    const details = rowActionButton(rows()[0]!, 'Details for One');
    expect(details.disabled).toBe(true);
    // Native activation: a click on the disabled button fires nothing, so
    // the popover cannot steal focus and blur-cancel the draft.
    act(() => details.click());
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('Renamed');
    expect(document.activeElement).toBe(input);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([4, 11])(
    'keeps the sort header focused after rename and a catalog update with %i sessions',
    async (count) => {
      connectionState.sessionId = 's0';
      window.localStorage.setItem(
        'qwen-web-shell-session-overview-page-size',
        '10',
      );
      sessionsState.sessions = Array.from({ length: count }, (_, index) =>
        session(`s${index}`, {
          displayName: `Session ${index}`,
          updatedAt: new Date(Date.UTC(2026, 8, 20 - index)).toISOString(),
        }),
      );
      render();
      act(() => click(rowActionButton(rows()[0]!, 'Rename')));
      const input = container!.querySelector<HTMLInputElement>(
        'input[aria-label="Rename: Session 0"]',
      )!;
      act(() => setInputValue(input, 'Unsaved name'));
      const sortButton = () =>
        container!.querySelector<HTMLButtonElement>(
          'thead th:nth-child(4) button',
        )!;
      act(() => click(sortButton()));
      await flushAsync();
      expect(
        container!.querySelector('input[aria-label="Rename: Session 0"]'),
      ).toBeNull();
      expect(
        container!
          .querySelector('thead th:nth-child(4)')
          ?.getAttribute('aria-sort'),
      ).toBe('ascending');
      expect(document.activeElement).toBe(sortButton());
      expect(rowTitles().includes('Session 0')).toBe(count === 4);
      expect(workspaceActions.renameSession).not.toHaveBeenCalled();

      sessionsState.sessions = [
        ...sessionsState.sessions,
        session('new-session', { displayName: 'New session' }),
      ];
      rerender();
      expect(rowTitles()).toContain('New session');
      expect(document.activeElement).toBe(sortButton());
    },
  );

  it.each([false, true])(
    'keeps only one details popover when hovering after click (same row: %s)',
    async (sameRow) => {
      sessionsState.sessions = [
        session('a', { displayName: 'Alpha' }),
        session('b', { displayName: 'Bravo' }),
      ];
      vi.useFakeTimers();
      try {
        render();
        await act(async () =>
          click(rowActionButton(rows()[0]!, 'Details for Alpha')),
        );
        const target = titleTrigger(rows()[sameRow ? 0 : 1]!);
        await act(async () => {
          target.dispatchEvent(new Event('pointerover', { bubbles: true }));
          vi.advanceTimersByTime(300);
        });
        await act(async () => vi.advanceTimersByTime(0));
        const dialogs = document.querySelectorAll('[role="dialog"]');
        expect(dialogs).toHaveLength(1);
        expect(dialogs[0]?.getAttribute('aria-label')).toBe(
          sameRow ? 'Alpha' : 'Bravo',
        );
        expect(dialogs[0]?.getAttribute('data-state')).toBe('open');
        expect(document.activeElement).toBe(target);
        await act(async () => {
          target.dispatchEvent(new Event('pointerout', { bubbles: true }));
          vi.advanceTimersByTime(100);
        });
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
        expect(document.activeElement).toBe(target);
        expect(onOpenSession).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['Escape', 'blur'])(
    'does not reopen hover details after cancelling rename with %s',
    async (dismissal) => {
      connectionState.sessionId = 'a';
      sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
      vi.useFakeTimers();
      try {
        render();
        const title = titleTrigger(rows()[0]!);
        await act(async () => {
          title.dispatchEvent(new Event('pointerover', { bubbles: true }));
          vi.advanceTimersByTime(300);
        });
        expect(document.querySelector('[role="dialog"]')).not.toBeNull();
        await act(async () => {
          title.dispatchEvent(new Event('pointerout', { bubbles: true }));
          vi.advanceTimersByTime(50);
          click(rowActionButton(rows()[0]!, 'Rename'));
        });
        const input = container!.querySelector<HTMLInputElement>(
          'input[aria-label="Rename: Alpha"]',
        )!;
        expect(input).not.toBeNull();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        await act(async () => {
          if (dismissal === 'blur') input.blur();
          else
            input.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Escape',
                bubbles: true,
              }),
            );
        });
        await act(async () => vi.advanceTimersByTime(300));
        expect(
          container!.querySelector('input[aria-label="Rename: Alpha"]'),
        ).toBeNull();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['details', 'rename'])(
    'preserves %s when a catalog shrink clamps its still-visible row to the last page',
    async (mode) => {
      connectionState.sessionId = 's12';
      window.localStorage.setItem(
        'qwen-web-shell-session-overview-page-size',
        '10',
      );
      sessionsState.sessions = Array.from({ length: 15 }, (_, i) =>
        session(`s${i}`, { displayName: `Session ${i}` }),
      );
      render();
      act(() => click(footerButton('Next')!));
      const row = rows().find(
        (entry) => titleTrigger(entry).textContent === 'Session 12',
      )!;
      await act(async () =>
        click(
          rowActionButton(
            row,
            mode === 'details' ? 'Details for Session 12' : 'Rename',
          ),
        ),
      );
      if (mode === 'rename')
        act(() =>
          setInputValue(
            container!.querySelector<HTMLInputElement>(
              'input[aria-label="Rename: Session 12"]',
            )!,
            'Preserved draft',
          ),
        );
      sessionsState.sessions = sessionsState.sessions.slice(5);
      rerender();
      await flushAsync();
      expect(container!.textContent).toContain('Page 1 of 1');
      if (mode === 'details') {
        expect(rowTitles()).toContain('Session 12');
        expect(
          document.querySelector('[role="dialog"]')?.getAttribute('aria-label'),
        ).toBe('Session 12');
      } else {
        expect(
          container!.querySelector<HTMLInputElement>(
            'input[aria-label="Rename: Session 12"]',
          )?.value,
        ).toBe('Preserved draft');
      }
    },
  );

  it.each(['filter', 'page'])(
    'cancels an invisible rename after a live update changes its %s',
    async (mode) => {
      connectionState.sessionId = 'target';
      window.localStorage.setItem(
        'qwen-web-shell-session-overview-page-size',
        '10',
      );
      const target = session('target', {
        displayName: 'Target',
        isWaitingForPermission: true,
      });
      sessionsState.sessions = [
        session('question', {
          displayName: 'Question',
          isWaitingForUserQuestion: true,
        }),
        ...Array.from({ length: 9 }, (_, i) => session(`idle-${i}`)),
        target,
      ];
      render();
      if (mode === 'filter')
        act(() => click(statusFilterButton('Needs attention')));
      const row = rows().find(
        (entry) => titleTrigger(entry).textContent === 'Target',
      )!;
      act(() => click(rowActionButton(row, 'Rename')));
      act(() =>
        setInputValue(
          container!.querySelector<HTMLInputElement>(
            'input[aria-label="Rename: Target"]',
          )!,
          'Hidden draft',
        ),
      );
      sessionsState.sessions = sessionsState.sessions.map((entry) =>
        entry.sessionId === 'target'
          ? { ...entry, isWaitingForPermission: false }
          : entry,
      );
      rerender();
      await flushAsync();
      expect(
        container!.querySelector('input[aria-label="Rename: Target"]'),
      ).toBeNull();
      const cell = rows()[0]!.querySelectorAll('td')[2]!;
      const mouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      act(() => cell.dispatchEvent(mouseDown));
      expect(mouseDown.defaultPrevented).toBe(false);
      act(() => click(cell));
      expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
        'question',
        '/w',
        undefined,
      );
      sessionsState.sessions = sessionsState.sessions.map((entry) =>
        entry.sessionId === 'target' ? target : entry,
      );
      rerender();
      await flushAsync();
      expect(rowTitles()).toContain('Target');
      expect(
        container!.querySelector('input[aria-label="Rename: Target"]'),
      ).toBeNull();
      expect(workspaceActions.renameSession).not.toHaveBeenCalled();
    },
  );

  it.each(['filter', 'page'])(
    'closes details when live state removes its anchor through a %s',
    async (mode) => {
      window.localStorage.setItem(
        'qwen-web-shell-session-overview-page-size',
        '10',
      );
      const target = session('target', {
        displayName: 'Target',
        isWaitingForPermission: true,
      });
      sessionsState.sessions = [
        ...Array.from({ length: 10 }, (_, i) =>
          session(`idle-${i}`, { displayName: `Idle ${i}` }),
        ),
        target,
      ];
      render();
      if (mode === 'filter')
        act(() => click(statusFilterButton('Needs attention')));
      const row = rows().find((candidate) =>
        candidate.textContent?.includes('Target'),
      )!;
      await act(async () => click(rowActionButton(row, 'Details for Target')));
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog!.contains(document.activeElement)).toBe(true);
      sessionsState.sessions = sessionsState.sessions.map((entry) =>
        entry.sessionId === 'target'
          ? { ...entry, isWaitingForPermission: false }
          : entry,
      );
      rerender();
      await flushAsync();
      expect(rowTitles()).not.toContain('Target');
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      // The pinned popover held focus when its row left; the handoff must
      // land on the panel, not <body> or a detached node.
      expect(document.activeElement).toBe(
        container!.querySelector('[data-web-shell-session-panel]'),
      );
      sessionsState.sessions = sessionsState.sessions.map((entry) =>
        entry.sessionId === 'target' ? target : entry,
      );
      rerender();
      await flushAsync();
      expect(rowTitles()).toContain('Target');
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    },
  );

  it('keeps the title keyboard-focusable for opening a session', () => {
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    render();
    const title = titleTrigger(rows()[0]!);
    expect(title.tagName).toBe('BUTTON');
    act(() => click(title));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's-run',
      '/w',
      undefined,
    );
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  it('shows full session details on title hover including compatibility approval state', async () => {
    sessionsState.sessions = [
      session('session-details', {
        displayName: 'A long session title',
        workspaceCwd: '/workspace/long/path',
        branch: { name: 'feature/details', baseBranch: 'main' },
        prs: [
          {
            number: 123,
            url: 'https://github.com/o/r/pull/123',
            issues: [
              {
                number: 45,
                url: 'https://github.com/o/r/issues/45',
                state: 'open',
              },
            ],
          },
        ],
      }),
    ];
    statusState.report = {
      full: {
        sessions: [
          statusSession('session-details', {
            workspaceCwd: '/workspace/long/path',
            pendingPermissionCount: 1,
          }),
        ],
      },
    };
    vi.useFakeTimers();
    try {
      render();
      await act(async () => {
        titleTrigger(rows()[0]!).dispatchEvent(
          new Event('pointerover', { bubbles: true }),
        );
        vi.advanceTimersByTime(299);
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(1);
        await Promise.resolve();
      });
      const details = document.querySelector('[role="dialog"]');
      for (const text of [
        'A long session title',
        '/workspace/long/path',
        'feature/details',
        'session-details',
        'Pull Request #123',
        'Issue #45',
        'Needs approval',
      ]) {
        expect(details?.textContent).toContain(text);
      }
      expect(onOpenSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses compatibility status reports for running details', async () => {
    sessionsState.sessions = [
      session('report-run', { displayName: 'Report run' }),
    ];
    statusState.report = {
      full: {
        sessions: [statusSession('report-run', { hasActivePrompt: true })],
      },
    };
    render();
    await act(async () =>
      click(rowActionButton(rows()[0]!, 'Details for Report run')),
    );
    expect(
      rows()[0]!.querySelector('[data-web-shell-session-status]')?.textContent,
    ).toBe('Running');
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Running');
    expect(dialog?.textContent).not.toContain('Idle');
  });

  it('keeps the session ID out of the table and offers a details button', async () => {
    sessionsState.sessions = [
      session('session-id-for-details', { displayName: 'Details' }),
    ];
    render();
    expect(container!.querySelector('[data-web-shell-session-id]')).toBeNull();
    expect(
      Array.from(container!.querySelectorAll('thead th')).map(
        (header) => header.textContent,
      ),
    ).not.toContain('Session ID');
    await act(async () =>
      click(rowActionButton(rows()[0]!, 'Details for Details')),
    );
    expect(
      document.querySelector('[role="dialog"] [data-web-shell-session-id]')
        ?.textContent,
    ).toBe('session-id-for-details');
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  it('shows the full workspace path through the explicit details entry', async () => {
    sessionsState.sessions = [
      session('s1', {
        displayName: 'One',
        workspaceCwd: '/workspace/with/a/long/path',
      }),
    ];
    render();
    await act(async () =>
      click(rowActionButton(rows()[0]!, 'Details for One')),
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      '/workspace/with/a/long/path',
    );
  });

  it('keeps workspace, branch and PR together below the session title', () => {
    sessionsState.sessions = [
      session('s1', {
        displayName: 'One',
        worktree: {
          slug: 'one',
          path: '/wt/one',
          branch: 'feature/a-very-long-branch-name',
        },
        prs: [
          { number: 121, url: 'https://github.com/o/r/pull/121' },
          { number: 122, url: 'https://github.com/o/r/pull/122' },
          { number: 123, url: 'https://github.com/o/r/pull/123' },
        ],
      }),
      session('s2', { displayName: 'Two' }),
    ];
    render();
    const headers = Array.from(container!.querySelectorAll('thead th'));
    expect(headers.map((header) => header.textContent)).toEqual([
      '',
      'Title',
      'Status',
      'Time',
      'Actions',
    ]);
    const titleCell = titleTrigger(rows()[0]!).closest('td');
    expect(
      titleCell?.querySelector('[data-web-shell-session-git]')?.textContent,
    ).toBe('feature/a-very-long-branch-name');
    expect(
      titleCell?.querySelector('[data-web-shell-session-workspace]')
        ?.textContent,
    ).toBe('w');
    expect(
      titleCell
        ?.querySelector('[data-web-shell-session-workspace]')
        ?.getAttribute('title'),
    ).toBe('/w');
    expect(
      titleCell
        ?.querySelector('[data-web-shell-session-git]')
        ?.getAttribute('title'),
    ).toBe('feature/a-very-long-branch-name');
    expect(titleCell?.querySelector('a')?.textContent).toBe('#123 +2');
    for (const selector of [
      '[data-web-shell-session-git]',
      '[data-web-shell-session-workspace]',
    ]) {
      expect(titleCell?.querySelector(selector)?.className).toContain(
        'truncate',
      );
    }
    expect(rows()[1]?.querySelector('[data-web-shell-session-git]')).toBeNull();
  });

  it('falls back to the worktree slug when the branch is empty', () => {
    // A detached managed worktree reports branch:''; the slug must display
    // explicitly (an absent branch would not distinguish || from ??).
    sessionsState.sessions = [
      session('s1', {
        displayName: 'One',
        worktree: { slug: 'detached-slug', path: '/wt/one', branch: '' },
      }),
    ];
    render();
    const titleCell = titleTrigger(rows()[0]!).closest('td');
    expect(
      titleCell?.querySelector('[data-web-shell-session-git]')?.textContent,
    ).toBe('detached-slug');
  });

  it('does not open the session when a PR badge is clicked', async () => {
    sessionsState.sessions = [
      session('s1', {
        displayName: 'One',
        prs: [{ number: 123, url: 'https://github.com/o/r/pull/123' }],
      }),
    ];
    render();
    const badge = rows()[0]!.querySelector('a')!;
    await act(async () =>
      badge.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      ),
    );
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  it('provides details even when a session has no Git metadata', async () => {
    sessionsState.sessions = [
      session('no-worktree', { displayName: 'No worktree' }),
    ];
    render();
    await act(async () =>
      click(rowActionButton(rows()[0]!, 'Details for No worktree')),
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'no-worktree',
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Idle',
    );
  });

  it('copies the session ID from details without opening or selecting the row', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      sessionsState.sessions = [
        session('session-to-copy', { displayName: 'Copy' }),
      ];
      render();
      await act(async () =>
        click(rowActionButton(rows()[0]!, 'Details for Copy')),
      );
      const copy = document.querySelector(
        '[data-web-shell-session-id-copy]',
      ) as HTMLButtonElement;
      expect(copy.tabIndex).toBe(0);
      await act(async () => copy.click());
      expect(writeText).toHaveBeenCalledWith('session-to-copy');
      expect(copy.querySelector('.lucide-check')).not.toBeNull();
      expect(onOpenSession).not.toHaveBeenCalled();
      expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
        'unchecked',
      );
      act(() => vi.advanceTimersByTime(2000));
      expect(copy.querySelector('.lucide-copy')).not.toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
      vi.useRealTimers();
    }
  });

  it("passes the owning workspace cwd when clicking another workspace's session", async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const beta = rows().find((tr) => tr.textContent?.includes('Beta'))!;
    act(() => click(titleTrigger(beta)));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      'b1',
      '/wsB',
      undefined,
    );
  });

  it('keeps equal session ids in different workspaces independent', async () => {
    connectionState.sessionId = 'same';
    connectionState.workspaceCwd = '';
    connectionState.capabilities = {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('same', { workspaceCwd: '/w', displayName: 'Primary' }),
    ];
    otherWorkspaceSessions['/wsB'] = [
      session('same', { workspaceCwd: '/wsB', displayName: 'Secondary' }),
    ];
    render({ onOpenSplit: vi.fn(), onCurrentSessionRemoved });
    await flushAsync();

    expect(rowTitles()).toEqual(['Primary', 'Secondary']);
    const primary = rows().find((row) => row.textContent?.includes('Primary'))!;
    const secondary = rows().find((row) =>
      row.textContent?.includes('Secondary'),
    )!;
    expect(primary.textContent).toContain('Current');
    expect(secondary.textContent).not.toContain('Current');

    act(() => click(rowCheckbox(secondary)));
    expect(rowCheckbox(primary).getAttribute('data-state')).toBe('unchecked');
    expect(rowCheckbox(secondary).getAttribute('data-state')).toBe('checked');
    expect(footerButton('Open in new tab')?.disabled).toBe(true);
    expect(footerButton('Open in split')?.disabled).toBe(true);

    act(() => click(rowActionButton(secondary, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/wsB');
    const qualified = workspaceClient.workspaceByCwd.mock.results.find(
      (result) => result.value.archiveSessionsData.mock.calls.length > 0,
    )!.value;
    expect(qualified.archiveSessionsData).toHaveBeenCalledWith(['same']);
    expect(workspaceActions.archiveSession).not.toHaveBeenCalled();
    expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
  });

  it('shows batch actions only while selected and keeps pagination available', () => {
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    render({ onOpenSplit: vi.fn() });
    const labels = ['Archive', 'Delete', 'Open in new tab', 'Open in split'];
    expect(labels.map(footerButton)).toEqual([null, null, null, null]);
    expect(container!.textContent).toContain('1 session(s)');
    expect(footerButton('Next')).not.toBeNull();
    act(() => click(rowCheckbox(rows()[0]!)));
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('1 of 1 row(s) selected.');
    for (const label of labels) {
      const button = footerButton(label);
      expect(button).not.toBeNull();
      expect(button!.disabled).toBe(false);
    }
    act(() => click(rowCheckbox(rows()[0]!)));
    expect(labels.map(footerButton)).toEqual([null, null, null, null]);
    expect(container!.textContent).toContain('1 session(s)');
    expect(footerButton('Next')).not.toBeNull();
  });

  it('opens the selected sessions as a split in ONE new tab (?split=…)', () => {
    sessionsState.sessions = [
      session('s-idle', { displayName: 'Bravo' }),
      session('s-appr', {
        displayName: 'Charlie',
        isWaitingForPermission: true,
      }),
    ];
    render();
    act(() => click(selectAllCheckbox()));
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    act(() =>
      openInTab.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    // A single new tab whose URL carries the ranked split (needs-approval
    // first).
    expect(openSpy).toHaveBeenCalledTimes(1);
    const [url, target] = openSpy.mock.calls[0];
    expect(target).toBe('_blank');
    expect(decodeURIComponent(String(url))).toContain('split=s-appr,s-idle');
  });

  it('severs window.opener on the new split tab (token is in its URL)', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    const opened = { focus: vi.fn(), opener: {} as unknown };
    openSpy.mockReturnValue(opened);
    render();
    act(() => click(selectAllCheckbox()));
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    act(() =>
      openInTab.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    // The opener link is cut so the authenticated split tab can't script us.
    expect(opened.opener).toBeNull();
    expect(opened.focus).toHaveBeenCalledTimes(1);
  });

  it('opens the selected sessions in the visible sort order', () => {
    sessionsState.sessions = [
      session('s-idle', {
        displayName: 'Bravo',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      session('s-appr', {
        displayName: 'Charlie',
        isWaitingForPermission: true,
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];
    const onOpenSplit = vi.fn();
    render({ onOpenSplit });
    const timeHeader = Array.from(container!.querySelectorAll('th')).find(
      (header) => header.textContent?.includes('Time'),
    )!;
    act(() => click(timeHeader.querySelector('button')!));
    act(() => click(selectAllCheckbox()));
    const splitButton = footerButton('Open in split') as HTMLButtonElement;
    act(() =>
      splitButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(onOpenSplit).toHaveBeenCalledWith(['s-idle', 's-appr']);
  });

  it('surfaces the popup-blocked notice when window.open is blocked', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    openSpy.mockReturnValue(null); // browser blocked the pop-up
    render();
    act(() => click(selectAllCheckbox()));
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    act(() =>
      openInTab.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(container!.textContent).toContain('Pop-up blocked');
  });

  it('surfaces a refresh failure inline while keeping the last-good rows', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    sessionsState.error = new Error('daemon unreachable');
    render();
    // The rows stay on screen (not replaced by the empty/error-only state)…
    expect(rowTitles()).toEqual(['One']);
    // …and the failure is still visible rather than silently swallowed.
    expect(container!.textContent).toContain('daemon unreachable');
  });

  it('shows a refresh icon and spins while refreshing', async () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    let finishReload: (() => void) | undefined;
    sessionsReload.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionSummary[]>((resolve) => {
          finishReload = () => resolve(sessionsState.sessions);
        }),
    );
    render();
    const refreshButton = footerButton('Refresh') as HTMLButtonElement;

    expect(refreshButton.querySelector('[data-slot="spinner"]')).toBeNull();
    expect(refreshButton.querySelector('svg')).not.toBeNull();

    act(() => click(refreshButton));
    expect(refreshButton.disabled).toBe(true);
    expect(refreshButton.querySelector('[data-slot="spinner"]')).not.toBeNull();

    await act(async () => {
      finishReload?.();
      await Promise.resolve();
    });
    expect(refreshButton.disabled).toBe(false);
    expect(refreshButton.querySelector('[data-slot="spinner"]')).toBeNull();
  });

  it('drops removed session ids while preserving remaining selections', () => {
    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    render();
    act(() => click(selectAllCheckbox()));
    expect(selectAllCheckbox().getAttribute('data-state')).toBe('checked');

    // 'a' leaves the list, but the still-present 'b' remains selected.
    sessionsState.sessions = [session('b', { displayName: 'B' })];
    rerender();
    expect(selectAllCheckbox().getAttribute('data-state')).toBe('checked');
    expect(container!.textContent).toContain('1 of 1 row(s) selected.');

    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    rerender();
    expect(container!.textContent).toContain('1 of 2 row(s) selected.');
    const a = rows().find((row) => row.textContent?.includes('A'))!;
    expect(rowCheckbox(a).getAttribute('data-state')).toBe('unchecked');
  });

  it('preserves selection across live status updates', () => {
    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    render();
    act(() => click(rowCheckbox(rows()[0]!)));
    sessionsState.sessions = [
      session('a', { displayName: 'A', hasActivePrompt: true }),
      session('b', { displayName: 'B' }),
    ];
    rerender();
    expect(container!.textContent).toContain('1 of 2 row(s) selected.');
  });

  it('disables split actions when more than 6 sessions are selected', () => {
    sessionsState.sessions = Array.from({ length: 8 }, (_, i) =>
      session(`s${i}`, { displayName: `S${i}` }),
    );
    const onOpenSplit = vi.fn();
    render({ onOpenSplit });
    act(() => click(selectAllCheckbox())); // all rows selected
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    const splitButton = footerButton('Open in split') as HTMLButtonElement;
    expect(openInTab.disabled).toBe(true);
    expect(splitButton.disabled).toBe(true);
    expect(openInTab.title).toBe(
      'Select at most 6 sessions to open them together',
    );
    expect(openSpy).not.toHaveBeenCalled();
    expect(onOpenSplit).not.toHaveBeenCalled();
  });

  it('opens all 6 sessions at the split limit', () => {
    const expectedIds = Array.from({ length: 6 }, (_, i) => `s${i}`);
    sessionsState.sessions = expectedIds.map((id, i) =>
      session(id, { displayName: `S${i}` }),
    );
    const onOpenSplit = vi.fn();
    render({ onOpenSplit });
    act(() => click(selectAllCheckbox()));
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    const splitButton = footerButton('Open in split') as HTMLButtonElement;
    expect(openInTab.disabled).toBe(false);
    expect(splitButton.disabled).toBe(false);

    act(() => click(openInTab));
    const split = new URL(String(openSpy.mock.calls[0][0])).searchParams.get(
      'split',
    );
    expect(split?.split(',').sort()).toEqual(expectedIds);
    act(() => click(splitButton));
    expect([...onOpenSplit.mock.calls[0][0]].sort()).toEqual(expectedIds);
  });

  it('keeps the toolbar and pagination responsive on narrow screens', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();

    const search = container!.querySelector(
      'input[aria-label="Search title, branch, PR or ID…"]',
    ) as HTMLInputElement;
    expect(search.parentElement?.className).toContain('w-full');
    expect(search.parentElement?.className).toContain('max-w-[300px]');

    const rowsPerPage = Array.from(container!.querySelectorAll('span')).find(
      (element) => element.textContent === 'Rows per page',
    );
    expect(rowsPerPage?.parentElement?.className).toContain('flex-wrap');
    expect(rowsPerPage?.parentElement?.className).toContain('min-w-0');
  });

  it('keeps the current page when live session data changes', async () => {
    window.localStorage.setItem(
      'qwen-web-shell-session-overview-page-size',
      '10',
    );
    sessionsState.sessions = Array.from({ length: 15 }, (_, i) =>
      session(`s${i}`, {
        displayName: `S${i}`,
        updatedAt: new Date(2026, 0, 15 - i).toISOString(),
      }),
    );
    render();
    act(() => click(footerButton('Next')!));
    expect(container!.textContent).toContain('Page 2 of 2');
    expect(rows()).toHaveLength(5);

    sessionsState.sessions = sessionsState.sessions.map((item) =>
      item.sessionId === 's0' ? { ...item, hasActivePrompt: true } : item,
    );
    rerender();
    await flushAsync();

    expect(container!.textContent).toContain('Page 2 of 2');
    expect(rows()).toHaveLength(5);
  });

  it('clamps the current page when the session list shrinks', async () => {
    window.localStorage.setItem(
      'qwen-web-shell-session-overview-page-size',
      '10',
    );
    sessionsState.sessions = Array.from({ length: 15 }, (_, i) =>
      session(`s${i}`, { displayName: `S${i}` }),
    );
    render();
    act(() => click(footerButton('Next')!));
    expect(container!.textContent).toContain('Page 2 of 2');

    sessionsState.sessions = sessionsState.sessions.slice(0, 10);
    rerender();
    await flushAsync();
    expect(container!.textContent).toContain('Page 1 of 1');
    expect(rows()).toHaveLength(10);
  });

  it('selects every session across pages like the old overview', () => {
    sessionsState.sessions = Array.from({ length: 60 }, (_, i) =>
      session(`s${i}`, { displayName: `S${i}` }),
    );
    render();
    expect(rows()).toHaveLength(50);
    act(() => click(selectAllCheckbox()));
    expect(container!.textContent).toContain('60 of 60 row(s) selected.');
  }, 15000);

  it('lists an other-workspace session as a row with its folder', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
    };
    workspaceCapabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        {
          id: 'w1',
          cwd: '/wsB',
          displayName: 'Payments API',
          primary: false,
          trusted: true,
        },
      ],
    };
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync(); // let the other-workspace fan-out resolve
    // The non-primary session shows up as its own row…
    expect(rowTitles()).toContain('Beta');
    // …with its workspace display name in the folder column.
    expect(container!.textContent).toContain('Payments API');
    const primary = rows().find((row) => row.textContent?.includes('Alpha'))!;
    expect(
      primary.querySelector('[data-web-shell-session-workspace]')?.textContent,
    ).toBe('w');
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).not.toBeNull();
  });

  it('does not query other workspaces on a single-workspace daemon', async () => {
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    render();
    await flushAsync();
    expect(workspaceClient.listWorkspaceSessionsPage).not.toHaveBeenCalled();
  });

  it('filters rows by search query and shows a no-match state', () => {
    sessionsState.sessions = [
      session('a', { displayName: 'Alpha' }),
      session('b', { displayName: 'Beta' }),
    ];
    render();
    const input = container!.querySelector(
      '[aria-label="Search title, branch, PR or ID…"]',
    ) as HTMLInputElement;
    act(() => {
      setInputValue(input, 'Alpha');
    });
    expect(rowTitles()).toEqual(['Alpha']);
    act(() => {
      setInputValue(input, 'zzz');
    });
    const empty = container!.querySelector('[data-slot="data-table-empty"]');
    expect(empty?.closest('tbody')).not.toBeNull();
    expect(empty?.textContent).toContain('No matching sessions');
  });

  it('filters rows by workspace via the multi-select panel', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        {
          id: 'w0',
          cwd: '/w',
          displayName: 'Main',
          primary: true,
          trusted: true,
        },
        {
          id: 'w1',
          cwd: '/wsB',
          displayName: 'Payments',
          primary: false,
          trusted: true,
        },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    expect(rowTitles()).toContain('Alpha');
    expect(rowTitles()).toContain('Beta');
    const trigger = container!.querySelector(
      'button[aria-label^="Filter by workspace:"]',
    ) as HTMLElement;
    expect(trigger.closest('th')).toBeNull();
    expect(trigger.textContent).toContain('All workspaces');
    expect(trigger.getAttribute('aria-label')).toContain(trigger.textContent);
    expect(trigger.querySelector('.lucide-funnel')).not.toBeNull();
    act(() => click(trigger));
    const filterPanel = document.querySelector(
      '[role="dialog"][aria-label="Filter by workspace"]',
    ) as HTMLElement;
    expect(filterPanel).not.toBeNull();
    expect(filterPanel.querySelectorAll('[role="checkbox"]')).toHaveLength(3);
    expect(filterPanel.textContent).toContain('All');
    expect(filterPanel.textContent).toContain('Main');
    expect(filterPanel.textContent).toContain('Payments');
    const main = filterPanel.querySelector(
      '#session-overview-workspace-0',
    ) as HTMLElement;
    act(() => click(main));
    expect(rowTitles()).toEqual(['Beta']);
    expect(trigger.textContent).toContain('1/2 workspaces');
    expect(trigger.getAttribute('aria-label')).toContain(trigger.textContent);

    const payments = document.querySelector(
      '#session-overview-workspace-1',
    ) as HTMLElement;
    act(() => click(payments));
    expect(
      container!.querySelector('[data-slot="data-table-empty"]')?.textContent,
    ).toContain('No matching sessions');
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).not.toBeNull();

    const all = document.querySelector(
      '#session-overview-workspace-all',
    ) as HTMLElement;
    act(() => click(all));
    expect(rowTitles()).toEqual(['Alpha', 'Beta']);
  });

  it('hides the workspace filter when the panel is locked to a workspace', () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    render({ onOpenSplit: undefined });
    // Re-render locked to a single workspace — the filter disappears.
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SessionOverviewPanel
            onOpenSession={onOpenSession}
            workspaceCwd="/w"
          />
        </I18nProvider>,
      ),
    );
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).toBeNull();
  });

  it('drops stale workspace exclusions when the panel locks to the excluded workspace', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    // Exclude /wsB through the funnel filter.
    const trigger = container!.querySelector(
      'button[aria-label^="Filter by workspace:"]',
    ) as HTMLElement;
    act(() => click(trigger));
    const payments = document.querySelector(
      '#session-overview-workspace-1',
    ) as HTMLElement;
    act(() => click(payments));
    expect(rowTitles()).toEqual(['Alpha']);

    // The host locks the shell to the excluded workspace while the panel
    // stays mounted: the filter UI disappears with the lock, so the stale
    // exclusion must be reconciled away instead of hiding every row.
    sessionsState.sessions = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SessionOverviewPanel
            onOpenSession={onOpenSession}
            workspaceCwd="/wsB"
          />
        </I18nProvider>,
      ),
    );
    await flushAsync();
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).toBeNull();
    expect(rowTitles()).toEqual(['Beta']);
  });

  it('drops exclusions when the option set shrinks below the funnel threshold', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    // Exclude the primary workspace through the funnel filter.
    const trigger = container!.querySelector(
      'button[aria-label^="Filter by workspace:"]',
    ) as HTMLElement;
    act(() => click(trigger));
    const main = document.querySelector(
      '#session-overview-workspace-0',
    ) as HTMLElement;
    act(() => click(main));
    expect(rowTitles()).toEqual(['Beta']);

    // /wsB loses trust (capabilities hot-reload): the option set shrinks to
    // the lone primary, and the funnel — the only control that manages
    // exclusions — renders only for two or more options. The exclusion the
    // user can no longer see or change must drop, not hide every row.
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: false },
      ],
    };
    rerender();
    await flushAsync();
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).toBeNull();
    expect(rowTitles()).toEqual(['Alpha']);
  });

  it('shows all available row actions without a menu', () => {
    connectionState.capabilities = {
      features: ['workspace_session_metadata', 'session_export'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    const row = rows()[0]!;
    expect(rowActionButton(row, 'Rename')).not.toBeNull();
    expect(rowActionButton(row, 'Export conversation record')).not.toBeNull();
    expect(rowActionButton(row, 'Archive')).not.toBeNull();
    expect(rowActionButton(row, 'Delete')).not.toBeNull();
    expect(rowActionButton(row, 'Rename').textContent).toBe('');
    expect(
      rowActionButton(row, 'Rename').querySelector('svg.lucide-pencil'),
    ).not.toBeNull();
    expect(rowActionButton(row, 'Rename').className).toContain(
      'text-muted-foreground',
    );
    expect(rowActionButton(row, 'Rename').className).toContain(
      'hover:text-foreground',
    );
    expect(rowActionButton(row, 'Delete').className).toContain(
      'text-destructive',
    );
    expect(
      rowActionButton(row, 'Export conversation record').querySelector('svg'),
    ).not.toBeNull();
    expect(row.querySelector('[data-slot="dropdown-menu-trigger"]')).toBeNull();
  });

  it('disables archive and delete actions for a running session', () => {
    sessionsState.sessions = [
      session('s1', { displayName: 'Running', hasActivePrompt: true }),
    ];
    render();
    const row = rows()[0]!;
    expect(rowActionButton(row, 'Archive').disabled).toBe(true);
    expect(rowActionButton(row, 'Delete').disabled).toBe(true);

    act(() => click(rowCheckbox(row)));
    expect(footerButton('Archive')?.disabled).toBe(true);
    expect(footerButton('Delete')?.disabled).toBe(true);
  });

  it('labels and pins opaque edge columns without borders', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    const headers = Array.from(container!.querySelectorAll('thead th'));
    const cells = Array.from(rows()[0]!.querySelectorAll('td'));
    const renderedTable = container!.querySelector(
      '[data-slot="table"]',
    ) as HTMLTableElement;
    expect(renderedTable.dataset.layout).toBe('scroll');
    expect(renderedTable.style.minWidth).toBe('760px');
    expect(renderedTable.style.tableLayout).toBe('fixed');
    expect(renderedTable.querySelectorAll('col')).toHaveLength(headers.length);
    expect(
      (renderedTable.querySelectorAll('col')[1] as HTMLTableColElement).style
        .width,
    ).toBe('260px');
    expect(headers.at(-1)?.textContent).toContain('Actions');
    expect(headers.at(-1)?.className).toContain('text-center');
    expect((headers.at(-1) as HTMLElement).style.width).toBe('220px');
    expect((cells.at(-1) as HTMLElement).style.width).toBe('220px');
    expect(cells.at(-1)?.firstElementChild?.className).toContain(
      'justify-center',
    );
    const timeHeader = headers.find((header) =>
      header.textContent?.includes('Time'),
    );
    expect(headers.some((header) => header.textContent === 'Session ID')).toBe(
      false,
    );
    expect(headers.some((header) => header.textContent === 'Worktree')).toBe(
      false,
    );
    expect((headers[2] as HTMLElement).style.width).toBe('144px');
    expect(cells[2]?.firstElementChild?.className).toContain('truncate');
    expect((timeHeader as HTMLElement).style.width).toBe('96px');
    const timeSortButton = timeHeader?.querySelector('button');
    expect(timeSortButton?.className).toContain('px-0');
    expect(timeSortButton?.className).toContain('text-sm');
    expect(timeSortButton?.className).not.toContain('text-xs');
    expect(timeHeader?.getAttribute('aria-sort')).toBeNull();
    act(() => click(timeHeader!.querySelector('button')!));
    expect(timeHeader?.getAttribute('aria-sort')).toBe('ascending');
    expect(headers[0]?.className).toContain('sticky');
    expect((headers[0] as HTMLElement).style.left).toBe('0px');
    expect((headers[0] as HTMLElement).style.width).toBe('40px');
    expect(headers[1]?.className).toContain('sticky');
    expect((headers[1] as HTMLElement).style.left).toBe('40px');
    expect((headers[1] as HTMLElement).style.width).toBe('260px');
    expect(headers.at(-1)?.className).toContain('sticky');
    expect((headers.at(-1) as HTMLElement).style.right).toBe('0px');
    expect(cells[0]?.className).toContain('sticky');
    expect((cells[0] as HTMLElement).style.left).toBe('0px');
    expect((cells[0] as HTMLElement).style.width).toBe('40px');
    expect(cells[1]?.className).toContain('sticky');
    expect((cells[1] as HTMLElement).style.left).toBe('40px');
    expect((cells[1] as HTMLElement).style.width).toBe('260px');
    expect(titleTrigger(rows()[0]!).closest('.truncate')).not.toBeNull();
    expect(titleTrigger(rows()[0]!).className).toContain('text-sm');
    expect(cells[1]?.querySelector('.font-semibold')).not.toBeNull();
    expect(cells.at(-1)?.className).toContain('sticky');
    expect((cells.at(-1) as HTMLElement).style.right).toBe('0px');
    expect(headers.at(-1)?.className).not.toContain('border-l');
    expect(cells[0]?.className).toContain('bg-background');
    expect(cells[1]?.className).toContain('bg-background');
    expect(cells.at(-1)?.className).toContain('bg-background');
    expect(cells[0]?.className).toContain('transition-colors');
    expect(cells[1]?.className).toContain('transition-colors');
    expect(cells.at(-1)?.className).toContain('transition-colors');
    expect(cells[0]?.className).toContain(
      'group-hover:bg-[color-mix(in_srgb,var(--muted)_50%,var(--background))]',
    );
    const footer = container!.querySelector(
      '[data-web-shell-session-footer]',
    ) as HTMLElement;
    expect(footer.className).not.toContain('sticky bottom-0');
    expect(footer.className).not.toContain('border-t');
  });

  it('distributes flexible columns only when the table fits without scrolling', () => {
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      sessionsState.sessions = [session('s1', { displayName: 'One' })];
      render();
      const scroller = container!.querySelector(
        '[data-slot="table-container"]',
      ) as HTMLElement;
      Object.defineProperties(scroller, {
        clientWidth: { configurable: true, value: 1200 },
        scrollWidth: { configurable: true, value: 1200 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      const table = container!.querySelector(
        '[data-slot="table"]',
      ) as HTMLTableElement;
      const headers = Array.from(container!.querySelectorAll('thead th'));
      expect(table.dataset.layout).toBe('fluid');
      expect(table.style.tableLayout).toBe('fixed');
      expect(
        parseFloat((headers[1] as HTMLElement).style.width),
      ).toBeGreaterThan(260);
      expect((headers[1] as HTMLElement).style.minWidth).toBe('260px');
      expect((headers.at(-1) as HTMLElement).style.width).toBe('220px');
      const columnWidth = Array.from(table.querySelectorAll('col')).reduce(
        (total, column) => total + parseFloat(column.style.width),
        0,
      );
      expect(columnWidth).toBeCloseTo(1200);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('sticks the footer without moving vertical scrolling into the table', () => {
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const observedTargets = new Set<Element>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe(target: Element) {
        observedTargets.add(target);
      }
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      sessionsState.sessions = [session('s1', { displayName: 'One' })];
      render();
      const panel = container!.querySelector(
        '[data-web-shell-session-panel]',
      ) as HTMLElement;
      const viewport = panel.parentElement!;
      const footer = container!.querySelector(
        '[data-web-shell-session-footer]',
      ) as HTMLElement;
      const tableViewport = container!.querySelector(
        '[data-web-shell-session-table-viewport]',
      ) as HTMLElement;
      const horizontalScroller = container!.querySelector(
        '[data-slot="table-container"]',
      ) as HTMLElement;
      expect(observedTargets.has(tableViewport)).toBe(true);
      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 380 },
      });
      Object.defineProperties(tableViewport, {
        clientHeight: { configurable: true, value: 200 },
        scrollHeight: { configurable: true, value: 200 },
      });
      Object.defineProperties(horizontalScroller, {
        scrollLeft: { configurable: true, writable: true, value: 0 },
        clientWidth: { configurable: true, value: 1200 },
        scrollWidth: { configurable: true, value: 1800 },
      });
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
      });
      viewport.style.paddingTop = '16px';
      viewport.style.paddingBottom = '16px';
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).toContain('sticky bottom-0');
      expect(footer.className).toContain('shadow-[0_16px_0_var(--background)]');
      expect(footer.className).toContain('border-t');
      expect(footer.className).toContain('bg-background');
      expect(footer.className).not.toContain('-mb-4');
      expect(panel.className).not.toContain('panelOverflowing');
      expect(tableViewport.className).not.toContain('tableViewportOverflowing');
      const headers = Array.from(container!.querySelectorAll('thead th'));
      expect(headers[1]?.className).not.toContain('after:shadow-');
      expect(headers.at(-1)?.className).toContain(
        'after:shadow-[inset_-10px_0_8px_-8px_var(--border)]',
      );

      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 300 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).not.toContain('sticky bottom-0');
      expect(footer.className).not.toContain('border-t');
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('holds the sticky footer through its own mode-switch height delta', () => {
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      sessionsState.sessions = [session('s1', { displayName: 'One' })];
      render();
      const panel = container!.querySelector(
        '[data-web-shell-session-panel]',
      ) as HTMLElement;
      const viewport = panel.parentElement!;
      const footer = container!.querySelector(
        '[data-web-shell-session-footer]',
      ) as HTMLElement;
      const tableViewport = container!.querySelector(
        '[data-web-shell-session-table-viewport]',
      ) as HTMLElement;
      Object.defineProperties(tableViewport, {
        clientHeight: { configurable: true, value: 200 },
        scrollHeight: { configurable: true, value: 200 },
      });
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
      });
      // Content is viewport+2 tall in the non-sticky layout: engage.
      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 402 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).toContain('sticky bottom-0');
      // Sticky mode's own decorations add 13px to the measured natural
      // height. The decision must hold through that self-inflicted delta.
      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 415 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).toContain('sticky bottom-0');
      // Once the content genuinely fits again, release.
      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 411 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).not.toContain('sticky bottom-0');
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('adds inward shadows to fixed columns while horizontally scrolled', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    const scrollContainer = container!.querySelector(
      '[data-slot="table-container"]',
    ) as HTMLElement;
    Object.defineProperties(scrollContainer, {
      scrollLeft: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 1200 },
      scrollWidth: { configurable: true, value: 1800 },
    });
    act(() => scrollContainer.dispatchEvent(new Event('scroll')));
    const cells = Array.from(rows()[0]!.querySelectorAll('td'));
    expect(cells[0]?.className).not.toContain('after:shadow-');
    expect(cells[1]?.className).toContain(
      'after:shadow-[inset_10px_0_8px_-8px_var(--border)]',
    );
    expect(cells.at(-1)?.className).toContain(
      'after:shadow-[inset_-10px_0_8px_-8px_var(--border)]',
    );
  });

  it('archives a primary-workspace session from its row action', async () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    expect(document.body.textContent).toContain('Archive session?');
    expect(workspaceActions.archiveSession).not.toHaveBeenCalled();
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledWith(['s1']);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('archives the current session and clears it after success', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render({ onCurrentSessionRemoved });
    expect(rowActionButton(rows()[0]!, 'Archive').disabled).toBe(false);
    expect(rowActionButton(rows()[0]!, 'Delete').disabled).toBe(false);
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledWith(['s1']);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
  });

  it('treats an already-missing current session as archived', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceClient.archiveSessionsData.mockResolvedValueOnce({
      archived: [],
      alreadyArchived: [],
      notFound: ['s1'],
      errors: [],
    });
    render({ onCurrentSessionRemoved });
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(container!.textContent).not.toContain('Failed to archive session');
  });

  it('deletes the current session and clears it after success', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render({ onCurrentSessionRemoved });
    act(() => click(rowActionButton(rows()[0]!, 'Delete')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith(['s1']);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
  });

  it.each([
    ['Archive', 'archiveSessionsData', 'Failed to archive session'],
    ['Delete', 'deleteSessionsData', 'Failed to delete session'],
  ] as const)(
    'does not clear the current session when %s fails',
    async (label, action, error) => {
      connectionState.sessionId = 's1';
      sessionsState.sessions = [session('s1', { displayName: 'One' })];
      workspaceClient[action].mockRejectedValueOnce(new Error('daemon busy'));
      render({ onCurrentSessionRemoved });

      act(() => click(rowActionButton(rows()[0]!, label)));
      const confirm = document.querySelector(
        '[data-slot="alert-dialog-action"]',
      ) as HTMLElement;
      act(() => click(confirm));
      await flushAsync();

      expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
      expect(container!.textContent).toContain(`${error}: daemon busy`);
      // A rejected mutation still refreshes the owning catalog workspace so
      // the overview doesn't sit on stale rows.
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/w',
      );
    },
  );

  it.each([
    [
      'Archive',
      'archiveSessionsData',
      { archived: ['s1'], alreadyArchived: [], notFound: [], errors: [] },
    ],
    [
      'Delete',
      'deleteSessionsData',
      { removed: ['s1'], notFound: [], errors: [] },
    ],
  ] as const)(
    'does not clear a newly selected session when %s finishes',
    async (label, action, result) => {
      connectionState.sessionId = 's1';
      sessionsState.sessions = [
        session('s1', { displayName: 'One' }),
        session('s2', { displayName: 'Two' }),
      ];
      let resolveMutation!: (value: typeof result) => void;
      workspaceClient[action].mockReturnValueOnce(
        new Promise<typeof result>((resolve) => {
          resolveMutation = resolve;
        }),
      );
      render({ onCurrentSessionRemoved });

      const one = rows().find((row) => row.textContent?.includes('One'))!;
      act(() => click(rowActionButton(one, label)));
      const confirm = document.querySelector(
        '[data-slot="alert-dialog-action"]',
      ) as HTMLElement;
      act(() => click(confirm));
      expect(workspaceClient[action]).toHaveBeenCalledWith(['s1']);

      connectionState.sessionId = 's2';
      rerender({ onCurrentSessionRemoved });
      await act(async () => resolveMutation(result));
      await flushAsync();

      expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
    },
  );

  it('disables unsupported archive and qualified workspace mutations', async () => {
    connectionState.capabilities = {
      features: ['session_archive'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const alpha = rows().find((row) => row.textContent?.includes('Alpha'))!;
    const beta = rows().find((row) => row.textContent?.includes('Beta'))!;
    expect(rowActionButton(alpha, 'Archive').disabled).toBe(false);
    expect(rowActionButton(beta, 'Archive').disabled).toBe(true);
    expect(rowActionButton(beta, 'Delete').disabled).toBe(true);

    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: ['workspace_qualified_rest_core'],
    };
    rerender();
    expect(rowActionButton(rows()[0]!, 'Archive').disabled).toBe(true);
  });

  it('rejects mutations for unknown and untrusted workspace scopes', () => {
    connectionState.sessionId = 'untrusted';
    connectionState.capabilities = {
      features: [
        'session_archive',
        'workspace_qualified_rest_core',
        'workspace_session_metadata',
        'workspace_session_export',
      ],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/untrusted', primary: false, trusted: false },
      ],
    };
    sessionsState.sessions = [
      session('unknown', {
        workspaceCwd: '/unknown',
        displayName: 'Unknown',
      }),
      session('untrusted', {
        workspaceCwd: '/untrusted',
        displayName: 'Untrusted',
      }),
    ];
    render();

    for (const title of ['Unknown', 'Untrusted']) {
      const row = rows().find((item) => item.textContent?.includes(title))!;
      for (const action of [
        'Rename',
        'Export conversation record',
        'Archive',
        'Delete',
      ]) {
        expect(rowActionButton(row, action).disabled).toBe(true);
      }
    }
  });

  it('routes archive for an other-workspace session through the qualified client', async () => {
    connectionState.capabilities = {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const beta = rows().find((tr) => tr.textContent?.includes('Beta'))!;
    act(() => click(rowActionButton(beta, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    otherWorkspaceSessions['/wsB'] = [];
    await flushAsync();
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/wsB');
    // The mutation and the following catalog reload each build a fresh client
    // from workspaceByCwd; pick the one that actually received the mutation.
    const qualified = workspaceClient.workspaceByCwd.mock.results.find(
      (result) => result.value.archiveSessionsData.mock.calls.length > 0,
    )!.value;
    expect(qualified.archiveSessionsData).toHaveBeenCalledWith(['b1']);
    expect(catalog().isSessionArchived('b1', '/wsB')).toBe(true);
    expect(catalog().isSessionArchived('b1', '/w')).toBe(false);
    expect(catalog().isSessionArchived('b1')).toBe(false);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  it('deletes a session through the confirm dialog', async () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Delete')));
    // The destructive confirm dialog is shown with the session name.
    expect(document.body.textContent).toContain('Delete session?');
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith(['s1']);
  });

  it.each(['removed', 'notFound'] as const)(
    'cleans up a %s background session using the owner captured before deletion',
    async (outcome) => {
      sessionsState.sessions = [session('background', { displayName: 'Old' })];
      const deleted = vi.fn();
      const capture = vi.fn(() => deleted);
      generatedUiOwner = deletionOwner(capture);
      const result = {
        removed: outcome === 'removed' ? ['background'] : [],
        notFound: outcome === 'notFound' ? ['background'] : [],
        errors: [],
      };
      let resolveDeletion!: (value: typeof result) => void;
      workspaceClient.deleteSessionsData.mockImplementationOnce(
        () =>
          new Promise<typeof result>((resolve) => {
            resolveDeletion = resolve;
          }),
      );
      render();
      act(() => click(rowActionButton(rows()[0]!, 'Delete')));
      expect(capture).not.toHaveBeenCalled();
      act(() =>
        click(
          document.querySelector<HTMLElement>(
            '[data-slot="alert-dialog-action"]',
          )!,
        ),
      );
      expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
        'background',
      ]);
      expect(capture).toHaveBeenCalledExactlyOnceWith('/w');
      expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
        workspaceClient.deleteSessionsData.mock.invocationCallOrder[0]!,
      );
      expect(deleted).not.toHaveBeenCalled();

      const nextDeleted = vi.fn();
      const nextCapture = vi.fn(() => nextDeleted);
      generatedUiOwner = {
        ...deletionOwner(nextCapture),
        scopeId: 'replacement-owner',
        workspaceCwd: '/replacement',
      };
      rerender();
      await act(async () => resolveDeletion(result));
      await flushAsync();

      expect(deleted).toHaveBeenCalledExactlyOnceWith(['background']);
      expect(nextCapture).not.toHaveBeenCalled();
      expect(nextDeleted).not.toHaveBeenCalled();
    },
  );

  it('cleans up only confirmed batch deletions in each owning workspace', async () => {
    connectionState.capabilities = {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('same', { displayName: 'Primary same' }),
      session('missing', { displayName: 'Primary missing' }),
      session('failed', { displayName: 'Primary failed' }),
    ];
    otherWorkspaceSessions['/wsB'] = [
      session('same', { workspaceCwd: '/wsB', displayName: 'Secondary same' }),
      session('other', {
        workspaceCwd: '/wsB',
        displayName: 'Secondary other',
      }),
    ];
    const primaryDeleted = vi.fn();
    const secondaryDeleted = vi.fn();
    const capture = vi.fn((cwd: string | undefined) =>
      cwd === '/w' ? primaryDeleted : secondaryDeleted,
    );
    generatedUiOwner = deletionOwner(capture);
    workspaceClient.deleteSessionsData.mockResolvedValueOnce({
      removed: ['same'],
      notFound: ['missing'],
      errors: [{ sessionId: 'failed', error: 'primary locked' }],
    });
    const qualified = workspaceClient.workspaceByCwd('/wsB');
    qualified.deleteSessionsData.mockResolvedValueOnce({
      removed: ['other'],
      notFound: [],
      errors: [{ sessionId: 'same', error: 'secondary locked' }],
    });
    workspaceClient.workspaceByCwd.mockReturnValue(qualified);

    render();
    await flushAsync();
    expect(rows()).toHaveLength(5);
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    act(() =>
      click(
        document.querySelector<HTMLElement>(
          '[data-slot="alert-dialog-action"]',
        )!,
      ),
    );
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
      'same',
      'missing',
      'failed',
    ]);
    expect(qualified.deleteSessionsData).toHaveBeenCalledWith([
      'same',
      'other',
    ]);
    expect(capture.mock.calls).toEqual([['/w'], ['/wsB']]);
    expect(primaryDeleted).toHaveBeenCalledExactlyOnceWith(['same', 'missing']);
    expect(secondaryDeleted).toHaveBeenCalledExactlyOnceWith(['other']);
    expect(catalog().isSessionDeleted('same', '/w')).toBe(true);
    expect(catalog().isSessionDeleted('same', '/wsB')).toBe(false);
    expect(catalog().isSessionDeleted('same')).toBe(false);
    expect(catalog().isSessionDeleted('missing', '/w')).toBe(true);
    expect(catalog().isSessionDeleted('failed', '/w')).toBe(false);
    expect(catalog().isSessionDeleted('other', '/wsB')).toBe(true);
    expect(container!.textContent).toContain(
      'Failed to delete session: primary locked',
    );
  });

  it('keeps retained sessions when the overview delete request rejects', async () => {
    sessionsState.sessions = [session('background', { displayName: 'Old' })];
    const deleted = vi.fn();
    const capture = vi.fn(() => deleted);
    generatedUiOwner = deletionOwner(capture);
    workspaceClient.deleteSessionsData.mockRejectedValueOnce(
      new Error('daemon unavailable'),
    );
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Delete')));
    act(() =>
      click(
        document.querySelector<HTMLElement>(
          '[data-slot="alert-dialog-action"]',
        )!,
      ),
    );
    await flushAsync();

    expect(capture).toHaveBeenCalledExactlyOnceWith('/w');
    expect(deleted).not.toHaveBeenCalled();
    expect(container!.textContent).toContain(
      'Failed to delete session: daemon unavailable',
    );
  });

  it('batch-archives the selected sessions', async () => {
    workspaceClient.archiveSessionsData.mockResolvedValueOnce({
      archived: ['a'],
      alreadyArchived: [],
      notFound: ['b'],
      errors: [],
    });
    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    render();
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Archive')!));
    expect(document.body.textContent).toContain('Archive 2 sessions?');
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledOnce();
    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledWith([
      'a',
      'b',
    ]);
    expect(container!.textContent).not.toContain('Failed to archive session');
  });

  it('splits archive batches at the route limit when more than 100 sessions are selected', async () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
    );
    sessionsState.sessions = many;
    render();
    await flushAsync();

    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Archive')!));
    expect(document.body.textContent).toContain('Archive 101 sessions?');
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledTimes(2);
    expect(workspaceClient.archiveSessionsData).toHaveBeenNthCalledWith(
      1,
      many.slice(0, 100).map((item) => item.sessionId),
    );
    expect(workspaceClient.archiveSessionsData).toHaveBeenNthCalledWith(
      2,
      many.slice(100).map((item) => item.sessionId),
    );
  });

  it('disables row actions while a batch mutation is running', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: ['session_archive', 'session_export'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    let resolveArchive!: (value: {
      archived: string[];
      alreadyArchived: string[];
      notFound: string[];
      errors: [];
    }) => void;
    workspaceClient.archiveSessionsData.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveArchive = resolve;
      }),
    );
    let resolveReload!: (value: DaemonSessionSummary[]) => void;
    sessionsReload.mockReturnValueOnce(
      new Promise<DaemonSessionSummary[]>((resolve) => {
        resolveReload = resolve;
      }),
    );
    render();
    act(() => click(rowCheckbox(rows()[0]!)));
    act(() => click(footerButton('Archive')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));

    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(true);
    expect(
      rowActionButton(rows()[0]!, 'Export conversation record').disabled,
    ).toBe(true);

    await act(async () =>
      resolveArchive({
        archived: ['s1'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      }),
    );
    await flushAsync();
    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(true);
    await act(async () => resolveReload(sessionsState.sessions));
    await flushAsync();
    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(false);
    expect(
      rowActionButton(rows()[0]!, 'Export conversation record').disabled,
    ).toBe(false);
  });

  it('batch-deletes the selected sessions after confirmation', async () => {
    workspaceClient.deleteSessionsData.mockResolvedValueOnce({
      removed: ['a'],
      notFound: ['b'],
      errors: [],
    });
    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    render();
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    // The bulk confirm dialog names the count.
    expect(document.body.textContent).toContain('Delete 2 sessions?');
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledOnce();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith(['a', 'b']);
    expect(container!.textContent).not.toContain('Failed to delete session');
  });

  it.each([
    { count: 100, batchSizes: [100] },
    { count: 101, batchSizes: [100, 1] },
    { count: 201, batchSizes: [100, 100, 1] },
  ])(
    'keeps delete requests within the route limit for $count selected sessions',
    async ({ count, batchSizes }) => {
      const many = Array.from({ length: count }, (_, index) =>
        session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
      );
      sessionsState.sessions = many;
      const invalidators = batchSizes.map(() => vi.fn());
      const capture = vi.fn();
      for (const invalidate of invalidators) {
        capture.mockReturnValueOnce(invalidate);
      }
      generatedUiOwner = deletionOwner(capture);
      const completeBatches: Array<() => void> = [];
      workspaceClient.deleteSessionsData.mockImplementation(
        async (ids: string[]) => {
          if (ids.length > 100) throw new Error('max 100 session IDs');
          await new Promise<void>((resolve) => completeBatches.push(resolve));
          return { removed: ids, notFound: [], errors: [] };
        },
      );
      render();
      act(() => click(selectAllCheckbox()));
      act(() => click(footerButton('Delete')!));
      expect(document.body.textContent).toContain(`Delete ${count} sessions?`);
      const confirm = document.querySelector(
        '[data-slot="alert-dialog-action"]',
      ) as HTMLElement;
      act(() => click(confirm));
      await flushAsync();

      for (let index = 0; index < batchSizes.length; index += 1) {
        expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(
          index + 1,
        );
        expect(completeBatches).toHaveLength(index + 1);
        expect(capture).toHaveBeenCalledTimes(index + 1);
        expect(capture).toHaveBeenNthCalledWith(index + 1, '/w');
        expect(capture.mock.invocationCallOrder[index]).toBeLessThan(
          workspaceClient.deleteSessionsData.mock.invocationCallOrder[index]!,
        );
        expect(invalidators[index]).not.toHaveBeenCalled();
        await act(async () => completeBatches[index]!());
        await flushAsync();
        expect(invalidators[index]).toHaveBeenCalledExactlyOnceWith(
          many
            .slice(index * 100, (index + 1) * 100)
            .map((item) => item.sessionId),
        );
      }
      for (const invalidate of invalidators) {
        expect(invalidate).toHaveBeenCalledOnce();
      }

      const batches = workspaceClient.deleteSessionsData.mock.calls.map(
        ([ids]) => ids as string[],
      );
      expect(batches.map((ids) => ids.length)).toEqual(batchSizes);
      expect(batches.flat()).toEqual(many.map((item) => item.sessionId));
      expect(container!.textContent).not.toContain('Failed to delete session');
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledOnce();
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/w',
      );
    },
  );

  it('splits qualified delete batches without mixing workspace scopes', async () => {
    connectionState.capabilities = {
      features: ['workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('primary')];
    const many = Array.from({ length: 101 }, (_, index) =>
      session(`secondary-${index}`, { workspaceCwd: '/wsB' }),
    );
    otherWorkspaceSessions['/wsB'] = many;
    const qualified = workspaceClient.workspaceByCwd('/wsB');
    workspaceClient.workspaceByCwd.mockReturnValue(qualified);
    render();
    await flushAsync();
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledOnce();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
      'primary',
    ]);
    expect(qualified.deleteSessionsData).toHaveBeenCalledTimes(2);
    expect(qualified.deleteSessionsData).toHaveBeenNthCalledWith(
      1,
      many.slice(0, 100).map((item) => item.sessionId),
    );
    expect(qualified.deleteSessionsData).toHaveBeenNthCalledWith(2, [
      many[100]!.sessionId,
    ]);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledTimes(2);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  it.each(['request', 'per-session'])(
    'retains cross-workspace delete failures when the first is %s',
    async (firstFailure) => {
      connectionState.capabilities = {
        features: ['workspace_qualified_rest_core'],
        workspaceCwd: '/w',
        workspaces: [
          { id: 'w0', cwd: '/w', primary: true, trusted: true },
          { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
        ],
      };
      sessionsState.sessions = [
        session('primary', { updatedAt: '2026-01-02T00:00:00.000Z' }),
      ];
      otherWorkspaceSessions['/wsB'] = [
        session('secondary', {
          workspaceCwd: '/wsB',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      ];
      const qualified = workspaceClient.workspaceByCwd('/wsB');
      workspaceClient.workspaceByCwd.mockReturnValue(qualified);
      let completePrimary!: () => void;
      workspaceClient.deleteSessionsData.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            completePrimary = () => {
              if (firstFailure === 'request') {
                reject(new Error('request failed'));
              } else {
                resolve({
                  removed: [],
                  notFound: [],
                  errors: [{ sessionId: 'primary', error: 'locked' }],
                });
              }
            };
          }),
      );
      if (firstFailure === 'request') {
        qualified.deleteSessionsData.mockResolvedValueOnce({
          removed: [],
          notFound: [],
          errors: [{ sessionId: 'secondary', error: 'locked' }],
        });
      } else {
        qualified.deleteSessionsData.mockRejectedValueOnce(
          new Error('request failed'),
        );
      }
      render();
      await flushAsync();
      act(() => click(selectAllCheckbox()));
      act(() => click(footerButton('Delete')!));
      act(() =>
        click(
          document.querySelector(
            '[data-slot="alert-dialog-action"]',
          ) as HTMLElement,
        ),
      );
      await flushAsync();
      expect(workspaceClient.deleteSessionsData).toHaveBeenCalledOnce();
      expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
        'primary',
      ]);
      expect(qualified.deleteSessionsData).not.toHaveBeenCalled();
      await act(async () => completePrimary());
      await flushAsync();
      expect(qualified.deleteSessionsData).toHaveBeenCalledOnce();
      expect(qualified.deleteSessionsData).toHaveBeenCalledWith(['secondary']);
      expect(container!.textContent).toContain('locked');
      expect(container!.textContent).toContain('request failed');
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledTimes(
        2,
      );
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/w',
      );
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/wsB',
      );
    },
  );

  it('reports distinct per-session failures from consecutive delete batches', async () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      session(`review-${index}`),
    );
    sessionsState.sessions = many;
    connectionState.sessionId = many[0]!.sessionId;
    workspaceClient.deleteSessionsData
      .mockResolvedValueOnce({
        removed: many.slice(0, 98).map((item) => item.sessionId),
        notFound: [],
        errors: [
          { sessionId: many[98]!.sessionId, error: 'locked' },
          { sessionId: many[99]!.sessionId, error: 'permission denied' },
        ],
      })
      .mockResolvedValueOnce({
        removed: [],
        notFound: [],
        errors: [{ sessionId: many[100]!.sessionId, error: 'busy' }],
      });
    render({ onCurrentSessionRemoved });
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    act(() =>
      click(
        document.querySelector(
          '[data-slot="alert-dialog-action"]',
        ) as HTMLElement,
      ),
    );
    await flushAsync();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(2);
    expect(workspaceClient.deleteSessionsData).toHaveBeenNthCalledWith(
      1,
      many.slice(0, 100).map((item) => item.sessionId),
    );
    expect(workspaceClient.deleteSessionsData).toHaveBeenNthCalledWith(2, [
      many[100]!.sessionId,
    ]);
    expect(container!.textContent).toContain(
      'Failed to delete session: locked; permission denied; busy',
    );
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(onCurrentSessionRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: many[0]!.sessionId }),
    );
  });

  it('keeps partial delete results and clears a current session removed in a later batch', async () => {
    const many = Array.from({ length: 201 }, (_, index) =>
      session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
    );
    sessionsState.sessions = many;
    connectionState.sessionId = many[200]!.sessionId;
    workspaceClient.deleteSessionsData.mockResolvedValueOnce({
      removed: many.slice(0, 98).map((item) => item.sessionId),
      notFound: [many[98]!.sessionId],
      errors: [{ sessionId: many[99]!.sessionId, error: 'locked' }],
    });
    render({ onCurrentSessionRemoved });
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(3);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(onCurrentSessionRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: many[200]!.sessionId }),
    );
    expect(container!.textContent).toContain(
      'Failed to delete session: locked',
    );
    expect(sessionsReload).toHaveBeenCalled();
  });

  it('keeps a successful deletion when a later batch request fails', async () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
    );
    sessionsState.sessions = many;
    connectionState.sessionId = many[0]!.sessionId;
    workspaceClient.deleteSessionsData
      .mockResolvedValueOnce({
        removed: many.slice(0, 100).map((item) => item.sessionId),
        notFound: [],
        errors: [],
      })
      .mockRejectedValueOnce(new Error('request failed'));
    render({ onCurrentSessionRemoved });
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(2);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(container!.textContent).toContain(
      'Failed to delete session: request failed',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(sessionsReload).toHaveBeenCalled();
  });

  it('reports a later delete request failure after a per-session error', async () => {
    const many = Array.from({ length: 201 }, (_, index) =>
      session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
    );
    sessionsState.sessions = many;
    connectionState.sessionId = many[0]!.sessionId;
    workspaceClient.deleteSessionsData
      .mockResolvedValueOnce({
        removed: many.slice(0, 99).map((item) => item.sessionId),
        notFound: [],
        errors: [{ sessionId: many[99]!.sessionId, error: 'locked' }],
      })
      .mockRejectedValueOnce(new Error('live_session_active'));
    render({ onCurrentSessionRemoved });
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(2);
    expect(workspaceClient.deleteSessionsData).toHaveBeenNthCalledWith(
      2,
      many.slice(100, 200).map((item) => item.sessionId),
    );
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(onCurrentSessionRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: many[0]!.sessionId }),
    );
    expect(container!.textContent).toContain(
      'Failed to delete session: locked',
    );
    expect(container!.textContent).toContain('live_session_active');
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
  });

  it('clears a deleted current session after a partial batch failure', async () => {
    connectionState.sessionId = 'current';
    connectionState.capabilities = {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('current', {
        displayName: 'Current',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];
    otherWorkspaceSessions['/wsB'] = [
      session('secondary', {
        workspaceCwd: '/wsB',
        displayName: 'Secondary',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ];
    const qualified = workspaceClient.workspaceByCwd('/wsB');
    qualified.deleteSessionsData.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 'secondary', error: 'locked' }],
    });
    workspaceClient.workspaceByCwd.mockReturnValue(qualified);

    render({ onCurrentSessionRemoved });
    await flushAsync();
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    sessionsReload.mockClear();
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
      'current',
    ]);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(sessionsReload).toHaveBeenCalled();
    expect(container!.textContent).toContain(
      'Failed to delete session: locked',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledTimes(2);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  it('surfaces a failure to clear the deleted current session', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    onCurrentSessionRemoved.mockResolvedValue(false);
    render({ onCurrentSessionRemoved });
    act(() => click(rowActionButton(rows()[0]!, 'Delete')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(container!.textContent).toContain('Failed to create a new session');
    expect(container!.textContent).not.toContain('Failed to delete session');
  });

  it('surfaces a failure to clear the archived current session', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    onCurrentSessionRemoved.mockResolvedValue(false);
    render({ onCurrentSessionRemoved });
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(container!.textContent).toContain('Failed to create a new session');
    expect(container!.textContent).not.toContain('Failed to archive session');
  });

  it('renames the current session inline from its row action', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    let resolveReload!: (value: DaemonSessionSummary[]) => void;
    sessionsReload.mockReturnValueOnce(
      new Promise<DaemonSessionSummary[]>((resolve) => {
        resolveReload = resolve;
      }),
    );
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: One"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.closest('.truncate')).toBeNull();
    act(() => setInputValue(input, 'Renamed'));
    const form = input.closest('form')!;
    act(() =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    await flushAsync();
    // The current session renames through its own session actions.
    expect(workspaceActions.renameSession).toHaveBeenCalledWith('Renamed');
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/w',
      's1',
      'Renamed',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(true);
    await act(async () => resolveReload(sessionsState.sessions));
    await flushAsync();
    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(false);
  });

  it('falls back to the typed name when a rename resolves no metadata', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceActions.renameSession.mockResolvedValueOnce(undefined);
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: One"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Void Name'));
    const form = input.closest('form')!;
    act(() =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    await flushAsync();
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/w',
      's1',
      'Void Name',
    );
  });

  it('renames the current trusted secondary session from the global overview', async () => {
    connectionState.sessionId = 'b1';
    connectionState.workspaceCwd = '/wsB';
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();

    const beta = rows().find((row) => row.textContent?.includes('Beta'))!;
    const rename = rowActionButton(beta, 'Rename');
    expect(rename.disabled).toBe(false);
    act(() => click(rename));
    const input = container!.querySelector(
      'input[aria-label="Rename: Beta"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed Beta'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();

    expect(workspaceActions.renameSession).toHaveBeenCalledWith('Renamed Beta');
  });

  it('renames the current session in a locked legacy secondary workspace', async () => {
    connectionState.sessionId = 'b1';
    connectionState.workspaceCwd = '';
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render({ workspaceCwd: '/wsB' });

    const rename = rowActionButton(rows()[0]!, 'Rename');
    expect(rename.disabled).toBe(false);
    act(() => click(rename));
    const input = container!.querySelector(
      'input[aria-label="Rename: Beta"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed Beta'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();

    expect(workspaceActions.renameSession).toHaveBeenCalledWith('Renamed Beta');
  });

  it('does not rename a new current session from a stale editor', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [
      session('s1', { displayName: 'One' }),
      session('s2', { displayName: 'Two' }),
    ];
    render();
    const one = rows().find((row) => row.textContent?.includes('One'))!;
    act(() => click(rowActionButton(one, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: One"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed One'));

    connectionState.sessionId = 's2';
    rerender();
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();

    expect(workspaceActions.renameSession).not.toHaveBeenCalled();
  });

  it('renames an other-workspace session through the qualified client', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const beta = rows().find((tr) => tr.textContent?.includes('Beta'))!;
    act(() => click(rowActionButton(beta, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: Beta"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed Beta'));
    const form = input.closest('form')!;
    act(() =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    await flushAsync();
    const qualified = workspaceClient.workspaceByCwd.mock.results.find(
      (result) => result.value.updateSessionMetadata.mock.calls.length > 0,
    )!.value;
    expect(qualified.updateSessionMetadata).toHaveBeenCalledWith('b1', {
      displayName: 'Renamed Beta',
    });
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/wsB',
      'b1',
      'Renamed',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  it('binds a PR to the current session through its own actions', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    const url = 'https://github.com/QwenLM/qwen-code/pull/16865';
    act(() => setInputValue(input, url));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(workspaceActions.bindSessionPr).toHaveBeenCalledWith({
      number: 16865,
      url,
    });
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();
  });

  it('binds a PR number resolved through the workspace PR list', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    const prUrl = 'https://github.com/QwenLM/qwen-code/pull/16865';
    workspaceClient.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: otherWorkspaceSessions[cwd] ?? [],
      })),
      updateSessionMetadata: vi.fn(async () => ({})),
      workspaceGitHubPullRequests: vi.fn(async () => ({
        v: 1,
        workspaceCwd: cwd,
        available: true,
        pullRequests: [{ number: 16865, url: prUrl, title: 'feat' }],
      })),
    }));
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, '16865'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // Pin the workspaceCwd the panel handed the bind dialog: the bare-number
    // resolution fetches the PR list through that cwd, so routing the dialog
    // at the wrong workspace would be caught here.
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/w');
    expect(workspaceActions.bindSessionPr).toHaveBeenCalledWith({
      number: 16865,
      url: prUrl,
      state: 'open',
    });
  });

  it('binds a PR to an other-workspace session through the qualified client', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const beta = rows().find((tr) => tr.textContent?.includes('Beta'))!;
    act(() => click(rowActionButton(beta, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    const url = 'https://github.com/QwenLM/qwen-code/pull/42';
    act(() => setInputValue(input, url));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // Pin the cwd the qualified client was opened for, not just "the last
    // object": routing through the primary workspace must be caught.
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/wsB');
    const qualified = workspaceClient.workspaceByCwd.mock.results.find(
      (result) => result.value.updateSessionMetadata.mock.calls.length > 0,
    )!.value;
    expect(qualified.updateSessionMetadata).toHaveBeenCalledWith('b1', {
      pr: { number: 42, url },
    });
    expect(workspaceActions.bindSessionPr).not.toHaveBeenCalled();
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  it('binds a legacy primary session without a workspace cwd through the top-level client', async () => {
    connectionState.sessionId = 'current';
    connectionState.workspaceCwd = '';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '',
    };
    sessionsState.sessions = [
      session('legacy', { workspaceCwd: '', displayName: 'Legacy' }),
    ];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    const url = 'https://github.com/QwenLM/qwen-code/pull/7';
    act(() => setInputValue(input, url));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(workspaceClient.updateSessionMetadata).toHaveBeenCalledWith(
      'legacy',
      { pr: { number: 7, url } },
    );
    expect(workspaceActions.bindSessionPr).not.toHaveBeenCalled();
  });

  it('keeps the bind dialog open with an error when the bind fails', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceActions.bindSessionPr.mockRejectedValue(new Error('locked'));
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() =>
      setInputValue(input, 'https://github.com/QwenLM/qwen-code/pull/1'),
    );
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Bind PR failed',
    );
  });

  it('reports a late bind failure on the panel notice after the dialog is dismissed', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    let rejectBind!: (err: Error) => void;
    workspaceActions.bindSessionPr.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectBind = reject;
        }),
    );
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() =>
      setInputValue(input, 'https://github.com/QwenLM/qwen-code/pull/1'),
    );
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // Dismiss the dialog while the write is in flight.
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    act(() => click(cancel!));
    await flushAsync();
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();
    // The write now fails; with the dialog gone the panel notice is the only
    // report path (the settle-time else arm), so it must carry the error.
    await act(async () => {
      rejectBind(new Error('locked'));
    });
    await flushAsync();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Bind PR failed',
    );
  });

  it('hides Bind PR on a non-current card when metadata mutation is unavailable', async () => {
    connectionState.sessionId = 'someone-else';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('One'))!;
    expect(rowActionButton(row, 'Bind PR')).toBeNull();
  });

  it('refuses number resolution for a cwd-less legacy card', async () => {
    connectionState.sessionId = 'current';
    connectionState.workspaceCwd = '';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '',
    };
    sessionsState.sessions = [
      session('legacy', { workspaceCwd: '', displayName: 'Legacy' }),
    ];
    const prList = vi.fn(async () => ({
      v: 1,
      workspaceCwd: '',
      available: true,
      pullRequests: [],
    }));
    workspaceClient.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: otherWorkspaceSessions[cwd] ?? [],
      })),
      updateSessionMetadata: vi.fn(async () => ({})),
      workspaceGitHubPullRequests: prList,
    }));
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, '42'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // The card's own (empty) cwd is passed to the dialog, so it refuses the
    // lookup and asks for the URL instead of resolving against a workspace.
    expect(prList).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'full PR URL',
    );
  });

  it('does not close another card dialog when a bind completes late', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [
      session('s1', { displayName: 'One' }),
      session('s2', { displayName: 'Two' }),
    ];
    let resolveBind!: (value: { prs: never[] }) => void;
    workspaceActions.bindSessionPr.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBind = resolve;
        }),
    );
    render();
    await flushAsync();
    const one = rows().find((tr) => tr.textContent?.includes('One'))!;
    act(() => click(rowActionButton(one, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() =>
      setInputValue(input, 'https://github.com/QwenLM/qwen-code/pull/1'),
    );
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // Dismiss One's dialog while its bind is still in flight, then open Two's.
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    act(() => click(cancel!));
    await flushAsync();
    const two = rows().find((tr) => tr.textContent?.includes('Two'))!;
    act(() => click(rowActionButton(two, 'Bind PR')));
    await flushAsync();
    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    // One's bind now completes; it must not close Two's dialog.
    await act(async () => {
      resolveBind({ prs: [] });
    });
    await flushAsync();
    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
  });

  it('exports a session as an html download', async () => {
    connectionState.capabilities = {
      features: ['session_export'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Export conversation record')));
    await flushAsync();
    expect(workspaceActions.exportSession).toHaveBeenCalledWith('s1', 'html');
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(anchorClick).toHaveBeenCalled();
  });

  it('exports a trusted other-workspace session when supported', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_export'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const alpha = rows().find((row) => row.textContent?.includes('Alpha'))!;
    const beta = rows().find((row) => row.textContent?.includes('Beta'))!;
    expect(rowActionButton(alpha, 'Export conversation record').disabled).toBe(
      true,
    );
    const exportBeta = rowActionButton(beta, 'Export conversation record');
    expect(exportBeta.disabled).toBe(false);
    act(() => click(exportBeta));
    await flushAsync();
    const qualified = workspaceClient.workspaceByCwd.mock.results.at(-1)!.value;
    expect(qualified.exportSession).toHaveBeenCalledWith('b1', {
      format: 'html',
    });
  });

  it('surfaces an archive failure in the notice area', async () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceClient.archiveSessionsData.mockRejectedValueOnce(
      new Error('daemon busy'),
    );
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(container!.textContent).toContain('Failed to archive session');
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );

    workspaceClient.archiveSessionsData.mockResolvedValueOnce({
      archived: ['s1'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const retryConfirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(retryConfirm));
    await flushAsync();
    expect(container!.textContent).not.toContain('Failed to archive session');
  });

  it('surfaces a rename failure in the notice area', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceActions.renameSession.mockRejectedValue(new Error('locked'));
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: One"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed'));
    const form = input.closest('form')!;
    act(() =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    await flushAsync();
    expect(container!.textContent).toContain('Failed to rename session');
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    // The rejected name must not overwrite the catalog's cached display name.
    expect(sessionCatalogController.renamed).not.toHaveBeenCalled();
  });
});

describe('SessionOverviewPanel polling', () => {
  it('uses the polling interval advertised by the workspace daemon', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
    };
    workspaceCapabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      sessionLiveStatePollIntervalMs: 10_000,
      limits: { maxSessionLiveStateBatchWorkspaces: 100 },
    };
    render();
    expect(workspaceLiveStateOptions.enabled).toBe(true);
    expect(workspaceLiveStateOptions.pollIntervalMs).toBe(10_000);
    expect(workspaceLiveStateOptions.maxBatchWorkspaces).toBe(100);

    workspaceCapabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      sessionLiveStatePollIntervalMs: 10_000,
    };
    rerender();
    expect(workspaceLiveStateOptions.maxBatchWorkspaces).toBeUndefined();
  });

  it('keeps the old status-report details fresh', async () => {
    sessionsState.sessions = [session('s')];
    vi.useFakeTimers();
    try {
      render();
      statusReload.mockClear();
      await vi.advanceTimersByTimeAsync(3100);
      expect(statusReload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(7000);
      expect(statusReload).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('polls the session list on an interval when live-state is unavailable', async () => {
    sessionsState.sessions = [session('s')];
    vi.useFakeTimers();
    try {
      render();
      sessionsReload.mockClear();
      await vi.advanceTimersByTimeAsync(3100);
      expect(sessionsReload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips the catalog poll for a single-workspace live-state daemon', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s')];
    render();
    expect(scopedSessionsOptions.pollIntervalMs).toBeUndefined();
    expect(statusReportOptions).toEqual({ autoLoad: false, detail: 'full' });
  });

  it('does not poll full status when live-state is available', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s')];
    vi.useFakeTimers();
    try {
      render();
      statusReload.mockClear();
      await vi.advanceTimersByTimeAsync(20000);
      expect(statusReload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses sidebar-owned live state without starting a duplicate channel', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s')];
    render({ manageLiveState: false });
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    // When manageLiveState is false and no external retainer covers /w yet,
    // the panel falls back to catalog + status polling so it never freezes.
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
  });

  it('skips catalog and full-status polling when manageLiveState is false and the shared store covers all workspaces', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
        {
          id: 'live',
          cwd: '/conversations/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
    sessionsState.sessions = [session('s')];
    otherWorkspaceSessions['/wsB'] = [session('b1', { workspaceCwd: '/wsB' })];
    otherWorkspaceSessions['/conversations/live'] = [];
    const store = getSessionCatalogStore(
      workspaceClient as unknown as DaemonClient,
    );
    const releasePrimary = store.retainWorkspaceLiveState('/w');
    const releaseSecondary = store.retainWorkspaceLiveState('/wsB');
    vi.useFakeTimers();
    try {
      render({ manageLiveState: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(workspaceLiveStateOptions.enabled).toBe(false);
      expect(scopedSessionsOptions.pollIntervalMs).toBeUndefined();
      expect(statusReportOptions).toEqual({ autoLoad: false, detail: 'full' });

      statusReload.mockClear();
      workspaceClient.listWorkspaceSessionsPage.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000);
      });
      expect(statusReload).not.toHaveBeenCalled();
      // Only the uncovered live workspace keeps polling on the 3s fallback;
      // /wsB is covered by live-state so it emits zero catalog polls.
      const polledCwds =
        workspaceClient.listWorkspaceSessionsPage.mock.calls.map(
          (call) => call[0],
        );
      expect(polledCwds.length).toBeGreaterThan(0);
      expect(polledCwds.every((cwd) => cwd === '/conversations/live')).toBe(
        true,
      );

      // Manual refresh skips full-status when all non-live workspaces are covered.
      act(() => click(footerButton('Refresh')!));
      await act(async () => {
        await Promise.resolve();
      });
      expect(statusReload).not.toHaveBeenCalled();

      // When /wsB loses live-state coverage, fallback resumes cleanly.
      await act(async () => {
        releaseSecondary();
        await Promise.resolve();
      });
      expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
      workspaceClient.listWorkspaceSessionsPage.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(
        workspaceClient.listWorkspaceSessionsPage.mock.calls.map(
          (call) => call[0],
        ),
      ).toContain('/wsB');
    } finally {
      releasePrimary();
      releaseSecondary();
      store.dispose();
      vi.useRealTimers();
    }
  });

  it('suppresses first-frame full-status fallback when hostLiveStateWorkspaceCwds covers the workspace and restores fallback when withdrawn', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: true }],
    };
    sessionsState.sessions = [session('s')];
    render({
      manageLiveState: false,
      hostLiveStateWorkspaceCwds: ['/w'],
    });
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    expect(scopedSessionsOptions.pollIntervalMs).toBeUndefined();
    expect(statusReportOptions).toEqual({ autoLoad: false, detail: 'full' });

    // Host withdraws coverage with `undefined` (matching App.tsx when its poller disables).
    rerender({
      manageLiveState: false,
      hostLiveStateWorkspaceCwds: undefined,
    });
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
  });

  it('never arms a full-status load when the host declares gap coverage on the first commit', async () => {
    // Sidebar retains only /w; the overview also shows the gap workspace /wsB.
    // App computes the overview's pollable set itself, so the host prop already
    // covers /wsB on the panel's first commit — a report-only hand-off would
    // land after the passive effect armed the fetch.
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('s')];
    otherWorkspaceSessions['/wsB'] = [session('b1', { workspaceCwd: '/wsB' })];
    const store = getSessionCatalogStore(
      workspaceClient as unknown as DaemonClient,
    );
    const releasePrimary = store.retainWorkspaceLiveState('/w');
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    try {
      render({
        manageLiveState: false,
        onLiveStateWorkspaceCwdsChange,
        hostLiveStateWorkspaceCwds: ['/wsB'],
      });
      await flushAsync();
      expect(onLiveStateWorkspaceCwdsChange).toHaveBeenCalledWith([
        '/w',
        '/wsB',
      ]);
      expect(statusAutoLoadFetch).not.toHaveBeenCalled();
      expect(statusReportOptions).toEqual({ autoLoad: false, detail: 'full' });
    } finally {
      releasePrimary();
      store.dispose();
    }
  });

  it('arms the full-status load on the first commit for a genuinely uncovered workspace', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: false }],
    };
    sessionsState.sessions = [session('s')];
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ manageLiveState: false, onLiveStateWorkspaceCwdsChange });
    await flushAsync();
    // Coverage that no host declares must not be treated as covered.
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
    expect(statusAutoLoadFetch).toHaveBeenCalledTimes(1);
  });

  it('isolates hostLiveStateWorkspaceCwds per workspace without store retainers', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('s')];
    otherWorkspaceSessions['/wsB'] = [session('b1', { workspaceCwd: '/wsB' })];
    vi.useFakeTimers();
    try {
      // Partial host coverage: /w is covered, /wsB is uncovered and keeps polling.
      render({
        manageLiveState: false,
        hostLiveStateWorkspaceCwds: ['/w'],
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(scopedSessionsOptions.pollIntervalMs).toBeUndefined();
      expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });

      workspaceClient.listWorkspaceSessionsPage.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(
        workspaceClient.listWorkspaceSessionsPage.mock.calls.map(
          (call) => call[0],
        ),
      ).toEqual(['/wsB']);

      // Expanding host coverage to both workspaces (still zero store retainers)
      // stops both /wsB catalog polling (pinning shouldPollOtherWorkspace) and full-status.
      rerender({
        manageLiveState: false,
        hostLiveStateWorkspaceCwds: ['/w', '/wsB'],
      });
      expect(statusReportOptions).toEqual({ autoLoad: false, detail: 'full' });
      workspaceClient.listWorkspaceSessionsPage.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6200);
      });
      expect(workspaceClient.listWorkspaceSessionsPage).not.toHaveBeenCalled();
    } finally {
      getSessionCatalogStore(
        workspaceClient as unknown as DaemonClient,
      ).dispose();
      vi.useRealTimers();
    }
  });

  it('keeps its own catalog poll when it does not own the live-state channel', () => {
    // Sidebar enabled (manageLiveState=false) and the primary workspace is
    // not trusted: the sidebar's trusted-only channel cannot cover it, so the
    // panel must fall back to its own polling instead of freezing.
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: false }],
    };
    sessionsState.sessions = [session('s')];
    render({ manageLiveState: false });
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
  });

  it('keeps polling when live state cannot cover an untrusted primary', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: false }],
    };
    sessionsState.sessions = [session('s')];
    render();
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
  });

  it('keeps catalog fallback only for a Live workspace while adopting live-state for trusted ordinary workspaces', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        {
          id: 'live',
          cwd: '/conversations/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
    otherWorkspaceSessions['/conversations/live'] = [];
    vi.useFakeTimers();
    try {
      render();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(workspaceLiveStateOptions.enabled).toBe(true);
      expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/w']);
      expect(scopedSessionsOptions.pollIntervalMs).toBeUndefined();
      // daemon/status?detail=full excludes internal live runtimes, so /w being
      // covered means no full-status poll is needed.
      expect(statusReportOptions).toEqual({ autoLoad: false, detail: 'full' });

      workspaceClient.listWorkspaceSessionsPage.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(
        workspaceClient.listWorkspaceSessionsPage.mock.calls.map(
          (call) => call[0],
        ),
      ).toEqual(['/conversations/live']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('subscribes live state for every visible workspace', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    render();
    await flushAsync();
    expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/w', '/wsB']);
  });

  it('subscribes live state only for a locked workspace', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    render({ workspaceCwd: '/wsB' });
    expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/wsB']);
  });

  it('reports its displayed live-state workspace set and clears it on unmount (#16355)', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ onLiveStateWorkspaceCwdsChange });

    // All entries are pollable here, so the reported subset coincides with
    // what the panel would poll when it owns the channel.
    expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/w', '/wsB']);
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith([
      '/w',
      '/wsB',
    ]);

    act(() => root?.unmount());
    root = null;
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith([]);
  });

  it('reports live-state workspace set changes to the host poller', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: true }],
    };
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ onLiveStateWorkspaceCwdsChange });
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith(['/w']);

    connectionState.capabilities = {
      ...connectionState.capabilities,
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    rerender({ onLiveStateWorkspaceCwdsChange });
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith([
      '/w',
      '/wsB',
    ]);
  });

  it('adopts and reports the pollable subset when a live workspace shares the catalog (#16355)', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        {
          id: 'live',
          cwd: '/conversations/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ onLiveStateWorkspaceCwdsChange });

    expect(workspaceLiveStateOptions.enabled).toBe(true);
    expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/w', '/wsB']);
    expect(statusReportOptions).toEqual({ autoLoad: false, detail: 'full' });
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith([
      '/w',
      '/wsB',
    ]);
  });

  it('adopts live-state per workspace and isolates full-status fallback to uncovered workspaces', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: false },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
        { id: 'w2', cwd: 'relative/path', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('untrusted-s', {
        displayName: 'Untrusted',
        workspaceCwd: '/w',
      }),
    ];
    otherWorkspaceSessions['/wsB'] = [
      session('covered-s', {
        displayName: 'Covered',
        workspaceCwd: '/wsB',
      }),
    ];
    // Stale 10s full-status reports both active: it should apply to the
    // uncovered untrusted primary, but must NOT override live-state-covered /wsB.
    statusState = {
      report: {
        full: {
          sessions: [
            {
              sessionId: 'untrusted-s',
              workspaceCwd: '/w',
              hasActivePrompt: true,
              pendingPermissionCount: 0,
            } as DaemonStatusReportSession,
            {
              sessionId: 'covered-s',
              workspaceCwd: '/wsB',
              hasActivePrompt: true,
              pendingPermissionCount: 1,
            } as DaemonStatusReportSession,
          ],
        },
      },
    };
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ onLiveStateWorkspaceCwdsChange });
    await flushAsync();

    expect(workspaceLiveStateOptions.enabled).toBe(true);
    expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/wsB']);
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith(['/wsB']);
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });

    const untrustedRow = rows().find((tr) =>
      tr.textContent?.includes('Untrusted'),
    )!;
    const coveredRow = rows().find((tr) =>
      tr.textContent?.includes('Covered'),
    )!;
    expect(untrustedRow.textContent).toContain('Running');
    expect(coveredRow.textContent).toContain('Idle');
  });

  it('falls back to the catalog poll without live-state', () => {
    sessionsState.sessions = [session('s')];
    render();
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
  });

  it('skips polling while the tab is hidden', async () => {
    sessionsState.sessions = [session('s')];
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true,
    });
    vi.useFakeTimers();
    try {
      render();
      sessionsReload.mockClear();
      await vi.advanceTimersByTimeAsync(6200);
      expect(sessionsReload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => false,
      });
    }
  });

  it('does not overlap polls while one is still in flight', async () => {
    sessionsState.sessions = [session('s')];
    // A never-resolving reload keeps the in-flight guard set.
    sessionsReload.mockImplementation(() => new Promise<never>(() => {}));
    vi.useFakeTimers();
    try {
      render();
      sessionsReload.mockClear();
      await vi.advanceTimersByTimeAsync(9300); // three list ticks
      expect(sessionsReload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      sessionsReload.mockReset();
      sessionsReload.mockImplementation(async () => sessionsState.sessions);
    }
  });

  it('pauses and resumes other workspace and standalone list polls with the overview', async () => {
    connectionState.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a')];
    otherWorkspaceSessions['/wsB'] = [session('b1', { workspaceCwd: '/wsB' })];
    vi.useFakeTimers();
    try {
      render();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10); // settle the initial fan-out
      });
      workspaceClient.listWorkspaceSessionsPage.mockClear();
      workspaceClient.listWorkspaceSessionsPage.mockRejectedValueOnce(
        new Error('temporary list failure'),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100); // one list-poll tick
      });
      expect(workspaceClient.listWorkspaceSessionsPage).toHaveBeenCalledWith(
        '/wsB',
        expect.objectContaining({ archiveState: 'active' }),
      );
      expect(standaloneListPage).toHaveBeenCalled();
      rerender({ pollingPaused: true });
      workspaceClient.listWorkspaceSessionsPage.mockClear();
      standaloneListPage.mockClear();
      sessionsReload.mockClear();
      statusReload.mockClear();
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(31_000); // includes the error retry
      });
      expect(workspaceClient.listWorkspaceSessionsPage).not.toHaveBeenCalled();
      expect(standaloneListPage).not.toHaveBeenCalled();
      expect(sessionsReload).not.toHaveBeenCalled();
      expect(statusReload).not.toHaveBeenCalled();
      rerender({ pollingPaused: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(workspaceClient.listWorkspaceSessionsPage).toHaveBeenCalled();
      expect(standaloneListPage).toHaveBeenCalled();
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
      expect(statusReload).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SessionOverviewPanel standalone sessions', () => {
  function useStandaloneCapabilities(): void {
    connectionState.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaceCwd: '/w',
    };
  }

  // Production shape (wire-observed): the daemon advertises its internal
  // Conversations runtime as a trusted non-primary live workspace, and every
  // standalone card carries that cwd — so the capability gates pass and the
  // routing, not the gating, decides which client serves the action.
  function useConversationsRuntimeCapabilities(): void {
    connectionState.capabilities = {
      features: [
        'standalone_sessions_v1',
        'workspace_qualified_rest_core',
        'workspace_session_metadata',
        'workspace_session_export',
        'session_archive',
      ],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        {
          id: 'conv',
          cwd: '/conv',
          displayName: 'Conversations',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
  }

  it('does not request standalone sessions without the capability', async () => {
    render();
    await flushAsync();
    expect(standaloneListPage).not.toHaveBeenCalled();
  });

  it('keeps the standalone catalog hidden on a host-locked shell', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render({ workspaceCwd: '/w' });
    await flushAsync();
    expect(standaloneListPage).not.toHaveBeenCalled();
    // No standalone row is merged (only the empty-state row remains).
    expect(rowTitles()).not.toContain('Solo');
  });

  it('merges standalone sessions into the overview when advertised', async () => {
    useStandaloneCapabilities();
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    expect(standaloneListPage).toHaveBeenCalledWith({
      archiveState: 'active',
      pageSize: 50,
    });
    expect(rowTitles()).toEqual(['Solo', 'One']);
  });

  it('collects every standalone page before rendering', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'First',
            updatedAt: '2026-07-06T12:00:00.000Z',
          }),
        ],
        nextCursor: 'c1',
      },
      {
        sessions: [
          standaloneSession('st2', {
            displayName: 'Second',
            updatedAt: '2026-07-06T11:30:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    expect(standaloneListPage).toHaveBeenCalledTimes(2);
    expect(standaloneListPage).toHaveBeenLastCalledWith({
      archiveState: 'active',
      pageSize: 50,
      cursor: 'c1',
    });
    expect(rowTitles()).toEqual(['First', 'Second']);
  });

  it('deduplicates a standalone session a workspace already lists', async () => {
    useStandaloneCapabilities();
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    standalonePages = [
      {
        sessions: [
          standaloneSession('s1', {
            workspaceCwd: '/w',
            displayName: 'One',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    expect(rowTitles()).toEqual(['One']);
  });

  it('warns and keeps the overview when the standalone list fails', async () => {
    useStandaloneCapabilities();
    standaloneListPage.mockRejectedValue(new Error('offline'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      render();
      await flushAsync();
      expect(warn).toHaveBeenCalledWith(
        '[web-shell] overview standalone sessions list failed:',
        expect.any(Error),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('suppresses console warnings when standalone polling fails during a disconnect', async () => {
    useStandaloneCapabilities();
    standaloneListPage.mockRejectedValueOnce(new DaemonUnavailableError());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      render();
      await flushAsync();
      expect(warn).not.toHaveBeenCalled();

      // Also silence plain errors if availability flipped unavailable while the walk was in flight.
      let rejectMidFlight!: (err: Error) => void;
      standaloneListPage.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectMidFlight = reject;
          }),
      );
      let state: DaemonAvailabilityState = 'available';
      const availability = {
        getSnapshot: () => state,
        subscribe: () => () => undefined,
      } as unknown as DaemonAvailability;
      rerender({ availability });
      act(() => click(footerButton('Refresh')!));
      state = 'unavailable';
      rejectMidFlight(new Error('mid-flight disconnect'));
      await flushAsync();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('opens a standalone row with the standalone context', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(row.querySelectorAll('td')[2] as HTMLElement));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      'st1',
      '/standalone',
      { kind: 'standalone' },
    );
  });

  it('opens a standalone row from its title with the standalone context', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(titleTrigger(row)));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      'st1',
      '/standalone',
      { kind: 'standalone' },
    );
  });

  it('opens a workspace row without a standalone context', async () => {
    useStandaloneCapabilities();
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    await flushAsync();
    act(() => click(rows()[0]!.querySelectorAll('td')[2] as HTMLElement));
    expect(onOpenSession).toHaveBeenCalledWith('s1', '/w', undefined);
  });

  it('classifies standalone rows by catalog, not by an empty cwd', async () => {
    useStandaloneCapabilities();
    sessionsState.sessions = [
      session('e1', { displayName: 'Empty', workspaceCwd: '' }),
    ];
    render();
    await flushAsync();
    act(() => click(rows()[0]!.querySelectorAll('td')[2] as HTMLElement));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith('e1', '', undefined);
  });

  it('keeps the split and tab buttons disabled for a standalone selection', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render({ onOpenSplit: vi.fn() });
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowCheckbox(row)));
    expect(footerButton('Open in split')?.disabled).toBe(true);
    expect(footerButton('Open in new tab')?.disabled).toBe(true);
  });

  it('skips poll ticks while a standalone walk is still in flight', async () => {
    useStandaloneCapabilities();
    let resolveFirstPage!: (value: {
      sessions: DaemonStandaloneSessionSummary[];
    }) => void;
    const firstPage = new Promise<{
      sessions: DaemonStandaloneSessionSummary[];
    }>((resolve) => {
      resolveFirstPage = resolve;
    });
    standaloneListPage.mockImplementation(async () => firstPage);
    vi.useFakeTimers();
    try {
      render();
      // Advance past two 15s idle poll ticks while the initial walk is still
      // in flight: both ticks must be skipped instead of starting duplicates.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(standaloneListPage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(standaloneListPage).toHaveBeenCalledTimes(1);
      resolveFirstPage({
        sessions: [standaloneSession('st1', { displayName: 'Solo' })],
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(rowTitles()).toEqual(['Solo']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses 15s idle backoff for standalone polling, switches to 3s for active or waiting sessions, and decays back to 15s when idle', async () => {
    useStandaloneCapabilities();
    let active = false;
    let waitingPermission = false;
    let waitingQuestion = false;
    standaloneListPage.mockImplementation(async () => ({
      sessions: [
        standaloneSession('st1', {
          displayName: 'Solo',
          hasActivePrompt: active,
          isWaitingForPermission: waitingPermission,
          isWaitingForUserQuestion: waitingQuestion,
        }),
      ],
    }));
    vi.useFakeTimers();
    try {
      render();
      await act(async () => {
        await Promise.resolve();
      });
      expect(standaloneListPage).toHaveBeenCalledTimes(1);

      // Idle: no poll at 3s or 14s, polls once at 15s.
      await vi.advanceTimersByTimeAsync(14_000);
      expect(standaloneListPage).toHaveBeenCalledTimes(1);

      // Transition idle -> active (hasActivePrompt): next poll lands at 3s without refiring.
      active = true;
      await vi.advanceTimersByTimeAsync(1000);
      expect(standaloneListPage).toHaveBeenCalledTimes(2);
      await act(async () => {
        await Promise.resolve();
      });
      expect(standaloneListPage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2900);
      expect(standaloneListPage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(standaloneListPage).toHaveBeenCalledTimes(3);

      // Transition active -> idle: decays back to 15s idle cadence.
      active = false;
      await vi.advanceTimersByTimeAsync(3000);
      expect(standaloneListPage).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(14_000);
      expect(standaloneListPage).toHaveBeenCalledTimes(4);

      // Permission-waiting standalone session (hasActivePrompt=false) switches to 3s.
      waitingPermission = true;
      await vi.advanceTimersByTimeAsync(1000);
      expect(standaloneListPage).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(2900);
      expect(standaloneListPage).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(100);
      expect(standaloneListPage).toHaveBeenCalledTimes(6);

      // User-question-waiting standalone session (hasActivePrompt=false, permission=false) keeps 3s.
      waitingPermission = false;
      waitingQuestion = true;
      await vi.advanceTimersByTimeAsync(3000);
      expect(standaloneListPage).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(2900);
      expect(standaloneListPage).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(100);
      expect(standaloneListPage).toHaveBeenCalledTimes(8);

      // Clearing waitingQuestion decays back to 15s.
      waitingQuestion = false;
      await vi.advanceTimersByTimeAsync(3000);
      expect(standaloneListPage).toHaveBeenCalledTimes(9);
      await vi.advanceTimersByTimeAsync(14_000);
      expect(standaloneListPage).toHaveBeenCalledTimes(9);
      await vi.advanceTimersByTimeAsync(1000);
      expect(standaloneListPage).toHaveBeenCalledTimes(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses standalone polling while daemon is unavailable and refreshes on recovery and visibility return', async () => {
    useStandaloneCapabilities();
    standaloneListPage.mockImplementation(async () => ({
      sessions: [standaloneSession('st1', { displayName: 'Solo' })],
    }));
    let state: DaemonAvailabilityState = 'unavailable';
    const listeners = new Set<() => void>();
    const availability = {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as DaemonAvailability;
    const setAvailability = (next: DaemonAvailabilityState) => {
      state = next;
      for (const listener of listeners) listener();
    };
    let hidden = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    vi.useFakeTimers();
    try {
      render({ availability });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(standaloneListPage).not.toHaveBeenCalled();

      act(() => setAvailability('available'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(standaloneListPage).toHaveBeenCalledTimes(1);

      // Returning from a hidden tab triggers an immediate standalone refresh.
      hidden = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(standaloneListPage).toHaveBeenCalledTimes(1);

      hidden = false;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(standaloneListPage).toHaveBeenCalledTimes(2);

      // If the availability snapshot flips to unavailable before React re-renders,
      // the controller check inside reloadStandalone must still block the walk.
      state = 'unavailable';
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(standaloneListPage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => false,
      });
    }
  });

  it('drops a standalone walk superseded by a host lock', async () => {
    useStandaloneCapabilities();
    let resolvePage!: (value: {
      sessions: DaemonStandaloneSessionSummary[];
    }) => void;
    standaloneListPage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePage = resolve;
        }),
    );
    render();
    await flushAsync();
    expect(standaloneListPage).toHaveBeenCalledTimes(1);
    // The lock lands while the walk's page is still pending: the walk's
    // effect is gone, so its page must not repopulate the hidden catalog.
    rerender({ workspaceCwd: '/w' });
    await flushAsync();
    resolvePage({
      sessions: [standaloneSession('st1', { displayName: 'LeakedSolo' })],
    });
    await flushAsync();
    expect(rowTitles()).not.toContain('LeakedSolo');
  });

  it('routes standalone rename and export to the standalone client routes', async () => {
    useConversationsRuntimeCapabilities();
    // Page 1 feeds the initial walk; page 2 feeds the post-rename refresh.
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo Two',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowActionButton(row, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: Solo"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Solo Two'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(workspaceClient.renameStandaloneSession).toHaveBeenCalledWith(
      'st1',
      'Solo Two',
    );
    for (const call of workspaceClient.workspaceByCwd.mock.results) {
      expect(call.value.updateSessionMetadata).not.toHaveBeenCalled();
    }
    const row2 = rows().find((tr) => tr.textContent?.includes('Solo Two'))!;
    act(() => click(rowActionButton(row2, 'Export conversation record')));
    await flushAsync();
    expect(workspaceClient.exportStandaloneSession).toHaveBeenCalledWith(
      'st1',
      { format: 'html' },
    );
    for (const call of workspaceClient.workspaceByCwd.mock.results) {
      expect(call.value.exportSession).not.toHaveBeenCalled();
    }
    expect(anchorClick).toHaveBeenCalled();
  });

  it('does not offer Bind PR on a standalone card', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    // Rename is available on the standalone card, but Bind PR is not: the
    // standalone metadata route only accepts displayName.
    expect(rowActionButton(row, 'Rename')).not.toBeNull();
    expect(rowActionButton(row, 'Bind PR')).toBeNull();
  });

  it('routes standalone archive through the standalone client route', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
      { sessions: [] },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowActionButton(row, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.archiveStandaloneSessions).toHaveBeenCalledWith([
      'st1',
    ]);
    expect(catalog().isSessionArchived('st1')).toBe(true);
    expect(catalog().isSessionArchived('st1', '/conv')).toBe(false);
    expect(catalog().isSessionArchived('st1', '/w')).toBe(false);
    expect(workspaceClient.archiveSessionsData).not.toHaveBeenCalled();
    for (const call of workspaceClient.workspaceByCwd.mock.results) {
      expect(call.value.archiveSessionsData).not.toHaveBeenCalled();
    }
  });

  it('detaches the selected standalone session before archive succeeds', async () => {
    useConversationsRuntimeCapabilities();
    connectionState.sessionId = 'st1';
    connectionState.sessionContext = { kind: 'standalone' };
    connectionState.clientId = 'client-st1';
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
          }),
        ],
      },
      { sessions: [] },
    ];
    let detached = false;
    workspaceClient.detachSession.mockImplementation(
      async (id: string, clientId: string) => {
        expect(id).toBe('st1');
        expect(clientId).toBe('client-st1');
        detached = true;
      },
    );
    workspaceClient.archiveStandaloneSessions.mockImplementation(
      async (ids: string[]) => ({
        archived: detached ? ids : [],
        alreadyArchived: [],
        notFound: [],
        errors: detached
          ? []
          : [
              {
                sessionId: 'st1',
                code: 'session_busy',
                message: 'The standalone session is busy.',
              },
            ],
      }),
    );
    render({ onCurrentSessionRemoved });
    await flushAsync();

    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowActionButton(row, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    expect(confirm).not.toBeNull();
    act(() => click(confirm));

    await vi.waitFor(() => {
      expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      'st1',
      'client-st1',
    );
    expect(
      workspaceClient.detachSession.mock.invocationCallOrder[0],
    ).toBeLessThan(
      workspaceClient.archiveStandaloneSessions.mock.invocationCallOrder[0],
    );
  });

  it('does not detach a different session during standalone archive', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st2', {
            workspaceCwd: '/conv',
            displayName: 'Other idle session',
          }),
        ],
      },
      { sessions: [] },
    ];
    render({ onCurrentSessionRemoved });
    await flushAsync();

    const row = rows().find((tr) =>
      tr.textContent?.includes('Other idle session'),
    )!;
    act(() => click(rowActionButton(row, 'Archive')));
    act(() =>
      click(
        document.querySelector(
          '[data-slot="alert-dialog-action"]',
        ) as HTMLElement,
      ),
    );

    await vi.waitFor(() => {
      expect(workspaceClient.archiveStandaloneSessions).toHaveBeenCalledOnce();
    });
    expect(workspaceClient.archiveStandaloneSessions).toHaveBeenCalledWith([
      'st2',
    ]);
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();
    expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
  });

  it('routes standalone delete through the standalone client route', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
      { sessions: [] },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowActionButton(row, 'Delete')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteStandaloneSessions).toHaveBeenCalledWith([
      'st1',
    ]);
    expect(catalog().isSessionDeleted('st1')).toBe(true);
    expect(catalog().isSessionDeleted('st1', '/conv')).toBe(false);
    expect(catalog().isSessionDeleted('st1', '/w')).toBe(false);
    expect(workspaceClient.deleteSessionsData).not.toHaveBeenCalled();
    for (const call of workspaceClient.workspaceByCwd.mock.results) {
      expect(call.value.deleteSessionsData).not.toHaveBeenCalled();
    }
  });

  it.each(['per-session', 'request'] as const)(
    'retains workspace and standalone delete failures for %s failures',
    async (failure) => {
      useConversationsRuntimeCapabilities();
      sessionsState.sessions = [
        session('primary', { displayName: 'Workspace row' }),
      ];
      standaloneListPage.mockResolvedValue({
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Standalone one',
          }),
          standaloneSession('st2', {
            workspaceCwd: '/conv',
            displayName: 'Standalone two',
          }),
        ],
      });
      workspaceClient.deleteSessionsData.mockResolvedValueOnce({
        removed: [],
        notFound: [],
        errors: [{ sessionId: 'primary', error: 'workspace locked' }],
      });
      if (failure === 'request') {
        workspaceClient.deleteStandaloneSessions.mockRejectedValueOnce(
          new Error('solo unavailable'),
        );
      } else {
        workspaceClient.deleteStandaloneSessions.mockResolvedValueOnce({
          removed: [],
          notFound: [],
          errors: [
            { sessionId: 'st1', message: 'solo locked' },
            { sessionId: 'st2', message: 'solo busy' },
          ],
          fileCleanupPending: [],
        });
      }
      render();
      await flushAsync();
      expect(rows()).toHaveLength(3);
      act(() => click(selectAllCheckbox()));
      act(() => click(footerButton('Delete')!));
      act(() =>
        click(
          document.querySelector<HTMLElement>(
            '[data-slot="alert-dialog-action"]',
          )!,
        ),
      );
      await flushAsync();

      expect(
        workspaceClient.deleteSessionsData,
      ).toHaveBeenCalledExactlyOnceWith(['primary']);
      expect(
        workspaceClient.deleteStandaloneSessions,
      ).toHaveBeenCalledExactlyOnceWith(['st1', 'st2']);
      expect(container!.textContent).toContain(
        `Failed to delete session: workspace locked; ${
          failure === 'request' ? 'solo unavailable' : 'solo locked; solo busy'
        }`,
      );
      expect(rows()).toHaveLength(3);
    },
  );

  it('labels a standalone row "No workspace" instead of the internal root', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    const workspaceCell = row.querySelector(
      '[data-web-shell-session-workspace]',
    )!;
    expect(workspaceCell.textContent).toBe('No workspace');
    expect(workspaceCell.getAttribute('title')).toBe('No workspace');
    await act(async () => click(rowActionButton(row, 'Details for Solo')));
    const details = document.querySelector(
      '[role="dialog"][aria-label="Solo"]',
    ) as HTMLElement;
    expect(details).not.toBeNull();
    expect(details.textContent).toContain('No workspace');
    expect(details.innerHTML).not.toContain('/conv');
  });

  it('labels the Conversations runtime facet "No workspace" in the workspace filter', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const trigger = container!.querySelector(
      'button[aria-label^="Filter by workspace:"]',
    ) as HTMLElement;
    act(() => click(trigger));
    const filterPanel = document.querySelector(
      '[role="dialog"][aria-label="Filter by workspace"]',
    ) as HTMLElement;
    expect(filterPanel.textContent).toContain('No workspace');
    expect(filterPanel.textContent).not.toContain('Conversations');
  });

  it('renames the open standalone session through the standalone route', async () => {
    useConversationsRuntimeCapabilities();
    connectionState.sessionId = 'st1';
    connectionState.workspaceCwd = undefined;
    connectionState.sessionContext = { kind: 'standalone' };
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    expect(row.textContent).toContain('Current');
    act(() => click(rowActionButton(row, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: Solo"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Solo Two'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(workspaceClient.renameStandaloneSession).toHaveBeenCalledWith(
      'st1',
      'Solo Two',
    );
    expect(workspaceActions.renameSession).not.toHaveBeenCalled();
  });

  it.each([
    ['Archive', 'archiveStandaloneSessions'],
    ['Delete', 'deleteStandaloneSessions'],
  ] as const)(
    'splits standalone %s batches at the route limit of 100 ids',
    async (label, method) => {
      useConversationsRuntimeCapabilities();
      const many = Array.from({ length: 101 }, (_, index) =>
        standaloneSession(`st-${index}`, {
          workspaceCwd: '/conv',
          displayName: `Solo ${index}`,
        }),
      );
      standalonePages = [{ sessions: many }, { sessions: [] }];
      render();
      await flushAsync();
      act(() => click(selectAllCheckbox()));
      act(() => click(footerButton(label)!));
      const confirm = document.querySelector(
        '[data-slot="alert-dialog-action"]',
      ) as HTMLElement;
      act(() => click(confirm));
      await flushAsync();
      expect(workspaceClient[method]).toHaveBeenCalledTimes(2);
      expect(workspaceClient[method]).toHaveBeenNthCalledWith(
        1,
        many.slice(0, 100).map((item) => item.sessionId),
      );
      expect(workspaceClient[method]).toHaveBeenNthCalledWith(
        2,
        many.slice(100).map((item) => item.sessionId),
      );
    },
  );

  it('marks the open standalone session as current and clears it on delete', async () => {
    useConversationsRuntimeCapabilities();
    connectionState.sessionId = 'st1';
    connectionState.workspaceCwd = undefined;
    connectionState.sessionContext = { kind: 'standalone' };
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
      { sessions: [] },
    ];
    render({ onCurrentSessionRemoved });
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    expect(row.textContent).toContain('Current');
    act(() => click(rowActionButton(row, 'Delete')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteStandaloneSessions).toHaveBeenCalledWith([
      'st1',
    ]);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
  });
});

describe('worktree snapshot restore in the session overview', () => {
  const cwd = '/work/secondary';

  function present(cardCanRestore = true): void {
    onOpenSession.mockImplementation((_id, _cwd, _context, _client, options) =>
      options.onRestoreAccepted(),
    );
    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: [
        ...(connectionState.capabilities?.features ?? []),
        'session_worktree_restore_v1',
      ],
    };
    sessionsState = {
      sessions: [
        session('removed-session', {
          workspaceCwd: cwd,
          worktree: {
            slug: 'reclaimed',
            path: `${cwd}/.qwen/worktrees/reclaimed`,
            branch: '',
            worktreeRemoved: {
              archiveKey: 'removed-session.1.1.worktree-snapshot.tar.gz',
            },
            canRestore: cardCanRestore,
          },
        }),
      ],
      loading: false,
    };
    render({ workspaceCwd: cwd });
  }

  function restoreButton(): HTMLButtonElement {
    const button = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-restore-worktree]',
    );
    expect(button).not.toBeNull();
    return button!;
  }

  function restoredClient() {
    return {
      sessionId: 'removed-session',
      workspaceCwd: cwd,
      clientId: 'restore-client',
      state: { mode: 'replay-ready' },
      lastEventId: 27,
      eventEpoch: 'epoch-restore',
      replaySnapshot: {
        compactedReplay: [{ id: 1, v: 1, type: 'session_update', data: {} }],
        liveJournal: [{ id: 27, v: 1, type: 'session_update', data: {} }],
      },
      replaySnapshotComplete: true,
      historyHasMore: true,
      historyAnchorRecordId: 'anchor-restore-1',
      replayProjectionWatermark: 17,
      replayDegraded: true,
      restoredArtifacts: [],
      detach: vi.fn(async () => undefined),
    } as unknown as DaemonSessionClient & {
      detach: ReturnType<typeof vi.fn>;
    };
  }

  it.each(['row', 'title'] as const)(
    'hands a hydrated restore to an ordinary %s open after catalog reload',
    async (surface) => {
      let finishReload = () => {};
      sessionsReload.mockReturnValueOnce(
        new Promise((resolve) => {
          finishReload = () => resolve(sessionsState.sessions);
        }),
      );
      const restored = restoredClient();
      const restore =
        workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      present();
      const target =
        surface === 'title'
          ? titleTrigger(rows()[0]!)
          : rows()[0]!.querySelectorAll('td')[2]!;
      await act(async () => {
        click(target);
      });
      expect(restore).toHaveBeenCalledExactlyOnceWith('removed-session', {
        workspaceCwd: cwd,
      });
      expect(sessionsReload).toHaveBeenCalledOnce();
      expect(onOpenSession).not.toHaveBeenCalled();
      await act(async () => {
        finishReload();
      });
      await vi.waitFor(() =>
        expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
          'removed-session',
          cwd,
          undefined,
          restored,
          { onRestoreAccepted: expect.any(Function) },
        ),
      );
      expect(restored.detach).not.toHaveBeenCalled();
    },
  );

  it('detaches its restored client when the catalog reload fails', async () => {
    sessionsReload.mockRejectedValueOnce(new Error('catalog unavailable'));
    const restored = restoredClient();
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    present();

    await act(async () => {
      click(rows()[0]!.querySelectorAll('td')[2]!);
    });

    await vi.waitFor(() =>
      expect(container!.textContent).toContain(
        'Snapshot restored, but the session did not open. Refresh the session list and open it again.',
      ),
    );
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('detaches a restored client instead of opening after the panel unmounts', async () => {
    let finishReload = () => {};
    sessionsReload.mockReturnValueOnce(
      new Promise((resolve) => {
        finishReload = () => resolve(sessionsState.sessions);
      }),
    );
    const restored = restoredClient();
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    present();

    await act(async () => {
      click(rows()[0]!.querySelectorAll('td')[2]!);
    });
    expect(sessionsReload).toHaveBeenCalledOnce();
    act(() => root?.unmount());
    root = null;
    await act(async () => finishReload());

    await vi.waitFor(() => expect(restored.detach).toHaveBeenCalledOnce());
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('does not ordinary-open a removed session whose snapshot is unavailable', () => {
    workspaceClient.workspaceByCwd.mockClear();
    present(false);
    act(() => click(rows()[0]!.querySelectorAll('td')[2]!));
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
      'Snapshot is unavailable for this workspace',
    );
    expect(workspaceClient.workspaceByCwd).not.toHaveBeenCalled();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('disables duplicate clicks while pending and opens the owning session after reload', async () => {
    const restored = restoredClient();
    let finish: () => void = () => {};
    const pending = new Promise<DaemonSessionClient>((resolve) => {
      finish = () => resolve(restored);
    });
    const restore =
      workspaceActions.restoreWorktreeSession.mockReturnValueOnce(pending);
    present();
    const button = restoreButton();
    expect(button.disabled).toBe(false);
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      container!.querySelectorAll('[data-web-shell-session-restore-worktree]'),
    ).toHaveLength(1);
    expect(restore).toHaveBeenCalledOnce();
    expect(restoreButton().disabled).toBe(true);
    expect(restoreButton().getAttribute('aria-busy')).toBe('true');
    expect(container!.textContent).toContain('Restoring…');
    await act(async () => {
      restoreButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(restore).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledWith('removed-session', {
      workspaceCwd: cwd,
    });
    expect(onOpenSession).not.toHaveBeenCalled();

    await act(async () => {
      finish();
      await pending;
    });
    await vi.waitFor(() =>
      expect(onOpenSession).toHaveBeenCalledWith(
        'removed-session',
        cwd,
        undefined,
        restored,
        { onRestoreAccepted: expect.any(Function) },
      ),
    );
    expect(restored.detach).not.toHaveBeenCalled();
    expect(sessionsReload).toHaveBeenCalled();
    expect(restoreButton().disabled).toBe(false);
  });

  it('does not present an unrelated export as worktree restoration', async () => {
    connectionState.sessionId = 'removed-session';
    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: [
        ...(connectionState.capabilities?.features ?? []),
        'session_export',
      ],
    };
    connectionState.capabilities.workspaces = [
      { id: 'primary', cwd: '/w', primary: true, trusted: true },
      { id: 'secondary', cwd, primary: false, trusted: true },
    ];
    connectionState.capabilities.features?.push('workspace_session_export');
    workspaceClient.workspaceByCwd.mockReturnValue({
      exportSession: workspaceActions.exportSession,
      listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
    });
    const exportResult = {
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html' as const,
    };
    let finish: () => void = () => {};
    const pending = new Promise<typeof exportResult>((resolve) => {
      finish = () => resolve(exportResult);
    });
    workspaceActions.exportSession.mockReturnValueOnce(pending);
    present();

    await act(async () => {
      rowActionButton(rows()[0]!, 'Export conversation record').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });

    expect(workspaceActions.exportSession).toHaveBeenCalledOnce();
    expect(restoreButton().disabled).toBe(true);
    expect(restoreButton().getAttribute('aria-busy')).toBeNull();
    expect(restoreButton().textContent).not.toContain('Restoring…');
    await act(async () => {
      finish();
      await pending;
    });
    await vi.waitFor(() => expect(restoreButton().disabled).toBe(false));
  });

  it('shows failure without claiming the session opened, and releases busy state', async () => {
    workspaceActions.restoreWorktreeSession.mockRejectedValueOnce(
      new Error('damaged snapshot'),
    );
    present();
    const button = restoreButton();
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(container!.textContent).toContain(
        'Could not confirm snapshot restoration. Check the connection and refresh the session list before retrying.',
      ),
    );
    expect(onOpenSession).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
  });

  it('keeps an unavailable archive disabled instead of issuing a request', async () => {
    workspaceClient.workspaceByCwd.mockClear();
    present(false);
    const button = restoreButton();
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-label')).toBe(
      'Snapshot is unavailable for this workspace',
    );
    act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(workspaceClient.workspaceByCwd).not.toHaveBeenCalled();
  });

  it('does not enable restore without the daemon capability or without a removed state', async () => {
    present();
    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: (connectionState.capabilities?.features ?? []).filter(
        (feature) => feature !== 'session_worktree_restore_v1',
      ),
    };
    rerender({ manageLiveState: true });
    const button = restoreButton();
    expect(button.disabled).toBe(true);

    sessionsState = {
      sessions: [
        session('healthy-session', {
          workspaceCwd: cwd,
          worktree: {
            slug: 'healthy',
            path: `${cwd}/.qwen/worktrees/healthy`,
            branch: '',
          },
        }),
      ],
      loading: false,
    };
    rerender();
    expect(
      container!.querySelector('[data-web-shell-session-restore-worktree]'),
    ).toBeNull();
  });
});

describe('SessionOverviewPanel PR refresh in session details', () => {
  it('refreshes open GitHub PRs for trusted primary and secondary sessions and withholds standalone, untrusted, and legacy daemons', async () => {
    const refreshPrimary = vi.fn(async () => ({
      number: 11,
      url: 'https://github.com/o/r/pull/11',
      state: 'open' as const,
    }));
    const refreshSecondary = vi.fn(async () => ({
      number: 22,
      url: 'https://github.com/o/r/pull/22',
      state: 'open' as const,
    }));
    const originalByCwd =
      workspaceClient.workspaceByCwd.getMockImplementation()!;
    workspaceClient.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...originalByCwd(cwd),
      refreshSessionPr: cwd === '/wsB' ? refreshSecondary : refreshPrimary,
    }));

    connectionState.capabilities = {
      features: [
        'session_archive',
        'workspace_qualified_rest_core',
        'session_pr_refresh',
        'standalone_sessions_v1',
      ],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w-p', cwd: '/w', primary: true, trusted: true },
        { id: 'w-b', cwd: '/wsB', primary: false, trusted: true },
        { id: 'w-u', cwd: '/wsUntrusted', primary: false, trusted: false },
      ],
    };
    sessionsState.sessions = [
      session('s-primary', {
        displayName: 'Primary PR',
        workspaceCwd: '/w',
        prs: [
          {
            number: 11,
            url: 'https://github.com/o/r/pull/11',
            state: 'open',
          },
        ],
      }),
      session('s-untrusted', {
        displayName: 'Untrusted PR',
        workspaceCwd: '/wsUntrusted',
        prs: [
          {
            number: 33,
            url: 'https://github.com/o/r/pull/33',
            state: 'open',
          },
        ],
      }),
    ];
    otherWorkspaceSessions = {
      '/wsB': [
        session('s-secondary', {
          displayName: 'Secondary PR',
          workspaceCwd: '/wsB',
          prs: [
            {
              number: 22,
              url: 'https://github.com/o/r/pull/22',
              state: 'open',
            },
          ],
        }),
      ],
    };
    standalonePages = [
      {
        sessions: [
          standaloneSession('s-standalone', {
            displayName: 'Standalone PR',
            prs: [
              {
                number: 44,
                url: 'https://github.com/o/r/pull/44',
                state: 'open',
              },
            ],
          }),
        ],
      },
    ];

    render({ includeOtherWorkspaces: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const rowByLabel = (label: string) =>
      rows().find((row) => row.textContent?.includes(label))!;

    // Trusted primary session refreshes via /w and reconciles primary catalog.
    sessionsReload.mockClear();
    sessionCatalogController.refreshWorkspace.mockClear();
    await act(async () =>
      click(
        rowActionButton(rowByLabel('Primary PR'), 'Details for Primary PR'),
      ),
    );
    const primaryBtn = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-refresh]',
    );
    expect(primaryBtn).not.toBeNull();
    await act(async () => {
      click(primaryBtn!);
      await Promise.resolve();
    });
    expect(refreshPrimary).toHaveBeenCalledWith('s-primary', 11);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(sessionsReload).toHaveBeenCalled();

    // Trusted secondary session refreshes via /wsB and reconciles /wsB.
    sessionCatalogController.refreshWorkspace.mockClear();
    await act(async () =>
      click(
        rowActionButton(rowByLabel('Secondary PR'), 'Details for Secondary PR'),
      ),
    );
    const secondaryBtn = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-refresh]',
    );
    expect(secondaryBtn).not.toBeNull();
    await act(async () => {
      click(secondaryBtn!);
      await Promise.resolve();
    });
    expect(refreshSecondary).toHaveBeenCalledWith('s-secondary', 22);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );

    // Untrusted workspace withholds refresh.
    await act(async () =>
      click(
        rowActionButton(rowByLabel('Untrusted PR'), 'Details for Untrusted PR'),
      ),
    );
    expect(
      document.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();

    // Standalone session withholds refresh.
    await act(async () =>
      click(
        rowActionButton(
          rowByLabel('Standalone PR'),
          'Details for Standalone PR',
        ),
      ),
    );
    expect(
      document.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();

    // Older daemon advertising workspace_qualified_rest_core without
    // session_pr_refresh withholds refresh.
    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: [
        'session_archive',
        'workspace_qualified_rest_core',
        'standalone_sessions_v1',
      ],
    };
    rerender({ includeOtherWorkspaces: true });
    await act(async () =>
      click(
        rowActionButton(rowByLabel('Primary PR'), 'Details for Primary PR'),
      ),
    );
    expect(
      document.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();
  });
});
