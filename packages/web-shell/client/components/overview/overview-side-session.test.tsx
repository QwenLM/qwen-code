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
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  OVERVIEW_SIDE_PANEL_STORAGE_KEY,
  OVERVIEW_SPLIT_RATIO_STORAGE_KEY,
} from './overview-side-session-model';
import type { OverviewSideSessionHost } from './overview-side-session-types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let mockContainerWidth = 1280;
const resizeCallbacks = new Set<() => void>();

class MockResizeObserver {
  private readonly callback: ResizeObserverCallback;
  private readonly listener: () => void;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    this.listener = () => {
      this.callback([], this as unknown as ResizeObserver);
    };
    resizeCallbacks.add(this.listener);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    resizeCallbacks.delete(this.listener);
  }
}

globalThis.ResizeObserver =
  MockResizeObserver as unknown as typeof ResizeObserver;

let connectionState: {
  sessionId?: string;
  status: 'connected' | 'disconnected' | 'connecting';
  loadingTranscript?: boolean;
  catchingUp?: boolean;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};
let standaloneSessions: DaemonStandaloneSessionSummary[];

interface ProviderMountRecord {
  sessionId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
  clientId?: string;
  historyPageSize?: number;
  subagentTranscriptMode?: 'full' | 'summary';
  maxBlocks?: number;
  suppressOwnUserEcho?: boolean;
  autoConnect?: boolean;
  restartEventStreamOnPrompt?: boolean;
}

const activeProviders = new Map<string, ProviderMountRecord>();
const mountedProviderHistory: ProviderMountRecord[] = [];
const unmountedSessionIds: string[] = [];
let mockNestedSessionStatus: 'connected' | 'disconnected' = 'connected';
let mockNestedSessionArchived = false;
let mockApprovalAutofocus = false;
const suspendSseCalls: boolean[] = [];

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));

let workspaceActions: {
  deleteSession: ReturnType<typeof vi.fn>;
  archiveSession: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  bindSessionPr: ReturnType<typeof vi.fn>;
  exportSession: ReturnType<typeof vi.fn>;
  restoreWorktreeSession: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  releaseSession: ReturnType<typeof vi.fn>;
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
  sessionContext: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  closeSession: ReturnType<typeof vi.fn>;
};

const emptyStatusReport = { full: { sessions: [] } };
const NestedSessionCtx = React.createContext<{
  sessionId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
}>({});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({
    sessionId,
    workspaceCwd,
    sessionContext,
    clientId,
    historyPageSize,
    subagentTranscriptMode,
    maxBlocks,
    suppressOwnUserEcho,
    autoConnect,
    restartEventStreamOnPrompt,
    children,
  }: {
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: DaemonProductSessionContext;
    clientId?: string;
    historyPageSize?: number;
    subagentTranscriptMode?: 'full' | 'summary';
    maxBlocks?: number;
    suppressOwnUserEcho?: boolean;
    autoConnect?: boolean;
    restartEventStreamOnPrompt?: boolean;
    children?: React.ReactNode;
  }) => {
    React.useEffect(() => {
      const record: ProviderMountRecord = {
        sessionId,
        workspaceCwd,
        sessionContext,
        clientId,
        historyPageSize,
        subagentTranscriptMode,
        maxBlocks,
        suppressOwnUserEcho,
        autoConnect,
        restartEventStreamOnPrompt,
      };
      mountedProviderHistory.push(record);
      const key = `${clientId ?? ''}:${sessionId ?? ''}`;
      activeProviders.set(key, record);
      return () => {
        activeProviders.delete(key);
        if (sessionId) unmountedSessionIds.push(sessionId);
      };
    }, [
      autoConnect,
      clientId,
      historyPageSize,
      maxBlocks,
      restartEventStreamOnPrompt,
      sessionContext,
      sessionId,
      subagentTranscriptMode,
      suppressOwnUserEcho,
      workspaceCwd,
    ]);

    return React.createElement(
      NestedSessionCtx.Provider,
      { value: { sessionId, workspaceCwd, sessionContext } },
      children,
    );
  },
  useSession: () => {
    const nested = React.useContext(NestedSessionCtx);
    return {
      connection: {
        status: mockNestedSessionArchived
          ? 'disconnected'
          : mockNestedSessionStatus,
        sessionId: mockNestedSessionArchived ? undefined : nested.sessionId,
        sessionArchived: mockNestedSessionArchived,
        workspaceCwd: nested.workspaceCwd,
        sessionContext: nested.sessionContext,
      },
    };
  },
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

vi.mock('../../daemon/session/session-event-stream.js', () => ({
  useSuspendDaemonSessionEventStream: (suspended: boolean) => {
    suspendSseCalls.push(suspended);
  },
}));

vi.mock('../ChatPane', () => ({
  ChatPane: ({
    sessionId,
    title,
    embedded,
    reportCatalogTurnCompletion,
  }: {
    sessionId?: string;
    title?: string;
    embedded?: boolean;
    reportCatalogTurnCompletion?: boolean;
  }) => {
    // Mirror ChatEditor, which focuses its composer when ChatPane mounts.
    const inputRef = React.useRef<HTMLInputElement | null>(null);
    const approvalRef = React.useRef<HTMLInputElement | null>(null);
    React.useEffect(() => {
      inputRef.current?.focus();
    }, []);
    React.useEffect(() => {
      if (mockApprovalAutofocus) approvalRef.current?.focus();
    }, []);
    return React.createElement(
      'div',
      {
        'data-testid': 'mock-side-chat-pane',
        'data-session-id': sessionId,
        'data-embedded': String(Boolean(embedded)),
        'data-report-catalog': String(Boolean(reportCatalogTurnCompletion)),
      },
      React.createElement('span', null, `ChatPane:${title ?? sessionId}`),
      React.createElement('input', {
        ref: inputRef,
        'data-composer': '',
        'data-testid': 'mock-composer-input',
        'aria-label': 'Composer input',
      }),
      mockApprovalAutofocus
        ? React.createElement(
            'div',
            { 'data-web-shell-ask-panel': '' },
            React.createElement('input', {
              ref: approvalRef,
              'data-testid': 'mock-approval-input',
              'aria-label': 'Approval input',
            }),
          )
        : null,
    );
  },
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
    displayName: `Standalone ${id}`,
    ...extra,
  };
}

describe('SessionOverviewPanel side-by-side interactive session pane', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let onOpenSession: ReturnType<typeof vi.fn>;
  let windowOpenSpy: ReturnType<typeof vi.spyOn>;
  let rectSpy: ReturnType<typeof vi.spyOn>;

  const defaultHost: OverviewSideSessionHost = {
    onError: vi.fn(),
    onSlashCommand: vi.fn(),
  };

  beforeEach(() => {
    window.localStorage.clear();
    mockContainerWidth = 1280;
    mockNestedSessionStatus = 'connected';
    mockNestedSessionArchived = false;
    mockApprovalAutofocus = false;
    activeProviders.clear();
    mountedProviderHistory.length = 0;
    unmountedSessionIds.length = 0;
    suspendSseCalls.length = 0;
    onOpenSession = vi.fn();

    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-web-shell-overview-split')) {
          return {
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: mockContainerWidth,
            bottom: 800,
            width: mockContainerWidth,
            height: 800,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 600,
          bottom: 40,
          width: 600,
          height: 40,
          toJSON: () => ({}),
        } as DOMRect;
      });

    windowOpenSpy = vi
      .spyOn(window, 'open')
      .mockImplementation(
        () => ({ opener: null, focus: vi.fn() }) as unknown as Window,
      );

    connectionState = {
      sessionId: 's-current',
      status: 'connected',
      loadingTranscript: false,
      catchingUp: false,
      workspaceCwd: '/ws-primary',
      capabilities: {
        features: [
          'session_archive',
          'workspace_session_metadata',
          STANDALONE_SESSIONS_CAPABILITY,
        ],
        workspaces: [
          {
            cwd: '/ws-primary',
            label: 'Primary Repo',
            primary: true,
            trusted: true,
          },
          {
            cwd: '/ws-secondary',
            label: 'Secondary Repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    sessionsState = {
      sessions: [
        makeSession('s-approve', {
          displayName: 'Approve work',
          hasActivePrompt: true,
          isWaitingForPermission: true,
          updatedAt: '2026-12-14T10:03:00.000Z',
          branch: { name: 'feat/approve', baseBranch: 'main' },
        }),
        makeSession('s-current', {
          displayName: 'Active main session',
          hasActivePrompt: false,
          updatedAt: '2026-12-14T10:02:00.000Z',
          branch: { name: 'main', baseBranch: 'main' },
        }),
        makeSession('s-voice', {
          displayName: 'Live call',
          sourceType: 'qwen-live',
          updatedAt: '2026-12-14T10:01:00.000Z',
        }),
        makeSession('s-idle', {
          displayName: 'Idle review',
          hasActivePrompt: false,
          updatedAt: '2026-12-14T10:00:00.000Z',
        }),
      ],
      loading: false,
    };
    standaloneSessions = [];

    workspaceActions = {
      deleteSession: vi.fn(async () => {}),
      archiveSession: vi.fn(async () => {}),
      renameSession: vi.fn(async () => {}),
      bindSessionPr: vi.fn(async () => {}),
      exportSession: vi.fn(async () => ({
        filename: 'a.html',
        mimeType: 'text/html',
        content: '',
      })),
      restoreWorktreeSession: vi.fn(),
      cancel: vi.fn(async () => {}),
      releaseSession: vi.fn(async () => {}),
    };
    workspaceClient = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [],
        hasMore: false,
      })),
      workspaceByCwd: vi.fn(() => workspaceClient),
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
      listStandaloneSessionsPage: vi.fn(async () => ({
        sessions: standaloneSessions,
        hasMore: false,
      })),
      renameStandaloneSession: vi.fn(async () => {}),
      exportStandaloneSession: vi.fn(async () => ({
        filename: 's.html',
        mimeType: 'text/html',
        content: '',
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
        fileCleanupPending: [],
        errors: [],
      })),
      detachSession: vi.fn(async () => {}),
      updateSessionMetadata: vi.fn(async () => ({})),
      sessionContext: vi.fn(async () => {
        throw new Error('unexpected model probe');
      }),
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
    rectSpy.mockRestore();
    windowOpenSpy.mockRestore();
    vi.clearAllMocks();
  });

  async function renderPanel(options?: {
    host?: OverviewSideSessionHost | undefined;
    language?: WebShellLanguage;
    workspaceCwd?: string;
    portalRoot?: HTMLElement | null;
  }) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    const host = options && 'host' in options ? options.host : defaultHost;
    await act(async () => {
      root!.render(
        React.createElement(
          I18nProvider,
          { language: options?.language ?? 'en' },
          React.createElement(
            WebShellPortalRootContext.Provider,
            { value: options?.portalRoot ?? null },
            React.createElement(SessionOverviewPanel, {
              onOpenSession,
              includeOtherWorkspaces: false,
              workspaceCwd: options?.workspaceCwd,
              manageLiveState: false,
              sideSessionHost: host,
            }),
          ),
        ),
      );
      await Promise.resolve();
    });
  }

  function click(element: Element) {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }

  function titleButton(label: string): HTMLButtonElement {
    const match = Array.from(
      container!.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-session-title]',
      ),
    ).find((button) => button.textContent === label);
    if (!match) throw new Error(`Title button "${label}" not found`);
    return match;
  }

  it('opens clicked sessions in the side pane by default, switches into compact columns, and preserves search/filter state', async () => {
    await renderPanel();

    // Resting state renders all 5 columns and shows the enabled Side panel toggle.
    expect(container!.querySelectorAll('th').length).toBe(5);
    expect(container!.querySelectorAll('th')[1].className).toContain(
      'after:w-[30px]',
    );
    const toggle = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-toggle]',
    );
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');

    // Apply a search filter before opening the side pane.
    const search = container!.querySelector<HTMLInputElement>(
      'input[aria-label="Search title, branch, PR or ID…"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(search, 'Approve');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container!.querySelectorAll('[data-web-shell-session-title]').length,
    ).toBe(1);

    act(() => click(titleButton('Approve work')));
    expect(onOpenSession).not.toHaveBeenCalled();

    const sidePane = container!.querySelector(
      '[data-web-shell-overview-side-pane]',
    );
    expect(sidePane).not.toBeNull();
    expect(sidePane?.getAttribute('data-web-shell-overview-side-mode')).toBe(
      'split',
    );
    expect(
      container!.querySelector('[data-web-shell-overview-side-title]')
        ?.textContent,
    ).toBe('Approve work');
    expect(
      container!
        .querySelector('[data-testid="mock-side-chat-pane"]')
        ?.getAttribute('data-embedded'),
    ).toBe('true');
    expect(
      container!
        .querySelector('[data-testid="mock-side-chat-pane"]')
        ?.getAttribute('data-report-catalog'),
    ).toBe('true');

    // Compact queue hides status, updatedAt, and actions columns (only select + title remain).
    expect(
      container!.querySelector('[data-web-shell-overview-compact="true"]'),
    ).not.toBeNull();
    expect(container!.querySelectorAll('th').length).toBe(2);
    // Compact mode hides the right edge column, so the title header must drop
    // its trailing shadow spacer (it would add 30px of horizontal scroll).
    expect(container!.querySelectorAll('th')[1].className).not.toContain(
      'after:w-[30px]',
    );
    expect(titleButton('Approve work').getAttribute('aria-current')).toBe(
      'true',
    );
    // Search input value survived opening the side pane.
    expect(
      container!.querySelector<HTMLInputElement>(
        'input[aria-label="Search title, branch, PR or ID…"]',
      )?.value,
    ).toBe('Approve');

    // Closing restores all 5 columns while keeping the search filter intact.
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-close]')!),
    );
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).toBeNull();
    expect(container!.querySelectorAll('th').length).toBe(5);
    expect(container!.querySelectorAll('th')[1].className).toContain(
      'after:w-[30px]',
    );
    expect(
      container!.querySelector<HTMLInputElement>(
        'input[aria-label="Search title, branch, PR or ID…"]',
      )?.value,
    ).toBe('Approve');
  });

  it('shows stack context and navigates between stack members in the side pane', async () => {
    sessionsState.sessions = [
      makeSession('stack-base', {
        displayName: 'Stack Base',
        updatedAt: '2026-12-14T10:03:00.000Z',
        prs: [
          {
            number: 701,
            url: 'https://github.com/QwenLM/qwen-code/pull/701',
            state: 'open',
            headRefName: 'feat/stack-base',
            baseRefName: 'main',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
      makeSession('stack-mid', {
        displayName: 'Stack Mid',
        updatedAt: '2026-12-14T10:02:00.000Z',
        prs: [
          {
            number: 702,
            url: 'https://github.com/QwenLM/qwen-code/pull/702',
            state: 'open',
            headRefName: 'feat/stack-mid',
            baseRefName: 'feat/stack-base',
          },
        ],
      }),
      makeSession('stack-top', {
        displayName: 'Stack Top',
        updatedAt: '2026-12-14T10:01:00.000Z',
        prs: [
          {
            number: 703,
            url: 'https://github.com/QwenLM/qwen-code/pull/703',
            state: 'open',
            headRefName: 'feat/stack-top',
            baseRefName: 'feat/stack-mid',
          },
        ],
      }),
    ];

    await renderPanel();
    act(() => click(titleButton('Stack Mid')));
    const sidePane = () =>
      container!.querySelector<HTMLElement>(
        '[data-web-shell-overview-side-pane]',
      );
    const stackBar = () =>
      sidePane()!.querySelector<HTMLElement>(
        '[data-web-shell-overview-side-stack]',
      );
    expect(
      sidePane()?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('stack-mid');
    expect(
      stackBar()?.getAttribute('data-web-shell-overview-side-stack-position'),
    ).toBe('2/3');
    expect(
      stackBar()?.querySelector('[data-web-shell-overview-side-stack-current]')
        ?.textContent,
    ).toBe('#702 (current)');
    expect(
      stackBar()?.querySelector(
        '[data-web-shell-overview-side-waiting-upstream="1"]',
      )?.textContent,
    ).toContain('Waiting upstream');

    const baseButton = stackBar()!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-stack-member="1"]',
    )!;
    expect(baseButton.tagName).toBe('BUTTON');
    act(() => click(baseButton));
    expect(
      sidePane()?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('stack-base');
    expect(
      stackBar()?.getAttribute('data-web-shell-overview-side-stack-position'),
    ).toBe('1/3');
    const current = stackBar()!
      .querySelector('[data-web-shell-overview-side-stack-current]')!
      .cloneNode(true) as HTMLElement;
    current.querySelector('.sr-only')?.remove();
    expect(current.textContent).toBe('#701 (current)');
    expect(
      stackBar()?.querySelector(
        '[data-web-shell-overview-side-downstream-impact="2"]',
      )?.textContent,
    ).toContain('2 downstream');

    const topButton = stackBar()!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-stack-member="3"]',
    )!;
    act(() => click(topButton));
    expect(
      sidePane()?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('stack-top');
  });

  it('hands focus from the autofocusing composer to the pane so Escape and Alt+Arrow work immediately', async () => {
    await renderPanel();
    const sidePane = () =>
      container!.querySelector<HTMLElement>(
        '[data-web-shell-overview-side-pane]',
      );

    act(() => click(titleButton('Approve work')));
    expect(sidePane()).not.toBeNull();
    expect(document.activeElement).toBe(sidePane());

    // Escape works without first clicking the pane header.
    act(() => {
      sidePane()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(sidePane()).toBeNull();

    // Reopening hands focus back after the composer autofocuses, so
    // Alt+ArrowDown navigates immediately and focus follows the new session.
    act(() => click(titleButton('Approve work')));
    expect(document.activeElement).toBe(sidePane());
    act(() => {
      sidePane()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      sidePane()?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-current');
    expect(document.activeElement).toBe(sidePane());
  });

  it('leaves focus on an approval control that claims it instead of the composer', async () => {
    mockApprovalAutofocus = true;
    await renderPanel();
    act(() => click(titleButton('Approve work')));
    expect(document.activeElement).toBe(
      container!.querySelector('[data-testid="mock-approval-input"]'),
    );
  });

  it('re-hands a late programmatic composer focus to the pane until the user interacts with the composer', async () => {
    await renderPanel();
    const sidePane = () =>
      container!.querySelector<HTMLElement>(
        '[data-web-shell-overview-side-pane]',
      );
    const composer = () =>
      container!.querySelector<HTMLInputElement>(
        '[data-testid="mock-composer-input"]',
      )!;

    act(() => click(titleButton('Approve work')));
    expect(document.activeElement).toBe(sidePane());

    // React StrictMode double-invokes the remounted ChatEditor mount effect
    // after this parent handoff; a late programmatic composer focus must be
    // handed back so queue shortcuts stay live.
    act(() => composer().focus());
    expect(document.activeElement).toBe(sidePane());

    // Any user interaction inside the pane (for example clicking a suggestion
    // that focuses the composer programmatically) releases the handoff.
    act(() => {
      container!
        .querySelector('[data-testid="mock-side-chat-pane"]')!
        .dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, composed: true }),
        );
      composer().focus();
    });
    expect(document.activeElement).toBe(composer());

    // Switching sessions resets that allowance; the new session's late
    // programmatic composer focus is handed back to the pane again.
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(
      sidePane()?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-current');
    act(() => composer().focus());
    expect(document.activeElement).toBe(sidePane());

    // Keyboard Tab into the composer is a user gesture and keeps focus there.
    act(() => {
      sidePane()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }),
      );
      composer().focus();
    });
    expect(document.activeElement).toBe(composer());
  });

  it('maintains a single active provider on switch, traverses queue with buttons and Alt+Arrows skipping voice, and suspends outer SSE only for matching current session', async () => {
    await renderPanel();

    act(() => click(titleButton('Approve work')));
    expect(activeProviders.size).toBe(1);
    expect(
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent,
    ).toBe('1 / 3');
    // Approve work is not the outer current session -> outer SSE is not suspended.
    expect(suspendSseCalls.at(-1)).toBe(false);

    // Next steps from s-approve to s-current (the outer current session).
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(activeProviders.size).toBe(1);
    expect(unmountedSessionIds).toContain('s-approve');
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-current');
    expect(
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent,
    ).toBe('2 / 3');
    expect(
      container!
        .querySelector('[data-testid="mock-side-chat-pane"]')
        ?.getAttribute('data-report-catalog'),
    ).toBe('false');
    expect(suspendSseCalls.at(-1)).toBe(true);

    // Each clause of the suspension conjunction is load-bearing: an outer
    // stream that is disconnected / loading transcript / catching up, or a
    // side-pane connection that is not live, keeps the outer SSE alive.
    connectionState = { ...connectionState, status: 'disconnected' };
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(false);
    connectionState = {
      ...connectionState,
      status: 'connected',
      loadingTranscript: true,
    };
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(false);
    connectionState = {
      ...connectionState,
      loadingTranscript: false,
      catchingUp: true,
    };
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(false);
    connectionState = { ...connectionState, catchingUp: false };
    mockNestedSessionStatus = 'disconnected';
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(false);
    mockNestedSessionStatus = 'connected';
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(true);

    // The match must also agree on workspace and product context.
    connectionState = { ...connectionState, workspaceCwd: '/ws-other' };
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(false);
    connectionState = { ...connectionState, workspaceCwd: '/ws-primary' };
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(true);
    connectionState = {
      ...connectionState,
      sessionContext: { kind: 'standalone' },
    };
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(false);
    connectionState = { ...connectionState, sessionContext: undefined };
    await renderPanel();
    expect(suspendSseCalls.at(-1)).toBe(true);

    // Alt+ArrowDown skips s-voice (live voice) and lands directly on s-idle.
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(activeProviders.size).toBe(1);
    expect(unmountedSessionIds).toContain('s-current');
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-idle');
    expect(
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent,
    ).toBe('3 / 3');
    expect(suspendSseCalls.at(-1)).toBe(false);

    // Alt+Arrow inside the composer input must NOT switch sessions.
    const composer = container!.querySelector<HTMLInputElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    act(() => {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          altKey: true,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
    });
    expect(
      container
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-idle');
    expect(
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent,
    ).toBe('3 / 3');

    // Escape inside the composer input must NOT close the side pane.
    act(() => {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).not.toBeNull();

    // Escape outside editable targets closes the side pane.
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).toBeNull();
  });

  it('does not suspend the outer SSE when a standalone side-pane session shares the outer session id', async () => {
    standaloneSessions = [makeStandalone('s-current')];
    await renderPanel();

    act(() => click(titleButton('Standalone s-current')));
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).not.toBeNull();
    const mounted = mountedProviderHistory.at(-1);
    expect(mounted?.sessionId).toBe('s-current');
    expect(mounted?.sessionContext).toEqual({ kind: 'standalone' });
    expect(suspendSseCalls.at(-1)).toBe(false);
  });

  it('keeps the document shortcut listener stable when overview polls refresh card objects', async () => {
    await renderPanel();
    // Land on s-current so both queue neighbours exist.
    act(() => click(titleButton('Approve work')));
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-current');

    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    try {
      sessionsState = {
        ...sessionsState,
        sessions: sessionsState.sessions.map((item) => ({ ...item })),
      };
      await renderPanel();
      const keydownAdds = addSpy.mock.calls.filter(
        ([type]) => type === 'keydown',
      );
      const keydownRemoves = removeSpy.mock.calls.filter(
        ([type]) => type === 'keydown',
      );
      expect(keydownAdds).toHaveLength(0);
      expect(keydownRemoves).toHaveLength(0);

      // A poll that changes the navigable-neighbour set must not churn the
      // document listener either: the handler reads navigation through the ref.
      sessionsState = {
        ...sessionsState,
        sessions: sessionsState.sessions.filter(
          (item) => item.sessionId !== 's-approve',
        ),
      };
      await renderPanel();
      expect(
        addSpy.mock.calls.filter(([type]) => type === 'keydown'),
      ).toHaveLength(0);
      expect(
        removeSpy.mock.calls.filter(([type]) => type === 'keydown'),
      ).toHaveLength(0);

      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowDown',
            altKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(
        container!
          .querySelector('[data-web-shell-overview-side-session-id]')
          ?.getAttribute('data-web-shell-overview-side-session-id'),
      ).toBe('s-idle');
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it('captures the queue scroll position on open and restores it after closing', async () => {
    await renderPanel();
    const hostViewport = container!;
    hostViewport.scrollTop = 200;
    act(() => click(titleButton('Approve work')));
    const listColumn = container!.querySelector<HTMLElement>(
      '[data-web-shell-overview-list-column]',
    )!;
    expect(listColumn).not.toBeNull();
    expect(listColumn.scrollTop).toBe(200);

    act(() => {
      listColumn.scrollTop = 450;
      listColumn.dispatchEvent(new Event('scroll'));
    });
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-close]')!),
    );
    expect(
      container!.querySelector('[data-web-shell-overview-list-column]'),
    ).toBeNull();
    expect(hostViewport.scrollTop).toBe(450);
  });

  it('hides the model column in compact queue mode when model management is enabled', async () => {
    connectionState = {
      ...connectionState,
      capabilities: {
        ...connectionState.capabilities!,
        features: [
          ...(connectionState.capabilities?.features ?? []),
          'session_context',
        ],
      },
    };
    await renderPanel();
    expect(container!.querySelectorAll('th').length).toBe(6);
    act(() => click(titleButton('Approve work')));
    expect(
      container!.querySelector('[data-web-shell-overview-list-column]'),
    ).not.toBeNull();
    expect(container!.querySelectorAll('th').length).toBe(2);
  });

  it('keeps the side pane open when the active session leaves a filter and lets Next jump to the next remaining item', async () => {
    await renderPanel();

    // Filter to Needs attention (only Approve work matches initially).
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-filter="attention"]',
        )!,
      ),
    );
    act(() => click(titleButton('Approve work')));
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-approve');

    // Simulate approving s-approve (now idle) while s-idle becomes needsApproval.
    sessionsState = {
      ...sessionsState,
      sessions: sessionsState.sessions.map((item) => {
        if (item.sessionId === 's-approve') {
          return {
            ...item,
            hasActivePrompt: false,
            isWaitingForPermission: false,
          };
        }
        if (item.sessionId === 's-idle') {
          return {
            ...item,
            hasActivePrompt: true,
            isWaitingForPermission: true,
          };
        }
        return item;
      }),
    };
    await renderPanel();

    // Side pane stays open on s-approve and counter shows – / 1 with Next enabled.
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-approve');
    expect(
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent,
    ).toBe('– / 1');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-idle');
  });

  it('supports Open full screen, Open in new tab, live voice fallback, toggle persistence, and host opt-out', async () => {
    await renderPanel();

    // Live voice falls back to full-page navigation even while side panel is ON.
    act(() => click(titleButton('Live call')));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's-voice',
      '/ws-primary',
      undefined,
    );
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).toBeNull();
    onOpenSession.mockClear();

    // Open normal session in side pane, then click Open in new tab and Open full screen.
    act(() => click(titleButton('Idle review')));
    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-side-open-tab]')!,
      ),
    );
    expect(windowOpenSpy).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('split=s-idle'),
      '_blank',
    );

    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-side-open-full]')!,
      ),
    );
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's-idle',
      '/ws-primary',
      undefined,
    );
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).toBeNull();
    onOpenSession.mockClear();

    // After a queue step, Open in new tab must carry the newly active session
    // rather than the card that opened the pane.
    windowOpenSpy.mockClear();
    act(() => click(titleButton('Idle review')));
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-prev]')!),
    );
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-current');
    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-side-open-tab]')!,
      ),
    );
    expect(windowOpenSpy).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('split=s-current'),
      '_blank',
    );
    expect(String(windowOpenSpy.mock.calls[0]?.[0])).not.toContain('s-idle');

    // Toggling Side panel off persists and restores direct navigation on row click.
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-toggle]')!),
    );
    expect(window.localStorage.getItem(OVERVIEW_SIDE_PANEL_STORAGE_KEY)).toBe(
      '0',
    );
    act(() => click(titleButton('Idle review')));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's-idle',
      '/ws-primary',
      undefined,
    );
    onOpenSession.mockClear();

    // Without sideSessionHost, the toggle is hidden and clicks always navigate directly.
    await renderPanel({ host: undefined });
    expect(
      container!.querySelector('[data-web-shell-overview-side-toggle]'),
    ).toBeNull();
    act(() => click(titleButton('Approve work')));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's-approve',
      '/ws-primary',
      undefined,
    );
  });

  it('passes standalone sessionContext without workspaceCwd and hides Open in new tab for standalone sessions', async () => {
    standaloneSessions = [makeStandalone('st-1')];
    await renderPanel();

    act(() => click(titleButton('Standalone st-1')));
    expect(onOpenSession).not.toHaveBeenCalled();

    const mounted = mountedProviderHistory.at(-1);
    expect(mounted?.sessionId).toBe('st-1');
    expect(mounted?.sessionContext).toEqual({ kind: 'standalone' });
    expect(mounted?.workspaceCwd).toBeUndefined();
    expect(
      container!.querySelector('[data-web-shell-overview-side-open-tab]'),
    ).toBeNull();
    expect(
      container!.querySelector(
        '[data-web-shell-overview-side-pane] [title="/internal/standalone"]',
      ),
    ).toBeNull();
  });

  it('closes the side pane automatically when the previewed session is archived', async () => {
    await renderPanel();

    act(() => click(titleButton('Idle review')));
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).not.toBeNull();

    // Select the previewed idle session via checkbox and archive it from the footer.
    const checkbox = container!.querySelector<HTMLElement>(
      '[aria-label="Select Idle review"]',
    )!;
    act(() => click(checkbox));
    const footerArchive = Array.from(
      container!.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-session-footer] button',
      ),
    ).find((button) => button.textContent?.trim() === 'Archive')!;
    act(() => click(footerArchive));

    const confirm = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-action"]',
    )!;
    await act(async () => {
      click(confirm);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledWith([
      's-idle',
    ]);
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).toBeNull();
  });

  it('persists split ratio while dragging the splitter and clamps during the drag', async () => {
    await renderPanel();
    act(() => click(titleButton('Approve work')));
    const splitter = container!.querySelector<HTMLElement>(
      '[data-web-shell-overview-splitter]',
    )!;
    act(() => {
      splitter.dispatchEvent(
        new PointerEvent('pointerdown', {
          button: 0,
          clientX: 538,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 640, bubbles: true }),
      );
    });
    expect(splitter.getAttribute('aria-valuenow')).toBe('50');
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 1200, bubbles: true }),
      );
    });
    expect(splitter.getAttribute('aria-valuenow')).toBe('65');
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    expect(window.localStorage.getItem(OVERVIEW_SPLIT_RATIO_STORAGE_KEY)).toBe(
      '0.6500',
    );
  });

  it('persists split ratio while dragging the splitter in RTL and clamps during the drag', async () => {
    await renderPanel();
    act(() => click(titleButton('Approve work')));
    const shell = container!.querySelector<HTMLElement>(
      '[data-web-shell-overview-split]',
    )!;
    shell.style.direction = 'rtl';
    const splitter = container!.querySelector<HTMLElement>(
      '[data-web-shell-overview-splitter]',
    )!;
    act(() => {
      splitter.dispatchEvent(
        new PointerEvent('pointerdown', {
          button: 0,
          clientX: 742,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 640, bubbles: true }),
      );
    });
    expect(splitter.getAttribute('aria-valuenow')).toBe('50');
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 1200, bubbles: true }),
      );
    });
    expect(splitter.getAttribute('aria-valuenow')).toBe('30');
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    expect(window.localStorage.getItem(OVERVIEW_SPLIT_RATIO_STORAGE_KEY)).toBe(
      '0.3000',
    );
  });

  it('supports keyboard splitter resizing, archived banner notice, and narrow overlay with Chinese labels', async () => {
    await renderPanel();
    act(() => click(titleButton('Approve work')));

    const splitter = container!.querySelector<HTMLElement>(
      '[data-web-shell-overview-splitter]',
    )!;
    expect(splitter.getAttribute('aria-valuenow')).toBe('42');
    act(() => {
      splitter.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(splitter.getAttribute('aria-valuenow')).toBe('45');
    expect(window.localStorage.getItem(OVERVIEW_SPLIT_RATIO_STORAGE_KEY)).toBe(
      '0.4500',
    );
    act(() => {
      splitter.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(splitter.getAttribute('aria-valuenow')).toBe('42');
    expect(window.localStorage.getItem(OVERVIEW_SPLIT_RATIO_STORAGE_KEY)).toBe(
      '0.4200',
    );

    // Terminal archived status in nested provider displays the archived banner.
    mockNestedSessionArchived = true;
    await renderPanel();
    expect(
      container!.querySelector('[data-web-shell-overview-side-archived]')
        ?.textContent,
    ).toBe('This session was archived.');
    mockNestedSessionArchived = false;

    // Narrow viewport switches to overlay mode and Chinese labels render cleanly.
    mockContainerWidth = 720;
    await renderPanel({ language: 'zh-CN' });
    act(() => {
      for (const listener of resizeCallbacks) listener();
    });

    const toggle = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-toggle]',
    );
    expect(toggle?.textContent).toContain('右侧打开');

    const sidePane = container!.querySelector(
      '[data-web-shell-overview-side-pane]',
    );
    expect(sidePane?.getAttribute('data-web-shell-overview-side-mode')).toBe(
      'overlay',
    );
    const listColumn = container!.querySelector(
      '[data-web-shell-overview-list-column]',
    );
    expect(listColumn?.getAttribute('aria-hidden')).toBe('true');
    expect(listColumn?.hasAttribute('inert')).toBe(true);

    const backButton = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-back]',
    );
    expect(backButton?.getAttribute('aria-label')).toBe('返回总览');
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-more]')
        ?.getAttribute('aria-label'),
    ).toBe('更多操作');
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-next]')
        ?.getAttribute('aria-label'),
    ).toBe('下一条会话 (Alt+↓)');

    act(() => click(backButton!));
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).toBeNull();
  });

  it('ignores side-pane shortcuts inside editor/terminal targets and modal surfaces inside a shadow root', async () => {
    const shadowHost = document.createElement('div');
    document.body.appendChild(shadowHost);
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const portalRoot = document.createElement('div');
    shadow.appendChild(portalRoot);
    const shadowInput = document.createElement('input');
    portalRoot.appendChild(shadowInput);
    const modal = document.createElement('div');
    modal.dataset.slot = 'alert-dialog-content';
    modal.dataset.state = 'open';
    portalRoot.appendChild(modal);

    try {
      await renderPanel({ portalRoot });
      act(() => click(titleButton('Approve work')));
      const sessionId = () =>
        container!
          .querySelector('[data-web-shell-overview-side-session-id]')
          ?.getAttribute('data-web-shell-overview-side-session-id');
      expect(sessionId()).toBe('s-approve');

      // Alt+Arrow from an input inside a shadow root keeps its own handling.
      act(() => {
        shadowInput.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowDown',
            altKey: true,
            bubbles: true,
            composed: true,
            cancelable: true,
          }),
        );
      });
      expect(sessionId()).toBe('s-approve');

      // Escape from a terminal target is also left alone.
      const terminal = document.createElement('div');
      terminal.setAttribute('data-web-terminal', '');
      container!.appendChild(terminal);
      act(() => {
        terminal.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            composed: true,
            cancelable: true,
          }),
        );
      });
      expect(
        container!.querySelector('[data-web-shell-overview-side-pane]'),
      ).not.toBeNull();
      terminal.remove();

      // A modal surface inside the shadow-root portal blocks Escape closing.
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(
        container!.querySelector('[data-web-shell-overview-side-pane]'),
      ).not.toBeNull();

      // Once the modal closes, Escape closes the side pane again.
      modal.remove();
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(
        container!.querySelector('[data-web-shell-overview-side-pane]'),
      ).toBeNull();
    } finally {
      shadowHost.remove();
    }
  });

  it('keeps side-pane Escape from reaching the underlying overview panel close handler', async () => {
    const windowEscapes: string[] = [];
    const onWindowEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      windowEscapes.push(event.key);
    };
    window.addEventListener('keydown', onWindowEscape);
    try {
      await renderPanel();
      act(() => click(titleButton('Approve work')));

      // Escape owned by the composer must stay inside the composer/side pane.
      const composer = container!.querySelector<HTMLInputElement>(
        '[data-testid="mock-composer-input"]',
      )!;
      act(() => {
        composer.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(
        container!.querySelector('[data-web-shell-overview-side-pane]'),
      ).not.toBeNull();
      expect(windowEscapes).toEqual([]);

      // Escape outside editable targets closes only the side pane, not the
      // overview panel that App's global activePanel handler would close.
      act(() => {
        container!
          .querySelector('[data-web-shell-overview-side-title]')!
          .dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Escape',
              bubbles: true,
              cancelable: true,
            }),
          );
      });
      expect(
        container!.querySelector('[data-web-shell-overview-side-pane]'),
      ).toBeNull();
      expect(windowEscapes).toEqual([]);
    } finally {
      window.removeEventListener('keydown', onWindowEscape);
    }
  });

  it('applies embedded provider defaults and resolves the host history page size on open', async () => {
    await renderPanel();
    act(() => click(titleButton('Approve work')));
    expect(mountedProviderHistory.at(-1)).toMatchObject({
      historyPageSize: WEB_SHELL_HISTORY_PAGE_SIZE,
      subagentTranscriptMode: 'summary',
      maxBlocks: WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
      suppressOwnUserEcho: true,
      autoConnect: true,
    });

    await renderPanel({
      host: { ...defaultHost, historyPageSize: 120, restartSseOnPrompt: true },
    });
    expect(mountedProviderHistory.at(-1)).toMatchObject({
      historyPageSize: 120,
      restartEventStreamOnPrompt: true,
      subagentTranscriptMode: 'summary',
      maxBlocks: WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
      suppressOwnUserEcho: true,
      autoConnect: true,
    });
  });

  it('scopes the side provider to a locked secondary workspace and clears it when the locked workspace changes', async () => {
    sessionsState = {
      sessions: [
        makeSession('s-sec', {
          workspaceCwd: '/ws-secondary',
          displayName: 'Secondary task',
        }),
      ],
      loading: false,
    };
    await renderPanel({ workspaceCwd: '/ws-secondary' });

    act(() => click(titleButton('Secondary task')));
    expect(mountedProviderHistory.at(-1)?.workspaceCwd).toBe('/ws-secondary');
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).not.toBeNull();

    // Switching the locked workspace closes the stale side session from the previous workspace.
    await renderPanel({ workspaceCwd: '/ws-primary' });
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).toBeNull();
  });

  it('keeps cards-mode side navigation on the visible monitor cards', async () => {
    sessionsState = {
      sessions: [
        makeSession('s-approval', {
          displayName: 'Approval task',
          hasActivePrompt: true,
          isWaitingForPermission: true,
          updatedAt: '2026-12-14T10:03:00.000Z',
        }),
        makeSession('s-running', {
          displayName: 'Running task',
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:02:00.000Z',
        }),
        makeSession('s-idle', {
          displayName: 'Idle task',
          hasActivePrompt: false,
          updatedAt: '2026-12-14T10:01:00.000Z',
        }),
      ],
      loading: false,
    };
    await renderPanel();

    // A hidden list status filter must not constrain cards-mode side navigation.
    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-filter="idle"]')!,
      ),
    );
    act(() =>
      click(container!.querySelector('[data-testid="overview-view-cards"]')!),
    );
    expect(
      container!.querySelectorAll('[data-testid="live-monitor-card"]'),
    ).toHaveLength(2);
    act(() =>
      click(
        container!.querySelector(
          '[data-session-id="s-approval"] [data-testid="live-monitor-card-open"]',
        )!,
      ),
    );
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-approval');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-running');
    expect(
      container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-side-next]',
      )!.disabled,
    ).toBe(true);

    await act(async () => {
      click(container!.querySelector('[data-testid="monitor-toggle-idle"]')!);
      await Promise.resolve();
    });
    const next = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-next]',
    )!;
    expect(next.disabled).toBe(false);
    act(() => click(next));
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-idle');
  });

  it('follows the rendered lineage cards, including idle siblings and focused clusters, in side navigation', async () => {
    sessionsState = {
      sessions: [
        makeSession('s-parent', {
          displayName: 'Parent task',
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:03:00.000Z',
        }),
        makeSession('s-child', {
          displayName: 'Idle child',
          hasActivePrompt: false,
          parentSessionId: 's-parent',
          updatedAt: '2026-12-14T10:02:00.000Z',
        }),
        makeSession('s-other', {
          displayName: 'Other task',
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:01:00.000Z',
        }),
      ],
      loading: false,
    };
    await renderPanel();
    act(() =>
      click(container!.querySelector('[data-testid="overview-view-cards"]')!),
    );
    const gridCardIds = () =>
      Array.from(
        container!.querySelectorAll<HTMLElement>(
          '[data-testid="live-monitor-grid"] [data-testid="live-monitor-card"]',
        ),
      ).map((card) => card.getAttribute('data-session-id'));
    expect(gridCardIds()).toEqual(['s-parent', 's-other']);

    act(() =>
      click(container!.querySelector('[data-testid="monitor-view-lineage"]')!),
    );
    expect(gridCardIds()).toEqual(['s-parent', 's-child', 's-other']);

    act(() =>
      click(
        container!.querySelector(
          '[data-session-id="s-child"] [data-testid="live-monitor-card-open"]',
        )!,
      ),
    );
    const sideId = () =>
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-session-id');
    const counter = () =>
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent;
    const nextButton = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-side-next]',
      )!;
    const previousButton = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-side-prev]',
      )!;
    expect(sideId()).toBe('s-child');
    expect(counter()).toBe('2 / 3');
    expect(previousButton().disabled).toBe(false);
    expect(nextButton().disabled).toBe(false);

    act(() =>
      click(
        container!.querySelector(
          '[data-session-id="s-child"] [data-testid="live-monitor-card-lineage"]',
        )!,
      ),
    );
    expect(gridCardIds()).toEqual(['s-parent', 's-child']);
    expect(counter()).toBe('2 / 2');
    expect(nextButton().disabled).toBe(true);
    act(() => click(previousButton()));
    expect(sideId()).toBe('s-parent');
    expect(counter()).toBe('1 / 2');
  });

  it('orders cards-mode side navigation by the rendered grid order instead of the list order', async () => {
    sessionsState = {
      sessions: [
        makeSession('s-newer', {
          displayName: 'Newer run',
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:05:00.000Z',
        }),
        makeSession('s-danger', {
          displayName: 'PR danger run',
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:01:00.000Z',
          prs: [
            {
              number: 101,
              url: 'https://github.com/QwenLM/qwen-code/pull/101',
              state: 'open',
              activity: {
                observedAt: '2026-12-14T10:00:00.000Z',
                checks: 'failing',
                failingChecksTotal: 1,
                mergeable: 'conflicting',
              },
            },
          ],
        }),
      ],
      loading: false,
    };
    await renderPanel();
    const timeSortButton = () => {
      const header = Array.from(container!.querySelectorAll('th')).find((th) =>
        th.textContent?.includes('Time'),
      );
      const button = header?.querySelector<HTMLButtonElement>('button');
      if (!button) throw new Error('Time sort button not found');
      return button;
    };
    act(() => click(timeSortButton()));
    act(() => click(timeSortButton()));
    act(() =>
      click(container!.querySelector('[data-testid="overview-view-cards"]')!),
    );
    const gridCardIds = () =>
      Array.from(
        container!.querySelectorAll<HTMLElement>(
          '[data-testid="live-monitor-grid"] [data-testid="live-monitor-card"]',
        ),
      ).map((card) => card.getAttribute('data-session-id'));
    expect(gridCardIds()).toEqual(['s-danger', 's-newer']);

    act(() =>
      click(
        container!.querySelector(
          '[data-session-id="s-danger"] [data-testid="live-monitor-card-open"]',
        )!,
      ),
    );
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-danger');
    expect(
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent,
    ).toBe('1 / 2');
    const next = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-next]',
    )!;
    expect(next.disabled).toBe(false);
    act(() => click(next));
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-newer');
    expect(
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent,
    ).toBe('2 / 2');
    expect(
      container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-side-next]',
      )!.disabled,
    ).toBe(true);
  });

  it('keeps the hidden lineage parent in cards-mode side navigation under search', async () => {
    sessionsState = {
      sessions: [
        makeSession('s-parent', {
          displayName: 'Parent alpha',
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:02:00.000Z',
        }),
        makeSession('s-child', {
          displayName: 'Child beta',
          hasActivePrompt: true,
          parentSessionId: 's-parent',
          updatedAt: '2026-12-14T10:01:00.000Z',
        }),
      ],
      loading: false,
    };
    await renderPanel();
    act(() =>
      click(container!.querySelector('[data-testid="overview-view-cards"]')!),
    );
    const search = container!.querySelector<HTMLInputElement>(
      'input[aria-label="Search title, branch, PR or ID…"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(search, 'Child beta');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() =>
      click(container!.querySelector('[data-testid="monitor-view-lineage"]')!),
    );
    expect(
      container!.querySelector('[data-session-id="s-parent"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-session-id="s-child"]'),
    ).not.toBeNull();

    act(() =>
      click(
        container!.querySelector(
          '[data-session-id="s-child"] [data-testid="live-monitor-card-open"]',
        )!,
      ),
    );
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-child');
    expect(
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent,
    ).toBe('2 / 2');
    const previous = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-prev]',
    )!;
    expect(previous.disabled).toBe(false);
    act(() => click(previous));
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-session-id'),
    ).toBe('s-parent');
  });
});
