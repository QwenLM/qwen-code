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
  DaemonHttpError,
  type DaemonCapabilities,
  type DaemonSessionSubSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { DaemonUnavailableError } from '../../daemon/availability.js';
import type { SessionCard } from './overview-model';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

interface TestConnection {
  sessionId?: string;
  clientId?: string;
  workspaceCwd?: string;
  status?: string;
  capabilities?: DaemonCapabilities;
}

interface TestWorkspaceClient {
  sessionTasks?: ReturnType<typeof vi.fn>;
  sendToSubSession?: ReturnType<typeof vi.fn>;
  cancel?: ReturnType<typeof vi.fn>;
  supportsLinkedSubSessionSend?: boolean;
}

let connectionState: TestConnection;
let workspaceClient: TestWorkspaceClient;
let actionsState: { cancel?: ReturnType<typeof vi.fn> };
let signalsState:
  | { subSessionTaskVersions?: Record<string, number> }
  | undefined;
let cardsState: SessionCard[];
let searchQueryState: string;
let excludedState: Set<string>;
let tasksByParent: Map<string, DaemonSessionSubSessionTaskStatus[]>;
let workspaceCwdState: string | undefined;

const onOpenInPanel = vi.fn();
const onOpenLocalSession = vi.fn();
const onRefreshCatalog = vi.fn(async () => undefined);
const onRefreshWorkspace = vi.fn();
let canCancelCard: (card: SessionCard) => boolean;
let isCurrentCard: (card: SessionCard) => boolean;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => actionsState,
  useWorkspace: () => ({
    client: workspaceClient,
    actions: actionsState,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  useWorkspaceEventSignals: () => signalsState,
}));

const { SubSessionsOverview } = await import('./SubSessionsOverview');

const FEATURE_LIST = [
  'session_sub_session_send',
  'session_sub_session_send_daemon',
];

function makeCard(
  overrides: Partial<SessionCard> & { sessionId: string; workspaceCwd: string },
): SessionCard {
  return {
    label: overrides.sessionId,
    status: 'idle',
    isCurrent: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
}

let taskCounter = 0;
function makeTask(
  overrides: Partial<DaemonSessionSubSessionTaskStatus> & {
    sessionId: string;
    workspaceCwd: string;
  },
): DaemonSessionSubSessionTaskStatus {
  taskCounter += 1;
  return {
    kind: 'session',
    id: `task-${taskCounter}`,
    label: overrides.label ?? overrides.sessionId,
    status: 'running',
    startTime: 1000,
    runtimeMs: 100,
    byPerson: true,
    ...overrides,
  };
}

function configureDaemonTasks(): void {
  workspaceClient.sessionTasks = vi.fn(async (sessionId: string) => ({
    tasks: [],
    subSessions: tasksByParent.get(sessionId) ?? [],
  }));
}

function defaultCards(): SessionCard[] {
  return [
    makeCard({
      sessionId: 'parent-a',
      workspaceCwd: '/ws/a',
      label: 'Parent A',
    }),
    makeCard({
      sessionId: 'parent-b',
      workspaceCwd: '/ws/b',
      label: 'Parent B',
    }),
    makeCard({
      sessionId: 'child-a1',
      workspaceCwd: '/ws/a',
      label: 'Child A1',
      parentSessionId: 'parent-a',
      status: 'running',
    }),
    makeCard({
      sessionId: 'child-a2',
      workspaceCwd: '/ws/a',
      label: 'Child A2',
      parentSessionId: 'parent-a',
      status: 'idle',
    }),
    makeCard({
      sessionId: 'child-b1',
      workspaceCwd: '/ws/b',
      label: 'Child B1',
      parentSessionId: 'parent-b',
      status: 'idle',
    }),
  ];
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderOverview(
  language: WebShellLanguage = 'en',
  parentScope?: React.ComponentProps<typeof SubSessionsOverview>['parentScope'],
  catalog?: {
    loading?: boolean;
    error?: string;
    unsettled?: readonly string[];
  },
): void {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <SubSessionsOverview
          parentScope={parentScope}
          cards={cardsState}
          excludedWorkspaceCwds={excludedState}
          workspaceOptions={[
            { cwd: '/ws/a', label: 'Workspace A' },
            { cwd: '/ws/b', label: 'Workspace B' },
          ]}
          searchQuery={searchQueryState}
          workspaceCwd={workspaceCwdState}
          catalogLoading={catalog?.loading}
          catalogError={catalog?.error}
          catalogUnsettledWorkspaces={catalog?.unsettled}
          canCancelCard={canCancelCard}
          isCurrentCard={isCurrentCard}
          onOpenLocalSession={onOpenLocalSession}
          onOpenInPanel={onOpenInPanel}
          onRefreshCatalog={onRefreshCatalog}
          onRefreshWorkspace={onRefreshWorkspace}
        />
      </I18nProvider>,
    );
  });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function unmountOverview(): void {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
}

function click(el: Element): void {
  el.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )!.set!;
  setter.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function openFollowUp() {
  const trigger = '[data-web-shell-subsession-batch-follow-up]';
  act(() => click(container!.querySelector(trigger)!));
  return document.querySelector('textarea')!;
}

function submitFollowUp(message: string) {
  const confirm = '[data-testid="subsessions-follow-up-confirm"]';
  const textarea = openFollowUp();
  act(() => setTextareaValue(textarea, message));
  act(() => click(document.querySelector(confirm)!));
}

function holdFollowUps(count: number) {
  cardsState = Array.from({ length: count }, (_, i) =>
    makeCard({
      sessionId: `child-${i}`,
      parentSessionId: 'parent-1',
      workspaceCwd: '/ws/a',
    }),
  );
  const { promise, resolve } = Promise.withResolvers<void>();
  const send = workspaceClient.sendToSubSession!;
  send.mockImplementation(async (_caller, request) => {
    await promise;
    return { sessionId: request.targetSessionId };
  });
  renderOverview();
  act(() =>
    click(container!.querySelector('[data-web-shell-subsession-select-all]')!),
  );
  return { send, resolve };
}

function rows(): HTMLElement[] {
  return Array.from(
    container!.querySelectorAll<HTMLElement>('[data-web-shell-subsession-row]'),
  );
}

function rowLabels(): string[] {
  return rows().map(
    (row) =>
      row
        .querySelector('[data-web-shell-subsession-open-title]')
        ?.textContent?.trim() ?? '',
  );
}

function rowBySessionId(sessionId: string): HTMLElement {
  return container!.querySelector(
    `[data-web-shell-subsession-row="${sessionId}"]`,
  ) as HTMLElement;
}

function selectCheckbox(sessionId: string): HTMLElement {
  return container!.querySelector(
    `[data-web-shell-subsession-select="${sessionId}"]`,
  ) as HTMLElement;
}

beforeEach(() => {
  connectionState = {
    sessionId: 'current-session',
    clientId: 'client-1',
    workspaceCwd: '/ws/a',
    status: 'connected',
    capabilities: {
      features: [...FEATURE_LIST],
      workspaceCwd: '/ws/a',
      workspaces: [{ cwd: '/ws/a', primary: true, trusted: true }],
    },
  };
  tasksByParent = new Map();
  workspaceClient = {
    sendToSubSession: vi.fn(async () => ({ sessionId: 'child-a1' })),
    cancel: vi.fn(async () => undefined),
    supportsLinkedSubSessionSend: true,
  };
  configureDaemonTasks();
  actionsState = { cancel: vi.fn(async () => undefined) };
  signalsState = { subSessionTaskVersions: {} };
  cardsState = defaultCards();
  searchQueryState = '';
  excludedState = new Set();
  workspaceCwdState = undefined;
  canCancelCard = (card) => card.status === 'running';
  isCurrentCard = () => false;
  onOpenInPanel.mockReset();
  onOpenLocalSession.mockReset();
  onRefreshCatalog.mockReset().mockResolvedValue(undefined);
  onRefreshWorkspace.mockReset();
  root = null;
  container = null;
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe('SubSessionsOverview', () => {
  it('renders parent-scoped rows while the catalog is still loading', () => {
    cardsState = [];
    renderOverview(
      'en',
      {
        workspaceCwd: '/ws/a',
        sessionId: 'parent-a',
        tasks: [makeTask({ sessionId: 'child-a1', workspaceCwd: '/ws/a' })],
        refresh: vi.fn(),
      },
      { loading: true },
    );
    expect(rows()).toHaveLength(1);
    expect(
      container!.querySelector('[data-web-shell-subsession-empty]'),
    ).toBeNull();
    expect(
      container!
        .querySelector('[data-web-shell-subsession-open-title="child-a1"]')
        ?.hasAttribute('disabled'),
    ).toBe(true);
  });
  it('allows a task-only local row once the catalog has settled', () => {
    cardsState = [];
    onOpenInPanel.mockClear();
    renderOverview('en', {
      workspaceCwd: '/ws/a',
      sessionId: 'parent-a',
      tasks: [makeTask({ sessionId: 'child-a1', workspaceCwd: '/ws/a' })],
      refresh: vi.fn(),
    });
    const title = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-subsession-open-title="child-a1"]',
    )!;
    expect(title.disabled).toBe(false);
    click(title);
    expect(onOpenInPanel).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'child-a1' }),
    );
  });
  it('disables only rows whose own workspace catalog is unsettled', () => {
    cardsState = [];
    renderOverview(
      'en',
      {
        workspaceCwd: '/ws/a',
        sessionId: 'parent-a',
        tasks: [
          makeTask({ sessionId: 'child-a1', workspaceCwd: '/ws/a' }),
          makeTask({ sessionId: 'child-b1', workspaceCwd: '/ws/b' }),
        ],
        refresh: vi.fn(),
      },
      { unsettled: ['/ws/b'] },
    );
    expect(
      container!
        .querySelector('[data-web-shell-subsession-open-title="child-a1"]')
        ?.hasAttribute('disabled'),
    ).toBe(false);
    expect(
      container!
        .querySelector('[data-web-shell-subsession-open-title="child-b1"]')
        ?.hasAttribute('disabled'),
    ).toBe(true);
  });
  it('blocks remote rows while the workspace is locked', () => {
    cardsState = [];
    workspaceCwdState = '/ws/a';
    onOpenInPanel.mockClear();
    renderOverview('en', {
      workspaceCwd: '/ws/a',
      sessionId: 'parent-a',
      tasks: [
        makeTask({
          sessionId: 'remote-1',
          workspaceCwd: '/ws/a',
          daemonLink: 'devbox',
        }),
      ],
      refresh: vi.fn(),
    });
    expect(
      container!
        .querySelector('[data-web-shell-subsession-open-title="remote-1"]')
        ?.hasAttribute('disabled'),
    ).toBe(true);
    expect(
      container!
        .querySelector('[data-web-shell-subsession-open-panel="remote-1"]')
        ?.hasAttribute('disabled'),
    ).toBe(true);
  });
  it('disables task-only local rows while the catalog request failed', () => {
    cardsState = [];
    renderOverview(
      'en',
      {
        workspaceCwd: '/ws/a',
        sessionId: 'parent-a',
        tasks: [makeTask({ sessionId: 'child-a1', workspaceCwd: '/ws/a' })],
        refresh: vi.fn(),
      },
      { error: 'offline' },
    );
    expect(
      container!
        .querySelector('[data-web-shell-subsession-open-title="child-a1"]')
        ?.hasAttribute('disabled'),
    ).toBe(true);
  });
  it('uses only the exact connected parent snapshot even with duplicate IDs', () => {
    cardsState.unshift(
      makeCard({
        sessionId: 'parent-a',
        workspaceCwd: '/ws/b',
        label: 'Wrong parent',
      }),
    );
    connectionState.sessionId = 'parent-a';
    const scope = {
      workspaceCwd: '/ws/a',
      sessionId: 'parent-a',
      tasks: [makeTask({ sessionId: 'foreign', workspaceCwd: '/ws/b' })],
      refresh: vi.fn(),
    };
    renderOverview('en', scope);
    expect(workspaceClient.sessionTasks).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain('foreign');
    expect(container!.textContent).toContain('Parent A');
    workspaceCwdState = '/ws/a';
    renderOverview('en', scope);
    expect(rows()).toHaveLength(0);
  });

  it('groups multiple parents and workspaces, shows dual status, and opens rows in the side panel', async () => {
    tasksByParent.set('parent-a', [
      makeTask({
        sessionId: 'child-a1',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
      makeTask({
        sessionId: 'child-a2',
        workspaceCwd: '/ws/a',
        status: 'completed',
      }),
      makeTask({
        sessionId: 'remote-1',
        workspaceCwd: '/remote/ws',
        label: 'Remote child',
        daemonLink: 'devbox',
        workspaceId: 'remote-ws-1',
        workspaceGeneration: 'gen-1',
        status: 'running',
        waitingForInput: true,
      }),
    ]);
    tasksByParent.set('parent-b', [
      makeTask({
        sessionId: 'child-b1',
        workspaceCwd: '/ws/b',
        status: 'failed',
      }),
    ]);

    renderOverview();
    await flushAsync();

    expect(rowLabels()).toHaveLength(4);
    const workspaces = Array.from(
      container!.querySelectorAll('[data-web-shell-subsession-workspace]'),
    ).map((el) => el.getAttribute('data-web-shell-subsession-workspace'));
    expect(workspaces).toEqual(['/ws/a', '/ws/b', '/remote/ws']);
    const parentGroups = Array.from(
      container!.querySelectorAll('[data-web-shell-subsession-parent-group]'),
    );
    expect(parentGroups).toHaveLength(3);
    expect(
      rowBySessionId('child-a1').querySelector(
        '[data-web-shell-subsession-session-status="running"]',
      )?.textContent,
    ).toContain('Session: Running');
    expect(
      parentGroups.every(
        (group) =>
          group.querySelectorAll('[data-web-shell-subsession-row]').length >= 1,
      ),
    ).toBe(true);
    expect(
      rowBySessionId('child-a1').querySelector(
        '[data-web-shell-subsession-task-status="running"]',
      )?.textContent,
    ).toContain('Task: Running');
    expect(
      rowBySessionId('child-a2').querySelector(
        '[data-web-shell-subsession-task-status="completed"]',
      )?.textContent,
    ).toContain('Task: Completed');
    expect(
      rowBySessionId('child-b1').querySelector(
        '[data-web-shell-subsession-task-status="failed"]',
      )?.textContent,
    ).toContain('Task: Failed');
    const remoteRow = rowBySessionId('remote-1');
    expect(remoteRow.getAttribute('data-daemon-link')).toBe('devbox');
    expect(
      remoteRow.querySelector(
        '[data-web-shell-subsession-session-status="unknown"]',
      )?.textContent,
    ).toContain('Session: Unknown');
    expect(
      remoteRow.querySelector(
        '[data-web-shell-subsession-task-status="waiting"]',
      )?.textContent,
    ).toContain('Needs your answer');

    const calls = workspaceClient.sessionTasks!.mock.calls.map(
      (call) => call[0] as string,
    );
    expect(calls.sort()).toEqual(['parent-a', 'parent-b']);
    expect(calls).not.toContain('child-a1');
    expect(calls).not.toContain('child-a2');
    expect(calls).not.toContain('child-b1');
    expect(calls).not.toContain('remote-1');
    expect(workspaceClient.sessionTasks).toHaveBeenCalledWith(
      'parent-a',
      undefined,
      { includeSubSessions: true, includeRemoteSubSessions: true },
    );

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-subsession-open-panel="child-a1"]',
        )!,
      ),
    );
    expect(onOpenLocalSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'child-a1',
        workspaceCwd: '/ws/a',
      }),
    );
    expect(onOpenInPanel).not.toHaveBeenCalled();

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-subsession-open-panel="remote-1"]',
        )!,
      ),
    );
    expect(onOpenInPanel).toHaveBeenLastCalledWith({
      sessionId: 'remote-1',
      workspaceCwd: '/remote/ws',
      label: 'Remote child',
      daemonLink: 'devbox',
      workspaceId: 'remote-ws-1',
      workspaceGeneration: 'gen-1',
    });
  });

  it('prunes a selected row that disappears when the row set refreshes', async () => {
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-a1')));
    expect(selectCheckbox('child-a1').getAttribute('data-state')).toBe(
      'checked',
    );

    cardsState = defaultCards().filter((card) => card.sessionId !== 'child-a1');
    renderOverview();
    await flushAsync();
    expect(rowBySessionId('child-a1')).toBeNull();

    cardsState = defaultCards();
    renderOverview();
    await flushAsync();
    expect(selectCheckbox('child-a1').getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  it('filters by running, waiting, error, and PR states with shared search and PR badges', async () => {
    cardsState = [
      makeCard({
        sessionId: 'parent-1',
        workspaceCwd: '/ws/a',
        label: 'Parent One',
      }),
      makeCard({
        sessionId: 'waiting-child',
        workspaceCwd: '/ws/a',
        label: 'Waiting child',
        parentSessionId: 'parent-1',
        status: 'needsApproval',
      }),
      makeCard({
        sessionId: 'failed-child',
        workspaceCwd: '/ws/a',
        label: 'Failed child',
        parentSessionId: 'parent-1',
        status: 'idle',
      }),
      makeCard({
        sessionId: 'running-child',
        workspaceCwd: '/ws/a',
        label: 'Running child',
        parentSessionId: 'parent-1',
        status: 'running',
        gitBranch: 'feature/run',
      }),
      makeCard({
        sessionId: 'pr-child',
        workspaceCwd: '/ws/a',
        label: 'PR child',
        parentSessionId: 'parent-1',
        status: 'idle',
        hasPrNeedsAction: true,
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
      makeCard({
        sessionId: 'merged-child',
        workspaceCwd: '/ws/a',
        label: 'Merged child',
        parentSessionId: 'parent-1',
        status: 'idle',
        hasPrMergedPendingCleanup: true,
        prs: [
          {
            number: 402,
            url: 'https://github.com/QwenLM/qwen-code/pull/402',
            state: 'merged',
          },
        ],
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'waiting-child',
        workspaceCwd: '/ws/a',
        status: 'running',
        waitingForInput: true,
      }),
      makeTask({
        sessionId: 'failed-child',
        workspaceCwd: '/ws/a',
        status: 'failed',
      }),
      makeTask({
        sessionId: 'running-child',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
      makeTask({
        sessionId: 'pr-child',
        workspaceCwd: '/ws/a',
        status: 'completed',
      }),
      makeTask({
        sessionId: 'merged-child',
        workspaceCwd: '/ws/a',
        status: 'completed',
      }),
    ]);

    renderOverview();
    await flushAsync();
    expect(rowLabels()).toHaveLength(5);
    expect(
      rowBySessionId('pr-child').querySelector(
        '[data-testid="pr-quick-signal"]',
      )?.textContent,
    ).toContain('#401');
    expect(rowBySessionId('merged-child').textContent).toContain('#402');

    const labelsFor = (filter: string) => {
      act(() =>
        click(
          container!.querySelector(
            `[data-web-shell-subsession-filter="${filter}"]`,
          )!,
        ),
      );
      return rowLabels();
    };
    expect(labelsFor('running')).toEqual(['Running child']);
    expect(labelsFor('waiting')).toEqual(['Waiting child']);
    expect(labelsFor('error')).toEqual(['Failed child']);
    expect(labelsFor('prAttention')).toEqual(['PR child']);
    expect(labelsFor('prMerged')).toEqual(['Merged child']);
    expect(labelsFor('all')).toHaveLength(5);

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-subsession-filter="prAttention"]',
        )!,
      ),
    );
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-filter="all"]')!,
      ),
    );
    searchQueryState = 'no-such-child';
    renderOverview();
    expect(rowLabels()).toEqual([]);
    expect(
      container!.querySelector('[data-web-shell-subsession-empty]')
        ?.textContent,
    ).toContain('No sub-sessions match the current filter.');

    searchQueryState = 'feature/run';
    renderOverview();
    expect(rowLabels()).toEqual(['Running child']);
  });

  it('shows explicit unknown task delivery on older daemons and errors without hiding session activity', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'active-child',
        workspaceCwd: '/ws/a',
        label: 'Active child',
        parentSessionId: 'parent-1',
        status: 'running',
        hasActivePrompt: true,
      }),
    ];
    workspaceClient.sessionTasks = vi.fn(async () => ({ tasks: [] }));
    renderOverview();
    await flushAsync();

    const row = rowBySessionId('active-child');
    expect(
      row.querySelector('[data-web-shell-subsession-session-status="running"]'),
    ).not.toBeNull();
    const taskBadge = row.querySelector(
      '[data-web-shell-subsession-task-status="unknown"]',
    );
    expect(taskBadge?.getAttribute('data-task-unknown-reason')).toBe(
      'unsupported',
    );
    expect(taskBadge?.textContent).toContain(
      'Unknown (not reported by this daemon)',
    );
    expect(
      container!.querySelector('[data-web-shell-subsession-unsupported-notice]')
        ?.textContent,
    ).toContain('does not report sub-session task status');
    const callsBefore = workspaceClient.sessionTasks!.mock.calls.length;
    renderOverview();
    await flushAsync();
    expect(workspaceClient.sessionTasks!.mock.calls.length).toBe(callsBefore);

    delete workspaceClient.sessionTasks;
    unmountOverview();
    renderOverview();
    await flushAsync();
    expect(
      container!.querySelector('[data-web-shell-subsession-unsupported-notice]')
        ?.textContent,
    ).toContain('does not report sub-session task status');
    expect(
      rowBySessionId('active-child').querySelector(
        '[data-web-shell-subsession-task-status="unknown"]',
      ),
    ).not.toBeNull();

    unmountOverview();
    configureDaemonTasks();
    workspaceClient.sessionTasks = vi.fn(async () => {
      throw new Error('offline');
    });
    renderOverview();
    await flushAsync();
    expect(
      container!.querySelector('[data-web-shell-subsession-unavailable-notice]')
        ?.textContent,
    ).toContain('Task lookup failed for 1 parent sessions');
    expect(
      rowBySessionId('active-child')
        .querySelector('[data-web-shell-subsession-task-status="unknown"]')
        ?.getAttribute('data-task-unknown-reason'),
    ).toBe('unavailable');
  });

  it('confirms batch follow-ups and reports per-item results without treating them as one outcome', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        label: 'Child One',
        parentSessionId: 'parent-1',
        status: 'idle',
      }),
      makeCard({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        label: 'Child Two',
        parentSessionId: 'parent-1',
        status: 'idle',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        status: 'completed',
      }),
      makeTask({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        status: 'completed',
      }),
    ]);
    workspaceClient.sendToSubSession!.mockImplementation(
      async (_caller: string, request: { targetSessionId?: string }) => {
        if (request.targetSessionId === 'child-2') {
          throw new DaemonHttpError(
            400,
            { code: 'invalid_sub_session_target' },
            'Invalid target',
          );
        }
        return { sessionId: request.targetSessionId, taskId: 'task-1' };
      },
    );
    renderOverview();
    await flushAsync();

    act(() => click(selectCheckbox('child-1')));
    act(() => click(selectCheckbox('child-2')));
    expect(
      container!.querySelector('[data-web-shell-subsession-batch-follow-up]')
        ?.textContent,
    ).toContain('Follow up (2)');
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-subsession-batch-follow-up]',
        )!,
      ),
    );
    const dialog = document.querySelector(
      '[data-testid="subsessions-follow-up-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(
      'The same message is sent to 2 sub-sessions.',
    );
    const confirm = document.querySelector(
      '[data-testid="subsessions-follow-up-confirm"]',
    ) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(workspaceClient.sendToSubSession).not.toHaveBeenCalled();

    const textarea = dialog!.querySelector('textarea')!;
    act(() => setTextareaValue(textarea, 'tighten tests'));
    expect(confirm.disabled).toBe(false);
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.sendToSubSession).toHaveBeenCalledTimes(2);
    expect(workspaceClient.sendToSubSession).toHaveBeenNthCalledWith(
      1,
      'current-session',
      { prompt: 'tighten tests', targetSessionId: 'child-1' },
      'client-1',
    );
    expect(workspaceClient.sendToSubSession).toHaveBeenNthCalledWith(
      2,
      'current-session',
      { prompt: 'tighten tests', targetSessionId: 'child-2' },
      'client-1',
    );
    const results = container!.querySelector(
      '[data-web-shell-subsession-batch-results="followUp"]',
    )!;
    expect(document.activeElement).toBe(results);
    expect(results.textContent).toContain('1 of 2 succeeded');
    const items = Array.from(
      results.querySelectorAll('[data-web-shell-subsession-batch-result]'),
    );
    expect(
      items.map((item) =>
        item.getAttribute('data-web-shell-subsession-batch-result'),
      ),
    ).toEqual(['success', 'failure']);
    expect(items[0]!.textContent).toContain('Sent');
    expect(items[1]!.textContent).toContain('Invalid target');
    expect(results.querySelector('[role="status"]')?.textContent).not.toContain(
      'Child One',
    );
    expect(results.querySelector('.sr-only')?.textContent).toContain(
      'Child Two: Failed: Invalid target',
    );
    expect(
      document.querySelector('[data-testid="subsessions-follow-up-dialog"]'),
    ).toBeNull();
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'unchecked',
    );
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'checked',
    );
    workspaceClient.sendToSubSession!.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        { code: 'sub_session_send_refused' },
        'Open the destination worktree session before sending a follow-up.',
      ),
    );
    submitFollowUp('Retry');
    await flushAsync();
    expect(workspaceClient.sendToSubSession).toHaveBeenCalledTimes(3);
    expect(workspaceClient.sendToSubSession).toHaveBeenLastCalledWith(
      'current-session',
      { prompt: 'Retry', targetSessionId: 'child-2' },
      'client-1',
    );
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'unchecked',
    );
    const unknown = container!.querySelector(
      '[data-web-shell-subsession-batch-result="unknown"]',
    );
    expect(unknown?.textContent).toContain('Delivery unknown');
    expect(unknown?.textContent).toContain('Open the destination worktree');
  });

  it('drops drafts and pending stop confirmations on caller changes', async () => {
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-a1')));
    const draft = openFollowUp();
    act(() => setTextareaValue(draft, 'Private to the old caller'));
    connectionState = { ...connectionState, sessionId: 'other' };
    renderOverview();
    expect(
      document.querySelector('[data-testid="subsessions-follow-up-dialog"]'),
    ).toBeNull();
    act(() => click(selectCheckbox('child-a1')));
    expect(openFollowUp().value).toBe('');
    connectionState = { ...connectionState, sessionId: 'third' };
    renderOverview();
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-subsession-row-stop="child-a1"]',
        )!,
      ),
    );
    const stop = '[data-testid="subsessions-stop-dialog"]';
    expect(document.querySelector(stop)).not.toBeNull();
    connectionState = { ...connectionState, clientId: 'client-2' };
    renderOverview();
    expect(document.querySelector(stop)).toBeNull();
    expect(workspaceClient.cancel).not.toHaveBeenCalled();
    expect(workspaceClient.sendToSubSession).not.toHaveBeenCalled();
  });

  it('drops queued sends and late refreshes on unmount', async () => {
    const { send, resolve } = holdFollowUps(6);
    submitFollowUp('Unmount');
    expect(send).toHaveBeenCalledTimes(4);
    unmountOverview();
    resolve();
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(4);
    expect(onRefreshCatalog).not.toHaveBeenCalled();
    expect(onRefreshWorkspace).not.toHaveBeenCalled();
  });

  it('can dismiss in-flight results without cancelling sends or reopening the panel', async () => {
    const { send, resolve } = holdFollowUps(3);
    submitFollowUp('In flight');
    const selector = '[data-web-shell-subsession-batch-results]';
    const dismiss = container!.querySelector(`${selector} button`);
    expect(dismiss?.textContent).toBe('Dismiss');
    act(() => click(dismiss!));
    expect(container!.querySelector(selector)).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Sub-session batch actions',
    );
    resolve();
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(3);
    expect(onRefreshWorkspace).toHaveBeenCalledExactlyOnceWith('/ws/a');
    expect(onRefreshCatalog).toHaveBeenCalledTimes(1);
    expect(
      container!.querySelector(
        '[data-web-shell-subsession-dismissed-announcement]',
      )?.textContent,
    ).toContain('3 of 3 succeeded');
    expect(container!.querySelector(selector)).toBeNull();
    expect(selectCheckbox('child-0').getAttribute('data-state')).toBe(
      'unchecked',
    );
    act(() => click(selectCheckbox('child-0')));
    submitFollowUp('New batch');
    await flushAsync();
    expect(container!.querySelector(selector)?.textContent).toContain(
      '1 of 1 succeeded',
    );
  });

  it.each([
    [
      'caller session',
      () => {
        connectionState = { ...connectionState, sessionId: 'other' };
      },
    ],
    [
      'client id',
      () => {
        connectionState = { ...connectionState, clientId: 'client-2' };
      },
    ],
    [
      'caller workspace',
      () => {
        connectionState = { ...connectionState, workspaceCwd: '/ws/b' };
      },
    ],
    [
      'client instance',
      () => {
        workspaceClient = { ...workspaceClient };
      },
    ],
    [
      'locked workspace',
      () => {
        workspaceCwdState = '/ws/a';
      },
    ],
  ])(
    'does not send queued items or apply late results after %s change',
    async (_name, change) => {
      const { send, resolve } = holdFollowUps(6);
      submitFollowUp('Check');
      expect(container!.textContent).toContain('4 sending · 2 queued');
      expect(send).toHaveBeenCalledTimes(4);
      connectionState = {
        ...connectionState,
        status: 'disconnected',
        capabilities: { ...connectionState.capabilities!, features: [] },
      };
      renderOverview();
      expect(container!.textContent).toContain('4 sending · 2 queued');
      excludedState = new Set(['/ws/b']);
      renderOverview();
      expect(container!.textContent).toContain('4 sending · 2 queued');
      searchQueryState = 'child-0';
      renderOverview();
      expect(container!.textContent).toContain('4 sending · 2 queued');
      searchQueryState = '';
      renderOverview();
      expect(selectCheckbox('child-0').getAttribute('data-state')).toBe(
        'checked',
      );
      change();
      renderOverview();
      resolve();
      await flushAsync();
      expect(send).toHaveBeenCalledTimes(4);
      expect(selectCheckbox('child-0').getAttribute('data-state')).toBe(
        'unchecked',
      );
      expect(onRefreshCatalog).not.toHaveBeenCalled();
      expect(onRefreshWorkspace).not.toHaveBeenCalled();
      expect(
        container!.querySelector('[data-web-shell-subsession-batch-results]'),
      ).toBeNull();
    },
  );

  it('ignores a duplicate confirmation before React commits', async () => {
    const { send, resolve } = holdFollowUps(6);
    const textarea = openFollowUp();
    act(() => setTextareaValue(textarea, 'Check'));
    const confirm = document.querySelector(
      '[data-testid="subsessions-follow-up-confirm"]',
    )!;
    act(() => {
      click(confirm);
      click(confirm);
    });
    expect(send).toHaveBeenCalledTimes(4);
    expect(container!.textContent).toContain('4 sending · 2 queued');
    resolve();
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(6);
    expect(container!.textContent).toContain('6 of 6 succeeded');
  });

  it('restores focus when the queue and in-flight sends settle together', async () => {
    const { resolve } = holdFollowUps(5);
    submitFollowUp('Focus final');
    const results = container!.querySelector(
      '[data-web-shell-subsession-batch-results="followUp"]',
    )!;
    const stop = results.querySelector('button') as HTMLButtonElement;
    stop.focus();
    expect(document.activeElement).toBe(stop);
    resolve();
    await flushAsync();
    expect(container!.textContent).toContain('5 of 5 succeeded');
    expect(document.activeElement).toBe(results);
    expect(results.getAttribute('role')).toBe('region');
    expect(results.getAttribute('aria-label')).toBe('Batch results');
    expect(results.querySelector('[role="status"]')?.textContent).toBe(
      '5 of 5 succeeded',
    );
  });

  it('clears hidden retained failures when select-all is unchecked', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        parentSessionId: 'parent-1',
        workspaceCwd: '/ws/a',
      }),
      makeCard({
        sessionId: 'child-2',
        parentSessionId: 'parent-1',
        workspaceCwd: '/ws/a',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({ sessionId: 'child-1', workspaceCwd: '/ws/a' }),
      makeTask({ sessionId: 'child-2', workspaceCwd: '/ws/a' }),
    ]);
    workspaceClient.sendToSubSession!.mockRejectedValue(
      new DaemonHttpError(
        400,
        { code: 'invalid_sub_session_target' },
        'Invalid target',
      ),
    );
    renderOverview();
    await flushAsync();
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-select-all]')!,
      ),
    );
    submitFollowUp('Fail both');
    await flushAsync();
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'checked',
    );
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'checked',
    );
    searchQueryState = 'child-1';
    renderOverview();
    const selectAll = container!.querySelector(
      '[data-web-shell-subsession-select-all]',
    )!;
    expect(selectAll.getAttribute('aria-label')).toBe(
      'Clear all selections (1 hidden)',
    );
    expect(selectAll.closest('label')?.textContent).toContain('1 hidden');
    act(() => click(selectCheckbox('child-1')));
    expect(selectAll.closest('label')?.textContent).toContain(
      '0 selected (1 hidden)',
    );
    expect(selectAll.getAttribute('aria-label')).toBe(
      'Select all visible sub-sessions',
    );
    const describedBy = selectAll.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe(
      '0 selected (1 hidden)',
    );
    act(() => click(selectCheckbox('child-1')));
    act(() => click(selectAll));
    searchQueryState = '';
    renderOverview();
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'unchecked',
    );
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'unchecked',
    );
    act(() => click(selectCheckbox('child-1')));
    searchQueryState = 'child-1';
    renderOverview();
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  it('names and describes select-all actions for visible selections', async () => {
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-a1')));
    let selectAll = container!.querySelector(
      '[data-web-shell-subsession-select-all]',
    )!;
    expect(selectAll.getAttribute('aria-label')).toBe(
      'Select all visible sub-sessions',
    );
    let describedBy = selectAll.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe(
      '1 selected',
    );
    act(() => click(selectAll));
    selectAll = container!.querySelector(
      '[data-web-shell-subsession-select-all]',
    )!;
    expect(selectAll.getAttribute('aria-label')).toBe('Clear all selections');
    describedBy = selectAll.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe(
      '3 selected',
    );
  });

  it('treats a rechecked failure as a new manual selection', async () => {
    workspaceClient.sendToSubSession!.mockRejectedValueOnce(
      new DaemonUnavailableError(),
    );
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-a1')));
    submitFollowUp('Try once');
    await flushAsync();
    expect(selectCheckbox('child-a1').getAttribute('data-state')).toBe(
      'checked',
    );
    act(() => click(selectCheckbox('child-a1')));
    act(() => click(selectCheckbox('child-a1')));
    searchQueryState = 'child-a1';
    renderOverview();
    expect(selectCheckbox('child-a1').getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  it('retains offline rejections but not a lost response, without automatic retries', async () => {
    const { send, resolve } = holdFollowUps(6);
    send.mockRejectedValueOnce(new TypeError('Lost response'));
    submitFollowUp('Offline check');
    expect(send).toHaveBeenCalledTimes(4);
    send.mockRejectedValue(new DaemonUnavailableError());
    resolve();
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(6);
    expect(container!.textContent).toContain('3 of 6 succeeded');
    expect(
      container!.querySelector(
        '[data-web-shell-subsession-batch-result="unknown"]',
      )?.textContent,
    ).toContain('Lost response');
    expect(
      container!.querySelectorAll(
        '[data-web-shell-subsession-batch-result="failure"]',
      ),
    ).toHaveLength(2);
    expect(selectCheckbox('child-0').getAttribute('data-state')).toBe(
      'unchecked',
    );
    expect(selectCheckbox('child-4').getAttribute('data-state')).toBe(
      'checked',
    );
    expect(selectCheckbox('child-5').getAttribute('data-state')).toBe(
      'checked',
    );
  });

  it('retains other explicit failures when retrying one filtered target', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        parentSessionId: 'parent-1',
        workspaceCwd: '/ws/a',
      }),
      makeCard({
        sessionId: 'child-2',
        parentSessionId: 'parent-1',
        workspaceCwd: '/ws/b',
      }),
      makeCard({
        sessionId: 'child-3',
        parentSessionId: 'parent-1',
        workspaceCwd: '/ws/a',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({ sessionId: 'child-1', workspaceCwd: '/ws/a' }),
      makeTask({ sessionId: 'child-2', workspaceCwd: '/ws/b' }),
      makeTask({ sessionId: 'child-3', workspaceCwd: '/ws/a' }),
    ]);
    const { promise, resolve } = Promise.withResolvers<void>();
    const attempts = new Map<string, number>();
    const send = workspaceClient.sendToSubSession!;
    send.mockImplementation(async (_caller, request) => {
      const target = request.targetSessionId!;
      const attempt = (attempts.get(target) ?? 0) + 1;
      attempts.set(target, attempt);
      if (target === 'child-1') return { sessionId: target };
      if (target === 'child-3' && attempt > 1) {
        return { sessionId: target };
      }
      await promise;
      throw new DaemonHttpError(
        400,
        { code: 'invalid_sub_session_target' },
        'Invalid target',
      );
    });
    renderOverview();
    await flushAsync();
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-select-all]')!,
      ),
    );
    submitFollowUp('Filter check');
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(3);
    searchQueryState = 'child-1';
    renderOverview();
    excludedState = new Set(['/ws/b']);
    renderOverview();
    resolve();
    await flushAsync();
    searchQueryState = '';
    excludedState = new Set();
    renderOverview();
    expect(container!.textContent).toContain('1 of 3 succeeded');
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'unchecked',
    );
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'checked',
    );
    expect(selectCheckbox('child-3').getAttribute('data-state')).toBe(
      'checked',
    );
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-subsession-batch-follow-up]',
        )!,
      ),
    );
    const cancel = Array.from(
      document.querySelectorAll(
        '[data-testid="subsessions-follow-up-dialog"] button',
      ),
    ).find((button) => button.textContent?.includes('Cancel'))!;
    act(() => click(cancel));
    searchQueryState = 'child-1';
    renderOverview();
    searchQueryState = '';
    renderOverview();
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'checked',
    );
    expect(selectCheckbox('child-3').getAttribute('data-state')).toBe(
      'checked',
    );
    searchQueryState = 'child-3';
    renderOverview();
    submitFollowUp('Retry one');
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenLastCalledWith(
      'current-session',
      expect.objectContaining({
        prompt: 'Retry one',
        targetSessionId: 'child-3',
      }),
      'client-1',
    );
    searchQueryState = '';
    renderOverview();
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'checked',
    );
    expect(selectCheckbox('child-3').getAttribute('data-state')).toBe(
      'unchecked',
    );
    connectionState = { ...connectionState, sessionId: 'other' };
    renderOverview();
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  it('adds the target workspace parameter for cross-workspace follow-up', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-b',
        workspaceCwd: '/ws/b',
        label: 'Cross workspace child',
        parentSessionId: 'parent-1',
        status: 'idle',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-b',
        workspaceCwd: '/ws/b',
        status: 'completed',
      }),
    ]);
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-b')));
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-subsession-batch-follow-up]',
        )!,
      ),
    );
    const textarea = document.querySelector(
      '[data-testid="subsessions-follow-up-dialog"] textarea',
    ) as HTMLTextAreaElement;
    act(() => setTextareaValue(textarea, 'continue'));
    act(() =>
      click(
        document.querySelector(
          '[data-testid="subsessions-follow-up-confirm"]',
        )!,
      ),
    );
    await flushAsync();
    expect(workspaceClient.sendToSubSession).toHaveBeenCalledWith(
      'current-session',
      {
        prompt: 'continue',
        targetSessionId: 'child-b',
        workspace: '/ws/b',
      },
      'client-1',
    );
  });

  it('confirms batch stop, uses existing cancel permissions, and reports per-item results', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        label: 'Child One',
        parentSessionId: 'parent-1',
        status: 'running',
        hasActivePrompt: true,
      }),
      makeCard({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        label: 'Child Two',
        parentSessionId: 'parent-1',
        status: 'running',
        hasActivePrompt: true,
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
      makeTask({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
      makeTask({
        sessionId: 'remote-1',
        workspaceCwd: '/remote/ws',
        label: 'Remote child',
        daemonLink: 'devbox',
        workspaceId: 'w1',
        workspaceGeneration: 'g1',
        status: 'running',
      }),
    ]);
    workspaceClient.cancel!.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'child-2') throw new Error('session is not active');
    });
    renderOverview();
    await flushAsync();

    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-select-all]')!,
      ),
    );
    expect(
      container!.querySelector('[data-web-shell-subsession-batch-stop]')
        ?.textContent,
    ).toContain('Stop (2)');
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-batch-stop]')!,
      ),
    );
    const dialog = document.querySelector(
      '[data-testid="subsessions-stop-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(
      'Cancel active turns in 2 selected sub-sessions?',
    );
    expect(workspaceClient.cancel).not.toHaveBeenCalled();
    act(() =>
      click(
        document.querySelector('[data-testid="subsessions-stop-confirm"]')!,
      ),
    );
    await flushAsync();

    expect(workspaceClient.cancel).toHaveBeenCalledTimes(2);
    expect(workspaceClient.cancel).toHaveBeenCalledWith('child-1', undefined);
    expect(workspaceClient.cancel).toHaveBeenCalledWith('child-2', undefined);
    const results = container!.querySelector(
      '[data-web-shell-subsession-batch-results="stop"]',
    )!;
    expect(document.activeElement).toBe(results);
    expect(results.textContent).toContain('1 of 2 succeeded');
    const items = Array.from(
      results.querySelectorAll('[data-web-shell-subsession-batch-result]'),
    );
    expect(
      items.map((item) =>
        item.getAttribute('data-web-shell-subsession-batch-result'),
      ),
    ).toEqual(['success', 'failure']);
    expect(items[0]!.textContent).toContain('Stopped');
    expect(items[1]!.textContent).toContain('session is not active');
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'unchecked',
    );
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'checked',
    );
    expect(selectCheckbox('remote-1').getAttribute('data-state')).toBe(
      'checked',
    );
  });

  it('disables follow-up for missing capability and hides cross-workspace rows when locked', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-b',
        workspaceCwd: '/ws/b',
        label: 'Cross workspace child',
        parentSessionId: 'parent-1',
        status: 'running',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-b',
        workspaceCwd: '/ws/b',
        status: 'running',
      }),
    ]);
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/ws/a',
    };
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-b')));
    const followUp = container!.querySelector(
      '[data-web-shell-subsession-batch-follow-up]',
    ) as HTMLButtonElement;
    expect(followUp.disabled).toBe(true);
    expect(
      container!.querySelector('[data-web-shell-subsession-blocked-note]')
        ?.textContent,
    ).toContain('does not support sub-session follow-ups');

    connectionState.capabilities = {
      features: [...FEATURE_LIST],
      workspaceCwd: '/ws/a',
      workspaces: [{ cwd: '/ws/a', primary: true, trusted: true }],
    };
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-a',
        workspaceCwd: '/ws/a',
        label: 'Locked workspace child',
        parentSessionId: 'parent-1',
        status: 'running',
      }),
      makeCard({
        sessionId: 'child-b',
        workspaceCwd: '/ws/b',
        label: 'Cross workspace child',
        parentSessionId: 'parent-1',
        status: 'running',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-a',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
      makeTask({
        sessionId: 'child-b',
        workspaceCwd: '/ws/b',
        status: 'running',
      }),
    ]);
    workspaceCwdState = '/ws/a';
    renderOverview();
    await flushAsync();
    expect(rowBySessionId('child-a')).not.toBeNull();
    expect(rowBySessionId('child-b')).toBeNull();
  });

  it('renders degraded tracking, interrupted tasks, and lost contact as unknown', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'tracked-child',
        workspaceCwd: '/ws/a',
        label: 'Tracked child',
        parentSessionId: 'parent-1',
        status: 'running',
        hasActivePrompt: true,
      }),
      makeCard({
        sessionId: 'reconnect-child',
        workspaceCwd: '/ws/a',
        label: 'Reconnecting child',
        parentSessionId: 'parent-1',
        status: 'running',
        hasActivePrompt: true,
      }),
      makeCard({
        sessionId: 'interrupted-child',
        workspaceCwd: '/ws/a',
        label: 'Interrupted child',
        parentSessionId: 'parent-1',
        status: 'idle',
      }),
      makeCard({
        sessionId: 'lost-child',
        workspaceCwd: '/ws/a',
        label: 'Lost contact child',
        parentSessionId: 'parent-1',
        status: 'idle',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'tracked-child',
        workspaceCwd: '/ws/a',
        status: 'running',
        trackingStatus: 'no-progress',
      }),
      makeTask({
        sessionId: 'reconnect-child',
        workspaceCwd: '/ws/a',
        status: 'running',
        trackingStatus: 'lost-contact',
      }),
      makeTask({
        sessionId: 'interrupted-child',
        workspaceCwd: '/ws/a',
        status: 'interrupted',
      }),
      makeTask({
        sessionId: 'lost-child',
        workspaceCwd: '/ws/a',
        status: 'failed',
        lostContact: true,
      }),
    ]);
    renderOverview();
    await flushAsync();

    const trackedTask = rowBySessionId('tracked-child').querySelector(
      '[data-web-shell-subsession-task-status="running"]',
    )!;
    expect(trackedTask.getAttribute('data-tracking-status')).toBe(
      'no-progress',
    );
    expect(trackedTask.textContent).toContain('Task: Running');
    expect(trackedTask.textContent).toContain('no progress yet');
    expect(
      trackedTask.querySelector(
        '[data-web-shell-subsession-tracking-status="no-progress"]',
      ),
    ).not.toBeNull();

    const reconnectTask = rowBySessionId('reconnect-child').querySelector(
      '[data-web-shell-subsession-task-status="running"]',
    )!;
    expect(reconnectTask.getAttribute('data-tracking-status')).toBe(
      'lost-contact',
    );
    expect(reconnectTask.textContent).toContain('reconnecting to task stream');
    expect(
      rowBySessionId('reconnect-child').querySelector(
        '[data-web-shell-subsession-task-status="unknown"]',
      ),
    ).toBeNull();

    const interruptedTask = rowBySessionId('interrupted-child').querySelector(
      '[data-web-shell-subsession-task-status="interrupted"]',
    )!;
    expect(interruptedTask.textContent).toContain('Task: Interrupted');
    expect(interruptedTask.getAttribute('data-tracking-status')).toBeNull();

    const lostTask = rowBySessionId('lost-child').querySelector(
      '[data-web-shell-subsession-task-status="unknown"]',
    )!;
    expect(lostTask.getAttribute('data-task-unknown-reason')).toBe(
      'contact-lost',
    );
    expect(lostTask.textContent).toContain('Unknown (contact lost)');
  });

  it('prunes retry selection when a failed row disappears', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    ];
    workspaceClient.sendToSubSession!.mockRejectedValue(
      new DaemonHttpError(404, {}, 'Session not found'),
    );
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    submitFollowUp('Check');
    await flushAsync();
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'checked',
    );
    cardsState = [makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' })];
    renderOverview();
    await flushAsync();
    expect(
      container!.querySelector('[data-web-shell-subsession-row]'),
    ).toBeNull();
    const label = container!
      .querySelector('[data-web-shell-subsession-select-all]')!
      .closest('label')!;
    expect(label.textContent).toContain('0 selected');
    expect(label.textContent).not.toContain('hidden');
  });

  it('prunes manual selections without follow-up capability', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    ];
    connectionState.capabilities = { features: [], workspaceCwd: '/ws/a' };
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    expect(
      container!
        .querySelector('[data-web-shell-subsession-select-all]')!
        .closest('label')?.textContent,
    ).toContain('1 selected');
    cardsState = [makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' })];
    renderOverview();
    await flushAsync();
    const label = container!
      .querySelector('[data-web-shell-subsession-select-all]')!
      .closest('label')!;
    expect(label.textContent).toContain('0 selected');
    expect(label.textContent).not.toContain('hidden');
  });

  it('invalidates the active batch when parentScope changes', async () => {
    cardsState = [
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
      makeCard({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-2',
      }),
    ];
    const { promise, resolve } = Promise.withResolvers<void>();
    const send = workspaceClient.sendToSubSession!;
    send.mockImplementation(async (_caller, request) => {
      await promise;
      return { sessionId: request.targetSessionId };
    });
    renderOverview('en', {
      workspaceCwd: '/ws/a',
      sessionId: 'parent-1',
      tasks: [makeTask({ sessionId: 'child-1', workspaceCwd: '/ws/a' })],
      refresh: vi.fn(),
    });
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    submitFollowUp('Check');
    expect(send).toHaveBeenCalledTimes(1);
    renderOverview('en', {
      workspaceCwd: '/ws/a',
      sessionId: 'parent-2',
      tasks: [makeTask({ sessionId: 'child-2', workspaceCwd: '/ws/a' })],
      refresh: vi.fn(),
    });
    resolve();
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(1);
    expect(onRefreshCatalog).not.toHaveBeenCalled();
    expect(
      container!.querySelector('[data-web-shell-subsession-batch-results]'),
    ).toBeNull();
    expect(
      container!.querySelector(
        '[data-web-shell-subsession-select][data-state="checked"]',
      ),
    ).toBeNull();
  });

  it('prunes retry selection when a row disappears while the batch is in flight', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    ];
    const { promise, resolve } = Promise.withResolvers<void>();
    workspaceClient.sendToSubSession!.mockImplementation(async () => {
      await promise;
      throw new DaemonHttpError(400, {}, 'Invalid target');
    });
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    submitFollowUp('Check');
    expect(workspaceClient.sendToSubSession).toHaveBeenCalledTimes(1);
    cardsState = [makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' })];
    renderOverview();
    await flushAsync();
    resolve();
    await flushAsync();
    await flushAsync();
    const label = container!
      .querySelector('[data-web-shell-subsession-select-all]')!
      .closest('label')!;
    expect(label.textContent).toContain('0 selected');
    expect(label.textContent).not.toContain('hidden');
  });

  it('ignores stop results after scope changes', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
        status: 'running',
        hasActivePrompt: true,
      }),
      makeCard({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
        sourceType: 'standalone',
        status: 'running',
        hasActivePrompt: true,
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
      makeTask({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
    ]);
    const { promise, resolve } = Promise.withResolvers<void>();
    workspaceClient.cancel!.mockImplementation(async () => {
      await promise;
    });
    renderOverview();
    await flushAsync();
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-select-all]')!,
      ),
    );
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-batch-stop]')!,
      ),
    );
    act(() =>
      click(
        document.querySelector('[data-testid="subsessions-stop-confirm"]')!,
      ),
    );
    await flushAsync();
    expect(workspaceClient.cancel).toHaveBeenCalledTimes(2);
    connectionState = { ...connectionState, sessionId: 'other' };
    renderOverview();
    resolve();
    await flushAsync();
    expect(onRefreshCatalog).not.toHaveBeenCalled();
    expect(onRefreshWorkspace).not.toHaveBeenCalled();
    expect(
      container!.querySelector('[data-web-shell-subsession-batch-results]'),
    ).toBeNull();
    act(() => click(selectCheckbox('child-1')));
    const stopButton = container!.querySelector(
      '[data-web-shell-subsession-batch-stop]',
    ) as HTMLButtonElement;
    expect(stopButton.disabled).toBe(false);
  });

  it('keeps selections made after a filter change during an active batch', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
      makeCard({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
      makeCard({
        sessionId: 'child-3',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    ];
    const { promise, resolve } = Promise.withResolvers<void>();
    workspaceClient.sendToSubSession!.mockImplementation(
      async (_caller, request) => {
        await promise;
        return { sessionId: request.targetSessionId };
      },
    );
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    submitFollowUp('First');
    expect(workspaceClient.sendToSubSession).toHaveBeenCalledTimes(1);
    act(() => click(selectCheckbox('child-2')));
    searchQueryState = 'child-';
    renderOverview();
    act(() => click(selectCheckbox('child-3')));
    resolve();
    await flushAsync();
    expect(selectCheckbox('child-2').getAttribute('data-state')).toBe(
      'unchecked',
    );
    expect(selectCheckbox('child-3').getAttribute('data-state')).toBe(
      'checked',
    );
    expect(
      container!
        .querySelector('[data-web-shell-subsession-select-all]')!
        .closest('label')?.textContent,
    ).toContain('1 selected');
  });

  it('ignores duplicate stop confirmation before React commits', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
        status: 'running',
        hasActivePrompt: true,
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
    ]);
    const { promise, resolve } = Promise.withResolvers<void>();
    workspaceClient.cancel!.mockImplementation(async () => {
      await promise;
    });
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-batch-stop]')!,
      ),
    );
    const confirm = document.querySelector(
      '[data-testid="subsessions-stop-confirm"]',
    )!;
    act(() => {
      click(confirm);
      click(confirm);
    });
    await flushAsync();
    expect(workspaceClient.cancel).toHaveBeenCalledTimes(1);
    resolve();
    await flushAsync();
  });

  it('preserves selection while parentScope tasks are temporarily unavailable', async () => {
    cardsState = [
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    ];
    const scope = {
      workspaceCwd: '/ws/a',
      sessionId: 'parent-1',
      tasks: [makeTask({ sessionId: 'child-1', workspaceCwd: '/ws/a' })],
      refresh: vi.fn(),
    };
    renderOverview('en', scope);
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    connectionState = { ...connectionState, status: 'disconnected' };
    renderOverview('en', { ...scope, tasks: [] });
    expect(
      container!.querySelector('[data-web-shell-subsession-row]'),
    ).toBeNull();
    connectionState = { ...connectionState, status: 'connected' };
    renderOverview('en', scope);
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'checked',
    );
  });

  it('preserves parent-scope retry selection while capability refreshes', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    ];
    const scope = {
      workspaceCwd: '/ws/a',
      sessionId: 'parent-1',
      tasks: [makeTask({ sessionId: 'child-1', workspaceCwd: '/ws/a' })],
      refresh: vi.fn(),
    };
    workspaceClient.sendToSubSession!.mockRejectedValue(
      new DaemonHttpError(400, {}, 'Invalid target'),
    );
    renderOverview('en', scope);
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    submitFollowUp('Check');
    await flushAsync();
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'checked',
    );
    const originalCapabilities = connectionState.capabilities!;
    connectionState = {
      ...connectionState,
      capabilities: { ...originalCapabilities, features: [] },
    };
    renderOverview('en', { ...scope, tasks: [] });
    expect(
      container!.querySelector('[data-web-shell-subsession-row]'),
    ).toBeNull();
    expect(
      container!
        .querySelector('[data-web-shell-subsession-select-all]')!
        .closest('label')?.textContent,
    ).toContain('1 hidden');
    connectionState = {
      ...connectionState,
      capabilities: originalCapabilities,
    };
    renderOverview('en', scope);
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'checked',
    );
  });

  it('announces dismissed failure targets with labels', async () => {
    cardsState = Array.from({ length: 2 }, (_, i) =>
      makeCard({
        sessionId: `child-${i}`,
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    );
    const { promise, resolve } = Promise.withResolvers<void>();
    workspaceClient.sendToSubSession!.mockImplementation(async () => {
      await promise;
      throw new DaemonHttpError(400, {}, 'Invalid target');
    });
    renderOverview();
    await flushAsync();
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-select-all]')!,
      ),
    );
    submitFollowUp('Fail later');
    const results = container!.querySelector(
      '[data-web-shell-subsession-batch-results="followUp"]',
    )!;
    act(() => click(results.querySelector('button')!));
    resolve();
    await flushAsync();
    const announcement = container!.querySelector(
      '[data-web-shell-subsession-dismissed-announcement]',
    );
    expect(announcement?.textContent).toContain('0 of 2 succeeded');
    expect(announcement?.textContent).toContain(
      'child-0: Failed: Invalid target',
    );
    expect(announcement?.textContent).toContain(
      'child-1: Failed: Invalid target',
    );
  });

  it('clears hidden retry selections when no rows are visible', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    ];
    workspaceClient.sendToSubSession!.mockRejectedValue(
      new DaemonHttpError(400, {}, 'Invalid target'),
    );
    renderOverview();
    await flushAsync();
    act(() => click(selectCheckbox('child-1')));
    submitFollowUp('Fail');
    await flushAsync();
    searchQueryState = 'no-match';
    renderOverview();
    const selectAll = container!.querySelector(
      '[data-web-shell-subsession-select-all]',
    ) as HTMLButtonElement;
    expect(selectAll.hasAttribute('disabled')).toBe(false);
    expect(selectAll.getAttribute('aria-label')).toBe(
      'Clear all selections (1 hidden)',
    );
    expect(selectAll.getAttribute('data-state')).toBe('checked');
    act(() => click(selectAll));
    searchQueryState = '';
    renderOverview();
    expect(selectCheckbox('child-1').getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  it('announces how many queued sends were stopped', async () => {
    const { send, resolve } = holdFollowUps(7);
    submitFollowUp('Stop queue');
    expect(send).toHaveBeenCalledTimes(4);
    const results = container!.querySelector(
      '[data-web-shell-subsession-batch-results="followUp"]',
    )!;
    expect(results.textContent).toContain('4 sending · 3 queued');
    act(() => click(results.querySelector('button')!));
    resolve();
    await flushAsync();
    const status = results.querySelector('[role="status"]')?.textContent ?? '';
    expect(status).toContain('4 of 7 succeeded');
    expect(status).toContain('3 not sent');
  });

  it('localizes dismissed announcements after a language change', async () => {
    const { resolve } = holdFollowUps(2);
    submitFollowUp('In flight');
    const results = container!.querySelector(
      '[data-web-shell-subsession-batch-results="followUp"]',
    )!;
    act(() => click(results.querySelector('button')!));
    renderOverview('zh-CN');
    resolve();
    await flushAsync();
    expect(
      container!.querySelector(
        '[data-web-shell-subsession-dismissed-announcement]',
      )?.textContent,
    ).toContain('2/2 个成功');
  });

  it('caps the completion announcement to attention targets', async () => {
    cardsState = Array.from({ length: 6 }, (_, i) =>
      makeCard({
        sessionId: `child-${i}`,
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-1',
      }),
    );
    workspaceClient.sendToSubSession!.mockRejectedValue(
      new DaemonHttpError(400, {}, 'Rejected'),
    );
    renderOverview();
    await flushAsync();
    act(() =>
      click(
        container!.querySelector('[data-web-shell-subsession-select-all]')!,
      ),
    );
    submitFollowUp('All fail');
    await flushAsync();
    const results = container!.querySelector(
      '[data-web-shell-subsession-batch-results="followUp"]',
    )!;
    const announcement = results.querySelector('.sr-only')!.textContent ?? '';
    expect(announcement).toContain('and 1 more');
    expect(announcement.match(/Rejected/g)).toHaveLength(5);
  });

  it('renders Chinese component copy for labels, filters, unknown reasons, and actions', async () => {
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        label: '子任务一',
        parentSessionId: 'parent-1',
        status: 'running',
      }),
      makeCard({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        label: '子任务二',
        parentSessionId: 'parent-1',
        status: 'running',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        status: 'running',
        trackingStatus: 'lost-contact',
      }),
    ]);
    renderOverview('zh-CN');
    await flushAsync();
    const rowText = rowBySessionId('child-1').textContent ?? '';
    expect(rowText).toContain('会话');
    expect(rowText).toContain('运行中');
    expect(rowText).toContain('任务');
    expect(rowText).toContain('未知（无任务记录）');
    expect(rowBySessionId('child-2').textContent).toContain('正在重连任务流');
    const text = container!.textContent ?? '';
    expect(text).toContain('待交互');
    expect(text).toContain('追派');
    expect(text).toContain('停止');
    expect(
      rowBySessionId('child-1')
        .querySelector('[data-web-shell-subsession-open-panel]')
        ?.getAttribute('aria-label'),
    ).toBe('在右侧打开');
  });

  it('refreshes only active parent task lists on the fallback poll and on daemon task events', async () => {
    vi.useFakeTimers();
    cardsState = [
      makeCard({ sessionId: 'parent-1', workspaceCwd: '/ws/a' }),
      makeCard({ sessionId: 'parent-2', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        label: 'Active child',
        parentSessionId: 'parent-1',
        status: 'running',
      }),
      makeCard({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        label: 'Idle child',
        parentSessionId: 'parent-2',
        status: 'idle',
      }),
    ];
    tasksByParent.set('parent-1', [
      makeTask({
        sessionId: 'child-1',
        workspaceCwd: '/ws/a',
        status: 'running',
      }),
    ]);
    tasksByParent.set('parent-2', [
      makeTask({
        sessionId: 'child-2',
        workspaceCwd: '/ws/a',
        status: 'completed',
      }),
    ]);
    renderOverview();
    await flushAsync();
    expect(
      workspaceClient.sessionTasks!.mock.calls.map((call) => call[0]).sort(),
    ).toEqual(['parent-1', 'parent-2']);
    workspaceClient.sessionTasks!.mockClear();

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      workspaceClient.sessionTasks!.mock.calls.map((call) => call[0]),
    ).toEqual(['parent-1']);
    expect(workspaceClient.sessionTasks).not.toHaveBeenCalledWith(
      'child-1',
      expect.anything(),
      expect.anything(),
    );

    workspaceClient.sessionTasks!.mockClear();
    signalsState = { subSessionTaskVersions: { 'parent-2': 1 } };
    renderOverview();
    await flushAsync();
    expect(
      workspaceClient.sessionTasks!.mock.calls.map((call) => call[0]),
    ).toEqual(['parent-2']);
  });
});
