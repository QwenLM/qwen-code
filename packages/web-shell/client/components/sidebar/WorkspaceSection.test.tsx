// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import type {
  DaemonClient,
  DaemonSessionGroupCatalog,
  DaemonSessionSearchResult,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { WorkspaceSessionStats } from './workspaceOverviewModel';
import type { SessionTreeRenderOptions } from './sessionTree';

const {
  workspaceGit,
  workspaceGitBranches,
  workspaceGitCheckout,
  pickerWorkspaceClient,
} = vi.hoisted(() => {
  const workspaceGit = vi.fn();
  const workspaceGitBranches = vi.fn();
  const workspaceGitCheckout = vi.fn();
  // A stable client so the popover's memoized workspace handle (and thus its
  // fetch effect) stays referentially stable across renders.
  const pickerWorkspaceClient = {
    workspaceByCwd: () => ({
      workspaceGit,
      workspaceGitBranches,
      workspaceGitCheckout,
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
  return {
    workspaceGit,
    workspaceGitBranches,
    workspaceGitCheckout,
    pickerWorkspaceClient,
  };
});

// Mock useWorkspace so BranchPickerPopover can render without a real provider.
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

import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';

// A stable client whose `workspaceByCwd` always returns the same `workspaceGit`
// mock, so call assertions accumulate regardless of how often the component
// re-resolves the workspace handle.
function makeClient(): DaemonClient {
  return {
    workspaceByCwd: vi.fn(() => ({
      workspaceGit,
      workspaceGitBranches,
      workspaceGitCheckout,
      workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
      workspaceGitPush: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      workspaceGitPull: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    })),
  } as unknown as DaemonClient;
}

const { I18nProvider } = await import('../../i18n');
const { SidebarHoverSuppressionContext } = await import(
  './sidebar-hover-suppression'
);
const { WorkspaceSection } = await import('./WorkspaceSection');
const { readWorkspaceExpanded, writeWorkspaceExpanded } = await import(
  './workspaceExpansion'
);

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

const trustedWorkspace: DaemonWorkspaceCapability = {
  id: 'primary',
  cwd: '/tmp/project',
  primary: true,
  trusted: true,
  removable: false,
};

const untrustedWorkspace: DaemonWorkspaceCapability = {
  id: 'danger',
  cwd: '/tmp/danger',
  primary: false,
  trusted: false,
  removable: true,
};

let root: Root;
let container: HTMLDivElement;

function renderSection(
  overrides: Partial<{
    workspace: DaemonWorkspaceCapability;
    client: DaemonClient;
    reloadToken: number;
    expanded: boolean;
    temporarilyCollapsed: boolean;
    expansionRequest: { scope: string; expanded: boolean };
    sourceType: string;
    channelGroupingEnabled: boolean;
    organizationEnabled: boolean;
    sessionCatalogRequestsEnabled: boolean;
    sessionGroupCatalog: DaemonSessionGroupCatalog;
    sessionLiveStateEnabled: boolean;
    overviewEnabled: boolean;
    overviewMenuOpen: boolean;
    renderHeader: (expanded: boolean) => ReactNode;
    headerActions: (
      visible: boolean,
      context: { overview: unknown; gitBranch: string | null | undefined },
    ) => ReactNode;
    sessionStats: WorkspaceSessionStats | null;
    renderSessions: boolean;
    excludePinned: boolean;
    limitSessions: boolean;
    activeSessionId: string;
    isSessionUnread: (session: DaemonSessionSummary) => boolean;
    editingSessionId: string;
    searchQuery: string;
    gitBranchWanted: boolean;
    untitledSessionLabel: string;
    renderSession: (
      session: DaemonSessionSummary,
      options?: {
        searchSnippet?: string | undefined;
        tree?: SessionTreeRenderOptions;
      },
    ) => ReactNode;
    onOpenPathLocally: (cwd: string) => Promise<void>;
    onOpenTerminalLocally: (cwd: string) => Promise<void>;
    onOpenGitDiff: (workspaceCwd: string) => void;
    onOpenCommit: (workspaceCwd: string) => void;
    selectionToggle: React.ComponentProps<
      typeof WorkspaceSection
    >['selectionToggle'];
  }> = {},
  hoverSuppressed = false,
): void {
  act(() => {
    root.render(
      <SidebarHoverSuppressionContext.Provider value={hoverSuppressed}>
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={overrides.workspace ?? trustedWorkspace}
            client={overrides.client ?? makeClient()}
            reloadToken={overrides.reloadToken ?? 0}
            expanded={overrides.expanded}
            temporarilyCollapsed={overrides.temporarilyCollapsed}
            expansionRequest={overrides.expansionRequest}
            untrustedLabel="Untrusted"
            readOnlyLabel="Read-only"
            trustToOpenLabel="Trust to open"
            noSessionsLabel="No sessions"
            loadErrorLabel="Load failed"
            untitledSessionLabel={overrides.untitledSessionLabel}
            organizationEnabled={overrides.organizationEnabled ?? false}
            sessionCatalogRequestsEnabled={
              overrides.sessionCatalogRequestsEnabled
            }
            sessionGroupCatalog={overrides.sessionGroupCatalog}
            sessionLiveStateEnabled={overrides.sessionLiveStateEnabled}
            excludePinned={overrides.excludePinned}
            limitSessions={overrides.limitSessions}
            activeSessionId={overrides.activeSessionId}
            isSessionUnread={overrides.isSessionUnread}
            editingSessionId={overrides.editingSessionId}
            searchQuery={overrides.searchQuery}
            sourceType={overrides.sourceType}
            channelGroupingEnabled={overrides.channelGroupingEnabled}
            ungroupedLabel="Ungrouped"
            renderSession={
              overrides.renderSession ??
              ((session: DaemonSessionSummary): ReactNode => (
                <div key={session.sessionId}>{session.displayName}</div>
              ))
            }
            overviewEnabled={overrides.overviewEnabled}
            overviewMenuOpen={overrides.overviewMenuOpen}
            renderHeader={overrides.renderHeader}
            headerActions={overrides.headerActions}
            selectionToggle={overrides.selectionToggle}
            sessionStats={overrides.sessionStats}
            renderSessions={overrides.renderSessions}
            gitBranchWanted={overrides.gitBranchWanted}
            onOpenPathLocally={overrides.onOpenPathLocally}
            onOpenTerminalLocally={overrides.onOpenTerminalLocally}
            onOpenGitDiff={overrides.onOpenGitDiff}
            onOpenCommit={overrides.onOpenCommit}
          />
        </I18nProvider>
      </SidebarHoverSuppressionContext.Provider>,
    );
  });
}

/** A client whose facet calls are observable, for the overview gating tests. */
function makeOverviewClient(
  sessions: DaemonSessionSummary[] = [],
): DaemonClient & { workspaceMcp: ReturnType<typeof vi.fn> } {
  const workspaceMcp = vi.fn().mockResolvedValue({
    v: 1,
    workspaceCwd: '/tmp/project',
    initialized: true,
    discoveryState: 'completed',
    servers: [],
  });
  const client = {
    workspaceMcp,
    workspaceByCwd: vi.fn(() => ({
      workspaceGit,
      workspaceMcp,
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    })),
  };
  return client as unknown as DaemonClient & {
    workspaceMcp: ReturnType<typeof vi.fn>;
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function gitChip(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-web-shell-git-branch]');
}

/** Open the workspace hover popover (300 ms delay) and return its dialog. */
async function openDetailsDialog(keepFakeTimers = false): Promise<HTMLElement> {
  vi.useFakeTimers();
  const headerRow = container.querySelector<HTMLElement>(
    '[class*="headerRow"]',
  );
  await act(async () => {
    headerRow?.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
  if (!keepFakeTimers) vi.useRealTimers();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog).not.toBeNull();
  return dialog!;
}

function sessionCounts(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    '[data-web-shell-workspace-sessions]',
  );
}

function sessionCount(kind: 'Running' | 'Attention' | 'Total'): string | null {
  return (
    sessionCounts()?.querySelector<HTMLElement>(`[class*="Count${kind}"]`)
      ?.textContent ?? null
  );
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  workspaceGit.mockReset();
  workspaceGitBranches.mockReset();
  workspaceGitBranches.mockResolvedValue({
    v: 1,
    workspaceCwd: '/tmp/project',
    available: true,
    local: [],
    remote: [],
    tags: [],
    recent: [],
    head: 'main',
    detached: false,
  });
  workspaceGitCheckout.mockReset();
  workspaceGitCheckout.mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('WorkspaceSection label', () => {
  it('prefers the workspace display name over the cwd basename', () => {
    renderSection({
      workspace: {
        ...trustedWorkspace,
        displayName: 'Payments API',
      },
    });

    expect(container.textContent).toContain('Payments API');
    expect(container.textContent).not.toContain('project');
  });

  it('labels a nameless session instead of showing its id', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: '550e8400-e29b-41d4-a716-446655440000',
          displayName: '',
          createdAt: '2026-01-01T00:00:00.000Z',
        } as DaemonSessionSummary,
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
      untitledSessionLabel: 'Untitled session',
    });
    await flush();

    const row = container.querySelector<HTMLElement>('[role="note"]');
    if (!row) throw new Error('read-only row was not rendered');
    expect(row.textContent).toBe('Untitled session');
    expect(row.textContent).not.toContain('550e8400');
    // The visible text drops the id; the accessible name keeps it so two
    // untitled read-only rows are not announced identically.
    expect(row.getAttribute('aria-label')).toContain('550e8400');
  });

  it('shows read-only session details from row hover', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-1',
          displayName: 'A very long session name',
          createdAt: '2026-01-01T00:00:00.000Z',
        } as DaemonSessionSummary,
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    });
    await flush();

    expect(
      container.querySelector('[title="A very long session name"]'),
    ).toBeNull();
    const row = container.querySelector<HTMLElement>('[role="note"]');
    if (!row) throw new Error('read-only row was not rendered');
    expect(row.tabIndex).toBe(-1);
    vi.useFakeTimers();
    act(() => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    const tooltip = document.querySelector('[role="dialog"]');
    expect(tooltip?.textContent).toContain('A very long session name');
    expect(tooltip?.textContent).toContain('danger');
    expect(tooltip?.querySelector('[title="/tmp/danger"]')).not.toBeNull();
    vi.useRealTimers();
  });

  it('passes readOnly to untrusted row hover details so autofix PR buttons never appear', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-untrusted-pr',
          displayName: 'Untrusted PR session',
          workspaceCwd: '/tmp/danger',
          createdAt: '2026-01-01T00:00:00.000Z',
          prs: [
            {
              number: 77,
              url: 'https://github.com/o/r/pull/77',
              state: 'open',
            },
          ],
        } as DaemonSessionSummary,
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const permissiveCtx: AutofixPrContextValue = {
      watchIndex: new Map(),
      lists: new Map([['', { available: true, watches: [] }]]),
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={permissiveCtx}>
            <WorkspaceSection
              workspace={untrustedWorkspace}
              client={client}
              expanded
              onToggle={() => {}}
              onNewSession={() => {}}
              onSelectSession={() => {}}
              activeSessionId={undefined}
              renderSessionRow={() => null}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();

    const row = container.querySelector<HTMLElement>('[role="note"]');
    if (!row) throw new Error('read-only row was not rendered');
    vi.useFakeTimers();
    act(() => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    const tooltip = document.querySelector('[role="dialog"]');
    expect(tooltip?.textContent).toContain('Pull Request #77');
    expect(
      tooltip?.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();
    // Positive control: the exact same permissiveCtx renders Autofix when readOnly is absent.
    const { SessionDetailsTooltip } = await import('./SessionDetailsTooltip');
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={permissiveCtx}>
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-trusted-pr',
                workspaceCwd: '/tmp/danger',
                clientCount: 1,
                prs: [
                  {
                    number: 77,
                    url: 'https://github.com/o/r/pull/77',
                    state: 'open',
                  },
                ],
              }}
              label="Trusted PR session"
              time=""
              completedUnread={false}
            >
              <button type="button">Trusted PR session</button>
            </SessionDetailsTooltip>
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    const trustedTrigger = container.querySelector<HTMLElement>('button')!;
    act(() => {
      trustedTrigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(
      document.querySelector('[data-testid="autofix-pr-action"]')?.textContent,
    ).toBe('Autofix');
    vi.useRealTimers();
  });

  it('suppresses queued and existing read-only hover details and restores them', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'readonly-hover',
              displayName: 'Read-only detail',
              workspaceCwd: '/tmp/second',
              createdAt: '2026-01-01T00:00:00.000Z',
            } as DaemonSessionSummary,
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const overrides = {
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    };
    renderSection(overrides, true);
    await flush();
    const row = container.querySelector<HTMLElement>('[role="note"]');
    expect(row).not.toBeNull();
    const hover = () => {
      act(() => {
        row!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
      });
    };
    vi.useFakeTimers();
    hover();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    renderSection(overrides, false);
    hover();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    renderSection(overrides, true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    renderSection(overrides, false);
    hover();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('restores and writes the workspace expansion preference', () => {
    writeWorkspaceExpanded(trustedWorkspace.id, false);
    renderSection();

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(readWorkspaceExpanded(trustedWorkspace.id)).toBe(true);
  });

  it('does not render sessions loaded for the previous source', async () => {
    let resolveChannel: (page: {
      sessions: DaemonSessionSummary[];
    }) => void = () => {};
    const channelPage = new Promise<{ sessions: DaemonSessionSummary[] }>(
      (resolve) => {
        resolveChannel = resolve;
      },
    );
    let resolveDefault: (page: {
      sessions: DaemonSessionSummary[];
    }) => void = () => {};
    const defaultPage = new Promise<{ sessions: DaemonSessionSummary[] }>(
      (resolve) => {
        resolveDefault = resolve;
      },
    );
    const listWorkspaceSessionsPage = vi.fn(
      (options?: { sourceType?: string }) =>
        options?.sourceType === 'channel' ? channelPage : defaultPage,
    );
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    // Switch to the channel source while the default request is still in
    // flight. The catalog store keeps one snapshot per query, so the sources
    // cannot clobber each other.
    renderSection({ client, expanded: true, sourceType: 'default' });
    renderSection({ client, expanded: true, sourceType: 'channel' });
    expect(container.textContent).not.toContain('Task session');

    // The pre-switch default response settles AFTER the switch; it belongs
    // to the default source's catalog entry and must not clobber the
    // channel list now on screen.
    resolveDefault({
      sessions: [
        {
          sessionId: 'task-session',
          displayName: 'Task session',
          sourceType: 'default',
        },
      ],
    });
    await flush();
    expect(container.textContent).not.toContain('Task session');

    resolveChannel({
      sessions: [
        {
          sessionId: 'channel-session',
          displayName: 'Channel session',
          sourceType: 'channel',
        },
      ],
    });
    await flush();
    expect(container.textContent).toContain('Channel session');
  });

  it('does not carry a load error across a source switch', async () => {
    const listWorkspaceSessionsPage = vi.fn(
      (options?: { sourceType?: string }) =>
        options?.sourceType === 'channel'
          ? new Promise<{ sessions: DaemonSessionSummary[] }>(() => {})
          : Promise.reject(new Error('tasks unavailable')),
    );
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true, sourceType: 'default' });
    await flush();
    expect(container.textContent).toContain('Load failed');

    renderSection({ client, expanded: true, sourceType: 'channel' });
    await flush();
    expect(container.textContent).not.toContain('Load failed');
    // The switch must actually initiate the new source's fetch, not leave the
    // section stuck on the failed tasks load.
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      expect.objectContaining({ sourceType: 'channel' }),
    );
    expect(
      listWorkspaceSessionsPage.mock.calls.filter(
        ([options]) =>
          (options as { sourceType?: string } | undefined)?.sourceType ===
          'channel',
      ),
    ).toHaveLength(1);
  });

  it('does not flash the empty notice while a fresh source settles', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn(
          () => new Promise<{ sessions: DaemonSessionSummary[] }>(() => {}),
        ),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true, sourceType: 'channel' });
    await flush();

    // The new query key's fetch is in flight with no settled page yet, so
    // the section renders nothing instead of "No sessions" for the
    // round-trip.
    expect(container.textContent).not.toContain('No sessions');
  });

  it('groups a secondary workspace with its own channel catalog', async () => {
    const listSessionGroups = vi.fn().mockResolvedValue({
      groups: [
        {
          id: 'organization-group',
          name: 'Organization group',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'ding-session',
              displayName: 'DingTalk secondary',
              sourceType: 'channel',
              sourceId: 'secondary-ding',
              groupId: 'organization-group',
            },
            {
              sessionId: 'feishu-session',
              displayName: 'Feishu secondary',
              sourceType: 'channel',
              sourceId: 'secondary-feishu',
              // Channel mode must keep pinned rows inside their platform
              // section (excludePinned is off for the channel source).
              isPinned: true,
            },
          ],
        }),
        listSessionGroups,
        workspaceChannelTypes: vi.fn().mockResolvedValue([
          {
            type: 'dingtalk',
            displayName: 'DingTalk',
            manageable: true,
            fields: [],
          },
          {
            type: 'feishu',
            displayName: 'Feishu',
            manageable: true,
            fields: [],
          },
        ]),
        workspaceChannels: vi.fn().mockResolvedValue({
          revision: '1',
          instances: {
            'secondary-ding': {
              name: 'secondary-ding',
              config: { type: 'dingtalk' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'connected' },
            },
            'secondary-feishu': {
              name: 'secondary-feishu',
              config: { type: 'feishu' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'connected' },
            },
          },
        }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      workspace: { ...trustedWorkspace, primary: false },
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      organizationEnabled: true,
    });
    await flush();

    expect(
      container.querySelector('section[aria-label="DingTalk"]')?.textContent,
    ).toContain('DingTalk secondary');
    expect(
      container.querySelector('section[aria-label="Feishu"]')?.textContent,
    ).toContain('Feishu secondary');
    expect(
      container.querySelector('section[aria-label="Organization group"]'),
    ).toBeNull();
    // Channel mode discards the organization sections, so the catalog fetch
    // must be skipped too, mirroring the sidebar's own org prefetch gates.
    expect(listSessionGroups).not.toHaveBeenCalled();
  });

  it('never bypasses a fenced group catalog for a global reload token', async () => {
    const listSessionGroups = vi
      .fn()
      .mockResolvedValue({ groups: [], colorOptions: [] });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
        listSessionGroups,
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sessionLiveStateEnabled: true,
      reloadToken: 0,
    });
    await flush();
    expect(listSessionGroups).not.toHaveBeenCalled();

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sessionLiveStateEnabled: true,
      reloadToken: 1,
    });
    await flush();
    expect(listSessionGroups).not.toHaveBeenCalled();
  });

  it('defers legacy catalog requests until capability discovery completes', async () => {
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValue({ sessions: [] });
    const listSessionGroups = vi
      .fn()
      .mockResolvedValue({ groups: [], colorOptions: [] });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups,
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sessionCatalogRequestsEnabled: false,
    });
    await flush();
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(listSessionGroups).not.toHaveBeenCalled();

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sessionCatalogRequestsEnabled: true,
    });
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(listSessionGroups).toHaveBeenCalledTimes(1);
  });

  it('renders channel sessions flat while the channel catalog failed to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'ding-session',
              displayName: 'DingTalk session',
              sourceType: 'channel',
              sourceId: 'ding-one',
              groupId: 'organization-group',
            },
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [
            {
              id: 'organization-group',
              name: 'Organization group',
              color: 'blue',
              order: 0,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
        workspaceChannelTypes: vi.fn().mockRejectedValue(new Error('boom')),
        workspaceChannels: vi.fn().mockRejectedValue(new Error('boom')),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      organizationEnabled: true,
    });
    await flush();

    // Without a catalog the channel list is not groupable yet; it must stay
    // flat instead of falling through to organization groups, which would
    // invert the "channel grouping overrides user groups" precedence.
    expect(container.textContent).toContain('DingTalk session');
    expect(
      container.querySelector('section[aria-label="Organization group"]'),
    ).toBeNull();
    warn.mockRestore();
  });

  it('ignores a stale channel catalog response', async () => {
    let resolveStale!: (value: {
      revision: string;
      instances: Record<string, unknown>;
    }) => void;
    const staleSnapshot = new Promise<{
      revision: string;
      instances: Record<string, unknown>;
    }>((resolve) => {
      resolveStale = resolve;
    });
    const workspaceChannelTypes = vi.fn().mockResolvedValue([
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
      {
        type: 'feishu',
        displayName: 'Feishu',
        manageable: true,
        fields: [],
      },
    ]);
    const workspaceChannels = vi
      .fn()
      .mockReturnValueOnce(staleSnapshot)
      .mockResolvedValue({
        revision: 'new',
        instances: {
          instance: {
            name: 'instance',
            config: { type: 'feishu' },
            secrets: {},
            startsWithServe: false,
          },
        },
      });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'channel-session',
              displayName: 'Channel session',
              sourceType: 'channel',
              sourceId: 'instance',
            },
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        workspaceChannelTypes,
        workspaceChannels,
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      reloadToken: 0,
    });
    await flush();
    renderSection({
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      reloadToken: 1,
    });
    await flush();
    expect(
      container.querySelector('section[aria-label="Feishu"]'),
    ).not.toBeNull();

    resolveStale({
      revision: 'old',
      instances: {
        instance: {
          name: 'instance',
          config: { type: 'dingtalk' },
        },
      },
    });
    await flush();

    expect(
      container.querySelector('section[aria-label="Feishu"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="DingTalk"]'),
    ).toBeNull();
  });

  it('refreshes the channel catalog on the session poll tick', async () => {
    const workspaceChannelTypes = vi.fn().mockResolvedValue([
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ]);
    const workspaceChannels = vi.fn().mockResolvedValue({
      revision: '1',
      instances: {},
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        workspaceChannelTypes,
        workspaceChannels,
      })),
    } as unknown as DaemonClient;
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    renderSection({
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
    });
    await flush();
    expect(workspaceChannelTypes).toHaveBeenCalledTimes(1);

    const poll = setIntervalSpy.mock.calls.findLast(
      ([, timeout]) => timeout === 10_000,
    );
    expect(poll).toBeDefined();
    await act(async () => {
      const callback = poll![0];
      expect(callback).toBeTypeOf('function');
      if (typeof callback === 'function') callback();
      await Promise.resolve();
    });
    await flush();

    expect(workspaceChannelTypes).toHaveBeenCalledTimes(2);

    // Background tabs skip the tick entirely, matching the sibling pollers.
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    await act(async () => {
      const callback = poll![0];
      if (typeof callback === 'function') callback();
      await Promise.resolve();
    });
    await flush();
    expect(workspaceChannelTypes).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, 'visibilityState', {
      value: originalVisibility,
      configurable: true,
    });
    setIntervalSpy.mockRestore();
  });
});

describe('WorkspaceSection session loading', () => {
  it('groups scheduled-task runs without a session-organization capability', async () => {
    const sessions = [
      {
        sessionId: 'run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
      {
        sessionId: 'run-2',
        displayName: 'Review PRs · 08-31 08:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
      {
        sessionId: 'ordinary',
        displayName: 'Ordinary session',
        sourceType: 'default',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true, sourceType: 'default' });
    await flush();

    const taskGroup = container.querySelector(
      'section[aria-label="Review PRs"]',
    );
    expect(taskGroup).not.toBeNull();
    expect(
      taskGroup?.querySelector('[data-web-shell-scheduled-task-group]'),
    ).not.toBeNull();
    expect(taskGroup?.textContent).toContain('Review PRs · 08-31 09:30');
    expect(taskGroup?.textContent).toContain('Review PRs · 08-31 08:30');
    expect(
      container.querySelector('section[aria-label="Ungrouped"]')?.textContent,
    ).toContain('Ordinary session');
    expect(
      container.querySelector('section[aria-label="Ungrouped"]')?.textContent,
    ).not.toContain('Review PRs ·');
  });

  it('forms the scheduled-task section while organization is enabled', async () => {
    const sessions = [
      {
        sessionId: 'run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
      {
        sessionId: 'ordinary',
        displayName: 'Ordinary session',
        sourceType: 'default',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      sourceType: 'default',
      organizationEnabled: true,
    });
    await flush();

    const taskGroup = container.querySelector(
      'section[aria-label="Review PRs"]',
    );
    expect(taskGroup).not.toBeNull();
    expect(
      taskGroup?.querySelector('[data-web-shell-scheduled-task-group]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="Ungrouped"]')?.textContent,
    ).toContain('Ordinary session');
  });

  it('keeps a manually grouped scheduled-task run under its manual group', async () => {
    const sessions = [
      {
        sessionId: 'run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
        groupId: 'manual-1',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [{ id: 'manual-1', name: 'My group', color: 'blue' }],
        }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      sourceType: 'default',
      organizationEnabled: true,
    });
    await flush();

    const manualGroup = container.querySelector(
      'section[aria-label="My group"]',
    );
    expect(manualGroup).not.toBeNull();
    expect(manualGroup?.textContent).toContain('Review PRs · 08-31 09:30');
    expect(
      container.querySelector('[data-web-shell-scheduled-task-group]'),
    ).toBeNull();
  });

  it('keeps scheduled-task runs read-only in an untrusted workspace', async () => {
    const sessions = [
      {
        sessionId: 'run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      workspace: untrustedWorkspace,
      expanded: true,
      sourceType: 'default',
    });
    await flush();

    expect(
      container.querySelector('[data-web-shell-scheduled-task-group]'),
    ).toBeNull();
    const note = container.querySelector<HTMLElement>('[role="note"]');
    expect(note).not.toBeNull();
    expect(note?.getAttribute('aria-label')).toContain('Trust to open');
  });

  it('shows five sessions and resets the expansion after the workspace closes', async () => {
    const sessions = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    }));
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true });
    await flush();
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');

    const showMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Show 1 more',
    );
    act(() => showMore?.click());
    expect(container.textContent).toContain('Session 6');

    renderSection({ client, expanded: true, temporarilyCollapsed: true });
    await flush();
    expect(
      container
        .querySelector('button[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(
      container.querySelector<HTMLElement>('[class*="sessions"]')?.style
        .display,
    ).toBe('none');
    expect(container.textContent).toContain('Session 6');
    renderSection({ client, expanded: true });
    await flush();
    expect(
      container.querySelector<HTMLElement>('[class*="sessions"]')?.style
        .display,
    ).not.toBe('none');
    expect(container.textContent).toContain('Session 6');

    renderSection({ client, expanded: false });
    await flush();
    renderSection({ client, expanded: true });
    await flush();
    expect(container.textContent).not.toContain('Session 6');
  });

  it('expands the flat preview ten sessions at a time', async () => {
    const sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    }));
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    renderSection({ client, expanded: true });
    await flush();
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 15');
    expect(container.textContent).not.toContain('Session 16');
    expect(expandButton()?.textContent).toBe('Show 1 more');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 16');
    expect(expandButton()).toBeUndefined();
  });

  it('resets the flat preview when the source type changes', async () => {
    const sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    }));
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    renderSection({ client, expanded: true, sourceType: 'default' });
    await flush();
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 15');
    expect(container.textContent).not.toContain('Session 16');

    renderSection({ client, expanded: true, sourceType: 'channel' });
    await flush();
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
  });

  it('resets the flat preview on a bulk expansion request', async () => {
    const sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    }));
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    // Uncontrolled (no `expanded` prop) so the bulk request is not short-
    // circuited; the request expands the section.
    renderSection({
      client,
      sourceType: 'default',
      expansionRequest: { scope: 'test-scope', expanded: true },
    });
    await flush();
    expect(container.textContent).toContain('Session 5');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 15');

    // A fresh request object re-runs the bulk effect while `expanded` stays
    // true, isolating its reset from the collapse/source reset.
    renderSection({
      client,
      sourceType: 'default',
      expansionRequest: { scope: 'test-scope', expanded: true },
    });
    await flush();
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
  });

  it('keeps the edited row mounted when a refresh reorders it past the preview', async () => {
    const sessions = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    })) as DaemonSessionSummary[];
    const makeSessionClient = (ordered: DaemonSessionSummary[]) =>
      ({
        workspaceByCwd: vi.fn(() => ({
          workspaceGit,
          listWorkspaceSessionsPage: vi
            .fn()
            .mockResolvedValue({ sessions: ordered }),
          listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        })),
      }) as unknown as DaemonClient;
    const renderSession = (session: DaemonSessionSummary) =>
      session.sessionId === 'session-5' ? (
        <input
          key={session.sessionId}
          data-testid="rename-draft"
          defaultValue="typed draft"
        />
      ) : (
        <div key={session.sessionId}>{session.displayName}</div>
      );

    renderSection({
      client: makeSessionClient(sessions),
      expanded: true,
      editingSessionId: 'session-5',
      renderSession,
    });
    await flush();
    expect(
      container.querySelector('[data-testid="rename-draft"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Session 6');

    // Another session's activity moves ahead of the edited row, pushing it
    // past the five-row preview on the next catalog refresh.
    renderSection({
      client: makeSessionClient([
        sessions[5]!,
        sessions[0]!,
        sessions[1]!,
        sessions[2]!,
        sessions[3]!,
        sessions[4]!,
      ]),
      expanded: true,
      editingSessionId: 'session-5',
      renderSession,
    });
    await flush();

    expect(container.textContent).toContain('Session 6');
    expect(
      container.querySelector('[data-testid="rename-draft"]'),
    ).not.toBeNull();
  });

  it('refreshes the catalog when an expanded workspace loses trust', async () => {
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'session-1',
            displayName: 'Trusted session',
          } as DaemonSessionSummary,
        ],
      })
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'session-2',
            displayName: 'Read-only session',
          } as DaemonSessionSummary,
        ],
      });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const trustedSecondary = { ...untrustedWorkspace, trusted: true };

    renderSection({
      workspace: trustedSecondary,
      client,
      expanded: true,
    });
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Trusted session');

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    });
    await flush();

    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Read-only session');
  });

  it('refreshes a retained read-only catalog when the section reopens', async () => {
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'session-1',
            displayName: 'Initial session',
          } as DaemonSessionSummary,
        ],
      })
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'session-2',
            displayName: 'Updated session',
          } as DaemonSessionSummary,
        ],
      });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    });
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Initial session');

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: false,
    });
    await flush();
    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    });
    await flush();

    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Updated session');
  });

  it('does not refresh a retained catalog when live-state owns freshness', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-1',
          displayName: 'Initial session',
        } as DaemonSessionSummary,
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true });
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);

    renderSection({
      client,
      expanded: false,
      sessionLiveStateEnabled: true,
    });
    await flush();
    renderSection({
      client,
      expanded: true,
      sessionLiveStateEnabled: true,
    });
    await flush();

    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
  });
});

describe('WorkspaceSection Git summary', () => {
  it('reads Git only while hover details are visible and shows plain summary text', async () => {
    const client = makeOverviewClient();
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 6,
      stashCount: 11,
      computedAt: 1,
    });
    renderSection({ client, overviewEnabled: true });
    await flush();
    vi.useFakeTimers();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).not.toHaveBeenCalled();
    vi.useRealTimers();
    const dialog = await openDetailsDialog(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceGit).toHaveBeenCalledOnce();
    expect(dialog.textContent).toContain('6 modified · 11 stashed');
    expect(
      dialog.querySelector('[title="6 modified · 11 stashed"]'),
    ).not.toBeNull();
    const branchRow = Array.from(dialog.querySelectorAll('div')).find(
      (row) => row.textContent === 'main6 modified · 11 stashed',
    );
    expect(branchRow).toBeDefined();
    expect(branchRow?.querySelector('button')).toBeNull();
    expect(gitChip()).toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).toHaveBeenCalledTimes(3);
    await act(async () => {
      dialog.dispatchEvent(new Event('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    workspaceGit.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('keeps a Git read that settles after the hover details close', async () => {
    let resolveRead!: (status: { branch: string }) => void;
    workspaceGit.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    renderSection({ client: makeOverviewClient(), overviewEnabled: true });
    const dialog = await openDetailsDialog(true);
    // Close before the blocking read settles.
    await act(async () => {
      dialog.dispatchEvent(new Event('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      resolveRead({ branch: 'late-branch' });
    });
    // The next open repaints the retained snapshot while its own read is
    // still in flight.
    workspaceGit.mockReturnValueOnce(new Promise(() => {}));
    const headerRow = container.querySelector<HTMLElement>(
      '[class*="headerRow"]',
    );
    await act(async () => {
      headerRow?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    const reopened = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(reopened).not.toBeNull();
    expect(reopened!.textContent).toContain('late-branch');
    vi.useRealTimers();
  });

  it('keeps the newer Git snapshot when hover and focus reads overlap', async () => {
    let resolveOlder!: (status: { branch: string }) => void;
    workspaceGit
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOlder = resolve;
        }),
      )
      .mockResolvedValueOnce({ branch: 'newer-branch' });
    renderSection({ client: makeOverviewClient(), overviewEnabled: true });
    const dialog = await openDetailsDialog(true);
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(workspaceGit).toHaveBeenCalledTimes(2);
    await act(async () => resolveOlder({ branch: 'older-branch' }));
    expect(dialog.textContent).toContain('newer-branch');
    expect(dialog.textContent).not.toContain('older-branch');
  });

  it.each([untrustedWorkspace, { ...trustedWorkspace, cwd: 'Project' }])(
    'does not query untrusted or synthetic workspaces: $cwd',
    async (workspace) => {
      renderSection({
        workspace,
        overviewEnabled: true,
        overviewMenuOpen: true,
        gitBranchWanted: true,
      });
      await flush();
      expect(workspaceGit).not.toHaveBeenCalled();
    },
  );
});

describe('WorkspaceSection Git picker entry', () => {
  function gitRow(): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      '[data-web-shell-workspace-git]',
    );
  }

  async function showBranchRow(): Promise<HTMLElement> {
    const dialog = await openDetailsDialog(true);
    await act(async () => {
      await Promise.resolve();
    });
    return dialog;
  }

  it('turns the branch row into the picker trigger when Git is wired', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    const onOpenGitDiff = vi.fn();
    const onOpenCommit = vi.fn();
    renderSection({
      client: makeOverviewClient(),
      overviewEnabled: true,
      onOpenGitDiff,
      onOpenCommit,
    });
    const dialog = await showBranchRow();

    const row = gitRow();
    expect(row).not.toBeNull();
    expect(row?.tagName).toBe('BUTTON');
    expect(row?.getAttribute('aria-label')).toBe(
      'Current Git branch: main — 2 modified',
    );
    expect(row?.querySelector('svg.lucide-chevron-right')).not.toBeNull();
    // The severity dot rides the row regardless of the picker.
    expect(
      dialog.querySelector('[class*="sessionDetailsGitDot"]'),
    ).not.toBeNull();
    // Neither callback fires merely from pressing the row: the picker owns
    // the actions, so only opening it counts.
    expect(onOpenGitDiff).not.toHaveBeenCalled();
    expect(onOpenCommit).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('collapses the details when the pointer crosses onto the picker layer', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    renderSection({
      client: makeOverviewClient(),
      overviewEnabled: true,
      onOpenGitDiff: vi.fn(),
      onOpenCommit: vi.fn(),
    });
    const details = await showBranchRow();
    const row = gitRow()!;
    await act(async () => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    const contents = document.querySelectorAll('[data-slot="popover-content"]');
    const picker = contents[contents.length - 1] as HTMLElement;
    expect(picker).not.toBe(details);

    // The sequence a browser sends. First the pointer arrives on the row from
    // the details content, so the collapse below can only come from the row's
    // own leave; then it crosses onto the picker layer, naming the picker node
    // as the relatedTarget. React computes enter/leave over the React tree, so
    // that leave must land on the row — the details content never sees it.
    await act(async () => {
      details.dispatchEvent(
        new MouseEvent('pointerout', { bubbles: true, relatedTarget: row }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent('pointerout', { bubbles: true, relatedTarget: picker }),
      );
      picker.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, relatedTarget: row }),
      );
      await Promise.resolve();
    });

    // Escape dismisses the topmost layer (the picker); the details follow.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(details.isConnected).toBe(false);
    vi.useRealTimers();
  });

  it('hands keyboard focus back to the folder row when the picker collapses the details', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    renderSection({
      client: makeOverviewClient(),
      overviewEnabled: true,
      onOpenGitDiff: vi.fn(),
      onOpenCommit: vi.fn(),
    });
    const details = await showBranchRow();
    const row = gitRow()!;
    const folderButton = container.querySelector<HTMLElement>(
      '[class*="headerRow"] button',
    )!;
    // Keyboard path: the row is focused, no pointer ever touches it.
    await act(async () => {
      row.focus();
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(
      document.querySelectorAll('[data-slot="popover-content"]').length,
    ).toBe(2);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(details.isConnected).toBe(false);
    // Both the row and the picker's own field unmount with the details, and
    // Radix cannot restore focus (this popover is anchored, not triggered).
    expect(document.activeElement).toBe(folderButton);
    vi.useRealTimers();
  });

  it('opens the real picker as a nested layer from the branch row', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    renderSection({
      client: makeOverviewClient(),
      overviewEnabled: true,
      onOpenGitDiff: vi.fn(),
      onOpenCommit: vi.fn(),
    });
    const details = await showBranchRow();
    expect(workspaceGitBranches).not.toHaveBeenCalled();

    await act(async () => {
      gitRow()!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(workspaceGitBranches).toHaveBeenCalled();
    expect(
      document.querySelector(
        'input[placeholder="Search for branches and actions"]',
      ),
    ).not.toBeNull();
    // Opening the picker must not tear the details down with it. Assert on the
    // node captured before the picker existed: every popover content carries
    // role="dialog", so a fresh query could match the picker's own layer.
    expect(details.isConnected).toBe(true);
    vi.useRealTimers();
  });

  it.each([untrustedWorkspace, { ...trustedWorkspace, cwd: 'Project' }])(
    'leaves the branch row a plain summary without a real trusted workspace: $cwd',
    async (workspace) => {
      workspaceGit.mockResolvedValue({
        v: 2,
        workspaceCwd: '/tmp/project',
        branch: 'main',
        unstaged: 2,
        computedAt: 1,
      });
      renderSection({
        workspace,
        client: makeOverviewClient(),
        overviewEnabled: true,
        onOpenGitDiff: vi.fn(),
        onOpenCommit: vi.fn(),
      });
      await showBranchRow();
      expect(gitRow()).toBeNull();
      vi.useRealTimers();
    },
  );

  it('leaves the branch row a plain summary when Git is not wired', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    renderSection({ client: makeOverviewClient(), overviewEnabled: true });
    await showBranchRow();
    expect(gitRow()).toBeNull();
    vi.useRealTimers();
  });
});

describe('isAbsolutePath', () => {
  it('accepts unix, Windows and UNC absolute paths and rejects relative ones', async () => {
    const { isAbsolutePath } = await import('./WorkspaceSection');
    expect(isAbsolutePath('/x')).toBe(true);
    expect(isAbsolutePath('C:\\x')).toBe(true);
    expect(isAbsolutePath('\\\\server\\share')).toBe(true);
    expect(isAbsolutePath('relative/path')).toBe(false);
    expect(isAbsolutePath('name')).toBe(false);
  });
});

describe('WorkspaceSection overview', () => {
  it('fetches nothing while a custom header renderer hides every consumer', async () => {
    const client = makeOverviewClient();
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      renderHeader: () => <span>custom header</span>,
    });
    await flush();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-workspace-path]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();

    // The default header fetches once its details are opened.
    renderSection({ client, expanded: true, overviewEnabled: true });
    await openDetailsDialog();
    await flush();
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
  });

  it('fetches nothing and shows no path for a synthetic workspace without a real cwd', async () => {
    const client = makeOverviewClient();
    renderSection({
      client,
      workspace: { ...trustedWorkspace, id: 'synthetic', cwd: 'My Project' },
      expanded: true,
      overviewEnabled: true,
    });
    await flush();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-workspace-path]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();
  });

  it('keeps the last session counts while the row is collapsed', async () => {
    const client = makeOverviewClient([
      {
        sessionId: 'a',
        workspaceCwd: '/tmp/other',
        displayName: 'Running',
        hasActivePrompt: true,
      },
      { sessionId: 'b', workspaceCwd: '/tmp/other', displayName: 'Idle' },
    ]);
    const workspace = {
      ...untrustedWorkspace,
      trusted: true,
      id: 'other',
      cwd: '/tmp/other',
    };
    renderSection({ client, workspace, expanded: true, overviewEnabled: true });
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Total')).toBe('2');
    expect(sessionCount('Running')).toBe('1');

    renderSection({
      client,
      workspace,
      expanded: false,
      overviewEnabled: true,
    });
    await flush();
    expect(sessionCount('Total')).toBe('2');
  });

  it('shows no counts or path when the overview is disabled', async () => {
    const client = makeOverviewClient([
      { sessionId: 'a', workspaceCwd: '/tmp/project', hasActivePrompt: true },
    ]);
    renderSection({ client, expanded: true });
    await flush();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    expect(sessionCounts()).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-path]'),
    ).toBeNull();
  });
});

describe('WorkspaceSection counts across a source switch', () => {
  it('shows no counts while the new source is still loading', async () => {
    let resolveChannel: (page: {
      sessions: DaemonSessionSummary[];
    }) => void = () => {};
    const channelPage = new Promise<{ sessions: DaemonSessionSummary[] }>(
      (resolve) => {
        resolveChannel = resolve;
      },
    );
    const defaultPage = Promise.resolve({
      sessions: [
        { sessionId: 'a', workspaceCwd: '/tmp/other', hasActivePrompt: true },
        { sessionId: 'b', workspaceCwd: '/tmp/other' },
        { sessionId: 'c', workspaceCwd: '/tmp/other' },
      ] as DaemonSessionSummary[],
    });
    const listWorkspaceSessionsPage = vi.fn(
      (options?: { sourceType?: string }) =>
        options?.sourceType === 'channel' ? channelPage : defaultPage,
    );
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const workspace = { ...trustedWorkspace, id: 'other', cwd: '/tmp/other' };

    renderSection({
      client,
      workspace,
      expanded: true,
      overviewEnabled: true,
      sourceType: 'default',
    });
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Total')).toBe('3');
    expect(sessionCount('Running')).toBe('1');

    // The channel query starts without a page: stale default counts above an
    // empty channel list would mislead, so the popover shows none.
    renderSection({
      client,
      workspace,
      expanded: true,
      overviewEnabled: true,
      sourceType: 'channel',
    });
    await flush();
    expect(sessionCounts()).toBeNull();

    resolveChannel({
      sessions: [
        { sessionId: 'x', workspaceCwd: '/tmp/other', sourceType: 'channel' },
      ] as DaemonSessionSummary[],
    });
    await flush();
    expect(sessionCount('Total')).toBe('1');

    // Collapsing keeps the last counts of the active source.
    renderSection({
      client,
      workspace,
      expanded: false,
      overviewEnabled: true,
      sourceType: 'channel',
    });
    await flush();
    expect(sessionCount('Total')).toBe('1');
  });
});

describe('WorkspaceSection local-open gates', () => {
  it('shows the open-locally buttons only for a trusted workspace with a real path', async () => {
    const onOpenPathLocally = vi.fn().mockResolvedValue(undefined);
    const onOpenTerminalLocally = vi.fn().mockResolvedValue(undefined);
    renderSection({
      client: makeOverviewClient(),
      expanded: true,
      overviewEnabled: true,
      onOpenPathLocally,
      onOpenTerminalLocally,
    });
    await flush();
    const details = await openDetailsDialog();
    const folderButton = details.querySelector(
      '[data-web-shell-open-workspace-folder]',
    );
    expect(folderButton).not.toBeNull();
    expect(
      details.querySelector('[data-web-shell-open-workspace-terminal]'),
    ).not.toBeNull();
    await act(async () => {
      folderButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onOpenPathLocally).toHaveBeenCalledWith('/tmp/project');

    // Untrusted rows get no local-open surface.
    renderSection({
      client: makeOverviewClient(),
      workspace: untrustedWorkspace,
      expanded: true,
      overviewEnabled: true,
      onOpenPathLocally,
      onOpenTerminalLocally,
    });
    await flush();
    const lockedDetails = await openDetailsDialog();
    expect(
      lockedDetails.querySelector('[data-web-shell-open-workspace-folder]'),
    ).toBeNull();
    expect(
      lockedDetails.querySelector('[data-web-shell-open-workspace-terminal]'),
    ).toBeNull();
  });
});

describe('WorkspaceSection overview gates', () => {
  it('never asks an untrusted workspace for facets', async () => {
    const client = makeOverviewClient();
    renderSection({
      client,
      workspace: untrustedWorkspace,
      expanded: true,
      overviewEnabled: true,
    });
    await flush();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();
  });

  it('reads git for header actions only after the menu opens', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
    });
    const headerActions = vi.fn(() => null);
    renderSection({
      client: makeOverviewClient(),
      headerActions,
      gitBranchWanted: true,
    });
    await flush();
    expect(workspaceGit).not.toHaveBeenCalled();
    renderSection({
      client: makeOverviewClient(),
      headerActions,
      gitBranchWanted: true,
      overviewMenuOpen: true,
    });
    await flush();
    expect(workspaceGit).toHaveBeenCalled();
    const branches = headerActions.mock.calls.map(
      ([, context]) => context.gitBranch,
    );
    expect(branches).toContain('main');
    // Git metadata is rendered in the hover summary, not in the header.
    expect(gitChip()).toBeNull();
  });

  it('skips the git poll when no header action reads the branch', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
    });
    const headerActions = vi.fn(() => null);
    renderSection({ client: makeOverviewClient(), headerActions });
    await flush();
    expect(workspaceGit).not.toHaveBeenCalled();
    expect(headerActions).toHaveBeenCalled();
  });

  it('shows no counts while parent-owned stats are loading', async () => {
    const client = makeOverviewClient();
    // Production wiring for the primary row: the sidebar lists its sessions
    // itself, so the section renders none and owns no catalog query.
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      renderSessions: false,
      sessionStats: { total: 4, running: 1, attention: 2, truncated: true },
    });
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Attention')).toBe('2');
    expect(sessionCount('Running')).toBe('1');
    expect(sessionCount('Total')).toBe('4+');
    expect(sessionCounts()?.getAttribute('aria-label')).toBe(
      '2 sessions waiting for you · 1 running session · 4+ sessions',
    );
    // A source switch: the sidebar has no page for the new source yet, and
    // the retained counts must not fill the gap.
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      renderSessions: false,
      sessionStats: null,
    });
    await flush();
    expect(sessionCounts()).toBeNull();
  });

  it('passes the overview snapshot to the header actions', async () => {
    const headerActions = vi.fn(() => null);
    renderSection({
      client: makeOverviewClient(),
      expanded: true,
      overviewEnabled: true,
      headerActions,
    });
    await openDetailsDialog();
    await flush();
    expect(
      headerActions.mock.calls.some(([, context]) => Boolean(context.overview)),
    ).toBe(true);
  });
});

describe('WorkspaceSection retained counts across a source switch', () => {
  it('drops counts retained for a previous source while collapsed', async () => {
    const channelPage = new Promise<{ sessions: DaemonSessionSummary[] }>(
      () => {},
    );
    const defaultPage = Promise.resolve({
      sessions: [
        { sessionId: 'a', workspaceCwd: '/tmp/other' },
        { sessionId: 'b', workspaceCwd: '/tmp/other' },
        { sessionId: 'c', workspaceCwd: '/tmp/other' },
      ] as DaemonSessionSummary[],
    });
    const listWorkspaceSessionsPage = vi.fn(
      (options?: { sourceType?: string }) =>
        options?.sourceType === 'channel' ? channelPage : defaultPage,
    );
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const workspace = { ...trustedWorkspace, id: 'other', cwd: '/tmp/other' };
    const render = (expanded: boolean, sourceType: string) =>
      renderSection({
        client,
        workspace,
        expanded,
        overviewEnabled: true,
        sourceType,
      });

    render(true, 'default');
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Total')).toBe('3');
    render(false, 'default');
    await flush();
    expect(sessionCount('Total')).toBe('3');
    // The global source switches while the row stays collapsed: the default
    // source's counts no longer describe the active source.
    render(false, 'channel');
    await flush();
    expect(sessionCounts()).toBeNull();
    // Switching back restores the counts that source still owns.
    render(false, 'default');
    await flush();
    expect(sessionCount('Total')).toBe('3');
  });
});

describe('WorkspaceSection pinned group members (issue #10391)', () => {
  function makeOrganizationClient(
    sessions: Array<Partial<DaemonSessionSummary>>,
    hasNamedGroups = true,
  ): DaemonClient {
    return {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: hasNamedGroups
            ? [
                {
                  id: 'design-group',
                  name: 'Design',
                  color: 'blue',
                  order: 0,
                  createdAt: '2026-01-01T00:00:00.000Z',
                  updatedAt: '2026-01-01T00:00:00.000Z',
                },
              ]
            : [],
        }),
      })),
    } as unknown as DaemonClient;
  }

  it('renders color sections before named groups without duplicating members', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'red-member',
          displayName: 'Red member',
          groupId: 'design-group',
          color: 'red',
        },
        {
          sessionId: 'named-member',
          displayName: 'Named member',
          groupId: 'design-group',
          color: null,
        },
        {
          sessionId: 'blue-pinned-member',
          displayName: 'Blue pinned member',
          groupId: null,
          color: 'blue',
          isPinned: true,
        },
        {
          sessionId: 'plain-session',
          displayName: 'Plain session',
          groupId: null,
          color: null,
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    const red = container.querySelector<HTMLElement>(
      'section[aria-label="Red"]',
    );
    const blue = container.querySelector<HTMLElement>(
      'section[aria-label="Blue"]',
    );
    const named = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(red?.textContent).toContain('· 1');
    expect(red?.textContent).toContain('Red member');
    expect(blue?.textContent).toContain('· 1');
    expect(blue?.textContent).toContain('Blue pinned member');
    expect(named?.textContent).toContain('Named member');
    expect(named?.textContent ?? '').not.toContain('Red member');
    expect(ungrouped?.textContent).toContain('Plain session');
    expect(ungrouped?.textContent ?? '').not.toContain('Red member');
    expect(ungrouped?.textContent ?? '').not.toContain('Blue pinned member');
    expect(
      red!.compareDocumentPosition(named!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('renders color sections when the workspace has no named groups', async () => {
    renderSection({
      client: makeOrganizationClient(
        [
          {
            sessionId: 'color-only',
            displayName: 'Color only',
            groupId: null,
            color: 'red',
          },
        ] as Array<Partial<DaemonSessionSummary>>,
        false,
      ),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    const color = container.querySelector<HTMLElement>(
      'section[aria-label="Red"]',
    );
    expect(color?.textContent).toContain('· 1');
    expect(color?.textContent).toContain('Color only');
    expect(container.querySelector('section[aria-label="Design"]')).toBeNull();
  });

  it('keeps a pinned-only color section instead of the empty notice', async () => {
    renderSection({
      client: makeOrganizationClient(
        [
          {
            sessionId: 'pinned-color',
            displayName: 'Pinned color',
            groupId: null,
            color: 'blue',
            isPinned: true,
            pinnedAt: '2026-01-02T00:00:00.000Z',
          },
        ] as Array<Partial<DaemonSessionSummary>>,
        false,
      ),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    const color = container.querySelector<HTMLElement>(
      'section[aria-label="Blue"]',
    );
    expect(color?.textContent).toContain('· 1');
    expect(color?.textContent).toContain('Pinned color');
    expect(container.textContent ?? '').not.toContain('No sessions');
  });

  it('collapses a color section without collapsing named groups', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'red-member',
          displayName: 'Red member',
          color: 'red',
        },
        {
          sessionId: 'named-member',
          displayName: 'Named member',
          groupId: 'design-group',
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
    });
    await flush();

    const red = container.querySelector<HTMLElement>(
      'section[aria-label="Red"]',
    );
    const toggle = red?.querySelector<HTMLButtonElement>(
      'button[aria-expanded="true"]',
    );
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
      await Promise.resolve();
    });

    expect(red?.textContent ?? '').not.toContain('Red member');
    expect(
      container.querySelector<HTMLElement>('section[aria-label="Design"]')
        ?.textContent,
    ).toContain('Named member');
  });

  it('keeps pinned members in their group section and count', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-member',
          displayName: 'Pinned member',
          groupId: 'design-group',
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          sessionId: 'plain-session',
          displayName: 'Plain session',
          groupId: null,
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    const groupSection = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(groupSection).not.toBeNull();
    // The reported symptom: a group whose members are all pinned rendered
    // `· 0`, visually identical to lost memberships.
    expect(groupSection?.textContent).toContain('· 1');
    expect(groupSection?.textContent).toContain('Pinned member');

    // Pinned members keep their group and must not fall into Ungrouped.
    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(ungrouped?.textContent).toContain('Plain session');
    expect(ungrouped?.textContent ?? '').not.toContain('Pinned member');
  });

  it('still renders unpinned members when pinned rows are lifted into the group', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-member',
          displayName: 'Pinned member',
          groupId: 'design-group',
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          sessionId: 'active-member',
          displayName: 'Active member',
          groupId: 'design-group',
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    const groupSection = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(groupSection?.textContent).toContain('· 2');
    expect(groupSection?.textContent).toContain('Active member');
    expect(groupSection?.textContent).toContain('Pinned member');
    // Every session belongs to the group, so no Ungrouped bucket renders.
    expect(
      container.querySelector('section[aria-label="Ungrouped"]'),
    ).toBeNull();
  });

  it('renders group sections instead of the empty label when every session is pinned', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-member',
          displayName: 'Pinned member',
          groupId: 'design-group',
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    // Every session is a pinned group member, so the pinned-filtered list is
    // empty; the grouped view must still render the member instead of the
    // empty label.
    const groupSection = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(groupSection).not.toBeNull();
    expect(groupSection?.textContent).toContain('\u00b7 1');
    expect(groupSection?.textContent).toContain('Pinned member');
    expect(container.textContent ?? '').not.toContain('No sessions');
  });

  it('keeps a pinned member in its group while searching matches only it', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-member',
          displayName: 'Pinned member',
          groupId: 'design-group',
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          sessionId: 'active-member',
          displayName: 'Active member',
          groupId: 'design-group',
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
      searchQuery: 'pinned',
    });
    await flush();

    // The query matches only the pinned member, so group items must derive
    // from the search-filtered list: it stays in its group while the
    // non-matching member disappears.
    const groupSection = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(groupSection).not.toBeNull();
    expect(groupSection?.textContent).toContain('\u00b7 1');
    expect(groupSection?.textContent).toContain('Pinned member');
    expect(groupSection?.textContent ?? '').not.toContain('Active member');
  });

  it('keeps a group-less pinned session out of the Ungrouped section', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-free',
          displayName: 'Pinned free',
          groupId: null,
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          sessionId: 'plain-session',
          displayName: 'Plain session',
          groupId: null,
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    // `ungrouped` derives from the pinned-filtered list, so the group-less
    // pinned session never duplicates the Pinned section inside Ungrouped.
    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(ungrouped).not.toBeNull();
    expect(ungrouped?.textContent).toContain('\u00b7 1');
    expect(ungrouped?.textContent).toContain('Plain session');
    expect(ungrouped?.textContent ?? '').not.toContain('Pinned free');
  });
});

describe('WorkspaceSection content search', () => {
  function makeSearchClient(input: {
    sessions: Array<Partial<DaemonSessionSummary>>;
    searchResults: DaemonSessionSearchResult;
  }): DaemonClient & {
    searchWorkspaceSessions: ReturnType<typeof vi.fn>;
  } {
    const searchWorkspaceSessions = vi
      .fn()
      .mockResolvedValue(input.searchResults);
    const client = {
      searchWorkspaceSessions,
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi
          .fn()
          .mockResolvedValue({ sessions: input.sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    };
    return client as unknown as DaemonClient & {
      searchWorkspaceSessions: ReturnType<typeof vi.fn>;
    };
  }

  // The content search debounces 300ms before hitting the daemon.
  async function advanceSearchDebounce(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
  }

  const renderRow = (
    session: DaemonSessionSummary,
    options?: { searchSnippet?: string | undefined },
  ): ReactNode => (
    <div key={session.sessionId}>
      {session.displayName}
      {options?.searchSnippet ? `|${options.searchSnippet}` : ''}
    </div>
  );

  it('merges content hits not in the loaded catalog and forwards the snippet', async () => {
    const client = makeSearchClient({
      sessions: [{ sessionId: 'loaded', displayName: 'Loaded session' }],
      searchResults: {
        results: [
          {
            session: {
              sessionId: 'ghost-hit',
              workspaceCwd: '/tmp/project',
              displayName: 'Ghost hit',
            },
            snippet: 'qdrant excerpt',
          },
        ],
      },
    });
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
    });
    await flush();
    await advanceSearchDebounce();
    await flush();

    expect(client.searchWorkspaceSessions).toHaveBeenCalledWith(
      '/tmp/project',
      'qdrant',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    // The content hit renders with its snippet even though the loaded
    // catalog page doesn't carry the session; the non-matching loaded
    // session is filtered out.
    expect(container.textContent).toContain('Ghost hit');
    expect(container.textContent).toContain('qdrant excerpt');
    expect(container.textContent ?? '').not.toContain('Loaded session');
  });

  it('keeps the catalog entry for a content hit already listed locally', async () => {
    const client = makeSearchClient({
      sessions: [{ sessionId: 'loaded-hit', displayName: 'Loaded hit' }],
      searchResults: {
        results: [
          {
            session: {
              sessionId: 'loaded-hit',
              workspaceCwd: '/tmp/project',
              displayName: 'Stale search name',
            },
            snippet: 'qdrant excerpt',
          },
        ],
      },
    });
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
    });
    await flush();
    await advanceSearchDebounce();
    await flush();

    expect(container.textContent).toContain('Loaded hit');
    expect(container.textContent).toContain('qdrant excerpt');
    expect(container.textContent ?? '').not.toContain('Stale search name');
  });

  it('renders a pinned ghost hit instead of dropping it with excludePinned', async () => {
    const client = makeSearchClient({
      sessions: [],
      searchResults: {
        results: [
          {
            session: {
              sessionId: 'pinned-ghost',
              workspaceCwd: '/tmp/project',
              displayName: 'Pinned ghost',
              isPinned: true,
            },
            snippet: 'qdrant excerpt',
          },
        ],
      },
    });
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      excludePinned: true,
      renderSession: renderRow,
    });
    await flush();
    await advanceSearchDebounce();
    await flush();

    // The pinned page never carries this ghost, so excluding it like a
    // loaded pinned row would render the matching session nowhere (R2-2).
    expect(container.textContent).toContain('Pinned ghost');
    expect(container.textContent).toContain('qdrant excerpt');
  });

  it('drops a hit row after its session is deleted while the query stays active', async () => {
    const listPage = vi.fn().mockResolvedValue({ sessions: [] });
    const search = vi.fn().mockResolvedValue({
      results: [
        {
          session: {
            sessionId: 'ghost',
            workspaceCwd: '/tmp/project',
            displayName: 'Ghost hit',
          },
          snippet: 'qdrant excerpt',
        },
      ],
    });
    const client = {
      searchWorkspaceSessions: search,
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: listPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
      reloadToken: 0,
    });
    await flush();
    await advanceSearchDebounce();
    await flush();
    expect(container.textContent).toContain('Ghost hit');

    // The session is deleted: catalog and transcript are gone and the
    // reload token bumps — the settled hit must not resurrect it.
    search.mockResolvedValue({ results: [] });
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
      reloadToken: 1,
    });
    await advanceSearchDebounce();
    await flush();

    expect(container.textContent ?? '').not.toContain('Ghost hit');
  });

  it('drops a hit row when a poll-observed catalog change removes the session', async () => {
    vi.useFakeTimers();
    const tick = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    const listPage = vi.fn().mockResolvedValue({
      sessions: [{ sessionId: 's1', displayName: 'Loaded hit' }],
    });
    const search = vi.fn().mockResolvedValue({
      results: [
        {
          session: {
            sessionId: 's1',
            workspaceCwd: '/tmp/project',
            displayName: 'Loaded hit',
          },
          snippet: 'qdrant excerpt',
        },
      ],
    });
    const client = {
      searchWorkspaceSessions: search,
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: listPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
    });
    await tick(1); // catalog fetch settles
    await tick(350); // content-search debounce fires
    await tick(1); // search response settles
    expect(container.textContent).toContain('Loaded hit');
    expect(container.textContent).toContain('qdrant excerpt');

    // Another client deletes the session: the next 10s poll drops it from
    // the catalog — no handler token bump, only the membership change.
    listPage.mockResolvedValue({ sessions: [] });
    search.mockResolvedValue({ results: [] });
    await tick(10_000); // catalog poll
    await tick(350); // content-search refetch debounce
    await tick(1);

    expect(search).toHaveBeenCalledTimes(2);
    expect(container.textContent ?? '').not.toContain('Loaded hit');
  });
});

describe('WorkspaceSection overview plumbing', () => {
  it('loads details after hover or focus and stops refreshing when closed', async () => {
    vi.useFakeTimers();
    const client = makeOverviewClient();
    renderSection({ client, expanded: true, overviewEnabled: true });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    const header = container.querySelector<HTMLElement>(
      '[class*="headerRow"]',
    )!;
    await act(async () => {
      header.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(client.workspaceMcp).toHaveBeenCalledTimes(2);
    await act(async () => {
      header.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    renderSection({
      client,
      expanded: false,
      overviewEnabled: true,
      reloadToken: 1,
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(client.workspaceMcp).toHaveBeenCalledTimes(2);
    await act(async () => {
      header.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(client.workspaceMcp).toHaveBeenCalledTimes(3);
  });

  it('fetches for a custom header when its menu opens', async () => {
    const client = makeOverviewClient();
    const headerActions = vi.fn(() => null);
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      renderHeader: () => <span>custom header</span>,
      headerActions,
      overviewMenuOpen: true,
    });
    await flush();
    await flush();
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
    expect(
      headerActions.mock.calls.some(([, context]) => Boolean(context.overview)),
    ).toBe(true);
    // The path and chips stay hidden under a custom header.
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();
  });

  it('keeps the last snapshot for the header actions while collapsed', async () => {
    const client = makeOverviewClient();
    const headerActions = vi.fn(() => null);
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      headerActions,
    });
    const dialog = await openDetailsDialog(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      headerActions.mock.calls.some(([, context]) => Boolean(context.overview)),
    ).toBe(true);
    // Close the hover details so only the retained snapshot — not the live
    // hook state — can feed the collapsed header actions.
    await act(async () => {
      dialog.dispatchEvent(new Event('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    vi.useRealTimers();
    headerActions.mockClear();
    renderSection({
      client,
      expanded: false,
      overviewEnabled: true,
      headerActions,
    });
    await flush();
    const lastCall = headerActions.mock.calls.at(-1);
    expect(lastCall?.[1].overview).toBeDefined();
    // Collapsing with closed consumers does not restart the overview.
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
  });

  it('refetches the visible facets when the reload token changes', async () => {
    const client = makeOverviewClient();
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      reloadToken: 0,
    });
    await openDetailsDialog();
    await flush();
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      reloadToken: 1,
    });
    await flush();
    expect(client.workspaceMcp).toHaveBeenCalledTimes(2);
  });

  it('marks the total as a lower bound when the daemon capped its scan', async () => {
    const workspaceMcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/other',
      initialized: true,
      servers: [],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        workspaceMcp,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            { sessionId: 'a', workspaceCwd: '/tmp/other' },
            { sessionId: 'b', workspaceCwd: '/tmp/other' },
            { sessionId: 'c', workspaceCwd: '/tmp/other' },
          ],
          // No next page, but the scan hit the daemon's cap.
          truncated: true,
        }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    renderSection({
      client,
      workspace: { ...trustedWorkspace, id: 'other', cwd: '/tmp/other' },
      expanded: true,
      overviewEnabled: true,
    });
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Total')).toBe('3+');
  });
});

describe('WorkspaceSection session tree', () => {
  function treeClient(sessions: DaemonSessionSummary[]): DaemonClient {
    return {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
  }

  function treeRow(
    session: DaemonSessionSummary,
    options?: {
      searchSnippet?: string | undefined;
      tree?: SessionTreeRenderOptions;
    },
  ): ReactNode {
    const tree = options?.tree;
    return (
      <div
        key={session.sessionId}
        data-session-id={session.sessionId}
        data-tree-depth={tree?.depth}
        data-tree-children={tree?.childCount}
      >
        {session.displayName}
        {tree && tree.childCount > 0 ? (
          <button
            type="button"
            aria-label={`toggle ${session.sessionId}`}
            aria-expanded={tree.expanded}
            onClick={tree.onToggle}
          >
            toggle
          </button>
        ) : null}
      </div>
    );
  }

  const parent: DaemonSessionSummary = {
    sessionId: 'parent',
    displayName: 'Parent session',
    sourceType: 'default',
    updatedAt: '2026-01-02T00:00:00.000Z',
  } as DaemonSessionSummary;
  const child: DaemonSessionSummary = {
    sessionId: 'child',
    displayName: 'Derived session',
    parentSessionId: 'parent',
    sourceType: 'default',
    updatedAt: '2026-01-03T00:00:00.000Z',
  } as DaemonSessionSummary;

  it('renders a derived session under its collapsed parent', async () => {
    renderSection({
      client: treeClient([parent, child]),
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).toContain('Parent session');
    expect(container.textContent).not.toContain('Derived session');
    const toggle = container.querySelector<HTMLElement>(
      '[aria-label="toggle parent"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container
        .querySelector('[data-session-id="parent"]')
        ?.getAttribute('data-tree-children'),
    ).toBe('1');
  });

  it('reveals the derived session after expanding and remembers it', async () => {
    renderSection({
      client: treeClient([parent, child]),
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[aria-label="toggle parent"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.textContent).toContain('Derived session');
    expect(
      container
        .querySelector('[data-session-id="child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('1');
    expect(
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.session-tree-expanded:primary',
      ),
    ).toContain('parent');
  });

  it('keeps a matched derived session visible when only it matches', async () => {
    renderSection({
      client: treeClient([parent, child]),
      expanded: true,
      sourceType: 'default',
      searchQuery: 'Derived',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).toContain('Derived session');
    expect(
      container
        .querySelector('[data-session-id="child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('0');
  });

  it('expands a parent that also matches the search', async () => {
    const matchingParent = { ...parent, displayName: 'Derived parent' };
    const matchingChild = { ...child, displayName: 'Derived child' };
    renderSection({
      client: treeClient([matchingParent, matchingChild]),
      expanded: true,
      sourceType: 'default',
      searchQuery: 'Derived',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).toContain('Derived child');
    expect(
      container
        .querySelector('[data-session-id="child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('1');
  });

  it('keeps a derived session of a pinned-away parent visible', async () => {
    const pinnedParent = {
      ...parent,
      sessionId: 'pinned-parent',
      displayName: 'Pinned parent',
      isPinned: true,
    } as DaemonSessionSummary;
    const pinnedChild = {
      ...child,
      sessionId: 'pinned-child',
      displayName: 'Pinned parent child',
      parentSessionId: 'pinned-parent',
    } as DaemonSessionSummary;
    renderSection({
      client: treeClient([pinnedParent, pinnedChild]),
      expanded: true,
      sourceType: 'default',
      excludePinned: true,
      renderSession: treeRow,
    });
    await flush();

    // The project list lifts the pinned parent out, so the child keeps a flat
    // row instead of being stranded behind a row this list does not render.
    expect(container.textContent).toContain('Pinned parent child');
    expect(
      container
        .querySelector('[data-session-id="pinned-child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('0');
  });

  it('counts a collapsed parent as one preview row', async () => {
    const others = Array.from({ length: 4 }, (_, index) => ({
      sessionId: `other-${index}`,
      displayName: `Other ${index}`,
      sourceType: 'default',
      updatedAt: `2026-01-0${index + 4}T00:00:00.000Z`,
    })) as DaemonSessionSummary[];
    renderSection({
      client: treeClient([parent, child, ...others]),
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).not.toContain('Derived session');
    expect(container.textContent).not.toMatch(/Show \d+ more/);
  });

  it('keeps the expanded bound when renaming a visible tree row', async () => {
    // A collapsed parent carrying 100 children sits ahead of 100 roots: 201
    // raw sessions render as 101 rows. The 15th rendered row (s-13) has raw
    // index 114, so a raw-array bound would mount the whole tree on rename.
    const collapsedParent = {
      sessionId: 'p',
      displayName: 'Collapsed parent',
      sourceType: 'default',
      updatedAt: '2026-02-01T00:00:00.000Z',
    } as DaemonSessionSummary;
    const children = Array.from({ length: 100 }, (_, index) => ({
      sessionId: `c-${index}`,
      displayName: `Child ${index}`,
      parentSessionId: 'p',
      sourceType: 'default',
      updatedAt: '2026-01-15T00:00:00.000Z',
    })) as DaemonSessionSummary[];
    const roots = Array.from({ length: 100 }, (_, index) => ({
      sessionId: `s-${index}`,
      displayName: `Root ${index}`,
      sourceType: 'default',
      updatedAt: '2026-01-10T00:00:00.000Z',
    })) as DaemonSessionSummary[];
    const client = treeClient([collapsedParent, ...children, ...roots]);
    const rows = () => container.querySelectorAll('[data-session-id]');
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    renderSection({
      client,
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();
    expect(rows()).toHaveLength(5);
    act(() => expandButton()?.click());
    expect(rows()).toHaveLength(15);
    expect(container.querySelector('[data-session-id="s-13"]')).not.toBeNull();

    // Open a rename on the visible 15th row; the bound must hold in row space.
    renderSection({
      client,
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
      editingSessionId: 's-13',
    });
    await flush();
    expect(rows()).toHaveLength(15);
    expect(container.querySelector('[data-session-id="s-13"]')).not.toBeNull();
    expect(expandButton()).toBeDefined();
  });

  it('reveals children of the 5th root without clipping and counts Show more by remaining roots', async () => {
    const roots = Array.from({ length: 4 }, (_, index) => ({
      sessionId: `r-${index}`,
      displayName: `Root ${index}`,
      sourceType: 'default',
      updatedAt: `2026-01-1${index}T00:00:00.000Z`,
    })) as DaemonSessionSummary[];
    const fifthParent = {
      sessionId: 'r-4',
      displayName: 'Fifth Parent',
      sourceType: 'default',
      updatedAt: '2026-01-05T00:00:00.000Z',
    } as DaemonSessionSummary;
    const fifthChildren = [
      {
        sessionId: 'c-4a',
        displayName: 'Fifth Child A',
        parentSessionId: 'r-4',
        sourceType: 'default',
        updatedAt: '2026-01-06T00:00:00.000Z',
      },
      {
        sessionId: 'c-4b',
        displayName: 'Fifth Child B',
        parentSessionId: 'r-4',
        sourceType: 'default',
        updatedAt: '2026-01-07T00:00:00.000Z',
      },
    ] as DaemonSessionSummary[];
    const sixthRoot = {
      sessionId: 'r-5',
      displayName: 'Sixth Root',
      sourceType: 'default',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as DaemonSessionSummary;

    renderSection({
      client: treeClient([...roots, fifthParent, ...fifthChildren, sixthRoot]),
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).toContain('Show 1 more');
    await act(async () => {
      container
        .querySelector<HTMLElement>('[aria-label="toggle r-4"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.textContent).toContain('Fifth Child A');
    expect(container.textContent).toContain('Fifth Child B');
    expect(container.textContent).toContain('Show 1 more');
    expect(container.textContent).not.toContain('Sixth Root');
  });

  it('auto-expands the active child parent in a secondary workspace', async () => {
    renderSection({
      client: treeClient([parent, child]),
      expanded: true,
      sourceType: 'default',
      activeSessionId: 'child',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).toContain('Derived session');
    expect(
      container
        .querySelector('[data-session-id="child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('1');
  });
});

describe('WorkspaceSection selectionToggle', () => {
  it('hides toggle when collapsed and selects only currently visible rows', async () => {
    const sessions = Array.from({ length: 7 }, (_, index) => ({
      sessionId: `ws-${index}`,
      displayName: `WS Session ${index}`,
      updatedAt: `2026-01-0${index + 1}T00:00:00.000Z`,
    })) as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const onToggleAll = vi.fn();
    const headerActions = vi.fn(() => <span data-testid="header-actions" />);
    const selected = new Set<string>();
    const selectionToggle = {
      isSelectable: () => true,
      isSelected: (session: DaemonSessionSummary) =>
        selected.has(session.sessionId),
      onToggleAll,
      selectAllLabel: 'Select all',
      deselectAllLabel: 'Deselect all',
      selectAllAriaLabel: 'Select all sessions in repo',
      deselectAllAriaLabel: 'Deselect all sessions in repo',
    };

    // Collapsed: toggle is hidden so hidden sessions cannot be selected blindly.
    renderSection({
      client,
      expanded: false,
      headerActions,
      selectionToggle,
    });
    await flush();
    expect(
      container.querySelector(
        'button[aria-label="Select all sessions in repo"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="header-actions"]'),
    ).toBeNull();

    // Expanded with preview limit (5): toggle passes only the 5 rendered rows.
    renderSection({
      client,
      expanded: true,
      headerActions,
      selectionToggle,
    });
    await flush();
    const selectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select all sessions in repo"]',
    );
    expect(selectBtn).not.toBeNull();
    act(() => {
      selectBtn!.click();
    });
    expect(onToggleAll).toHaveBeenCalledTimes(1);
    const [firstBatch, firstSelect] = onToggleAll.mock.calls[0]!;
    expect(firstSelect).toBe(true);
    expect(firstBatch.map((s: DaemonSessionSummary) => s.sessionId)).toEqual([
      'ws-0',
      'ws-1',
      'ws-2',
      'ws-3',
      'ws-4',
    ]);

    // When all visible rows are selected, toggle switches to Deselect all.
    firstBatch.forEach((s: DaemonSessionSummary) => selected.add(s.sessionId));
    renderSection({
      client,
      expanded: true,
      headerActions,
      selectionToggle,
    });
    await flush();
    const deselectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Deselect all sessions in repo"]',
    );
    expect(deselectBtn).not.toBeNull();
    act(() => {
      deselectBtn!.click();
    });
    expect(onToggleAll).toHaveBeenCalledTimes(2);
    expect(onToggleAll.mock.calls[1]![1]).toBe(false);

    // Expanding "Show 2 more" reveals the remaining 2 rows and switches back to Select all.
    const showMoreBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Show 2 more',
    );
    expect(showMoreBtn).toBeDefined();
    act(() => {
      showMoreBtn!.click();
    });
    await flush();
    const selectAllSevenBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select all sessions in repo"]',
    );
    expect(selectAllSevenBtn).not.toBeNull();
    act(() => {
      selectAllSevenBtn!.click();
    });
    expect(
      onToggleAll.mock.calls[2]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toHaveLength(7);
  });

  it('skips sessions inside a collapsed group when toggling workspace selection', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'in-group',
              displayName: 'Grouped session',
              groupId: 'g-1',
            },
            {
              sessionId: 'plain',
              displayName: 'Plain session',
              groupId: null,
            },
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [{ id: 'g-1', name: 'Design', color: 'blue', sortOrder: 0 }],
        }),
      })),
    } as unknown as DaemonClient;
    const onToggleAll = vi.fn();
    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      selectionToggle: {
        isSelectable: () => true,
        isSelected: () => false,
        onToggleAll,
        selectAllLabel: 'Select all',
        deselectAllLabel: 'Deselect all',
        selectAllAriaLabel: 'Select all sessions in repo',
        deselectAllAriaLabel: 'Deselect all sessions in repo',
      },
    });
    await flush();

    // Collapse the "Design" group section so only "Ungrouped" stays visible.
    const groupHeader = container.querySelector<HTMLButtonElement>(
      'section[aria-label="Design"] button[aria-expanded="true"]',
    );
    expect(groupHeader).not.toBeNull();
    act(() => {
      groupHeader!.click();
    });
    await flush();

    const selectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select all sessions in repo"]',
    );
    expect(selectBtn).not.toBeNull();
    act(() => {
      selectBtn!.click();
    });
    expect(onToggleAll).toHaveBeenCalledTimes(1);
    expect(
      onToggleAll.mock.calls[0]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['plain']);
  });

  it('excludes pinned members inside named groups from workspace select-all', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'pinned-in-group',
              displayName: 'Pinned design',
              groupId: 'g-1',
              isPinned: true,
              pinnedAt: '2026-01-02T00:00:00.000Z',
            },
            {
              sessionId: 'plain-in-group',
              displayName: 'Plain design',
              groupId: 'g-1',
            },
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [{ id: 'g-1', name: 'Design', color: 'blue', sortOrder: 0 }],
        }),
      })),
    } as unknown as DaemonClient;
    const onToggleAll = vi.fn();
    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
      selectionToggle: {
        isSelectable: () => true,
        isSelected: () => false,
        onToggleAll,
        selectAllLabel: 'Select all',
        deselectAllLabel: 'Deselect all',
        selectAllAriaLabel: 'Select all sessions in repo',
        deselectAllAriaLabel: 'Deselect all sessions in repo',
      },
    });
    await flush();

    const selectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select all sessions in repo"]',
    );
    expect(selectBtn).not.toBeNull();
    act(() => {
      selectBtn!.click();
    });
    expect(onToggleAll).toHaveBeenCalledTimes(1);
    expect(
      onToggleAll.mock.calls[0]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['plain-in-group']);
  });

  it('deselects a visible session that became ineligible after being selected', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            { sessionId: 's-1', displayName: 'Session 1' },
            { sessionId: 's-2', displayName: 'Session 2' },
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const selected = new Set(['s-1', 's-2']);
    let s2Selectable = true;
    const onToggleAll = vi.fn();
    const toggle = () => ({
      isSelectable: (session: DaemonSessionSummary) =>
        session.sessionId !== 's-2' || s2Selectable,
      isSelected: (session: DaemonSessionSummary) =>
        selected.has(session.sessionId),
      onToggleAll,
      selectAllLabel: 'Select all',
      deselectAllLabel: 'Deselect all',
      selectAllAriaLabel: 'Select all sessions in repo',
      deselectAllAriaLabel: 'Deselect all sessions in repo',
    });

    renderSection({ client, expanded: true, selectionToggle: toggle() });
    await flush();

    // s-2 starts running and becomes unselectable, but remains selected.
    s2Selectable = false;
    renderSection({ client, expanded: true, selectionToggle: toggle() });
    await flush();

    const deselectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Deselect all sessions in repo"]',
    );
    expect(deselectBtn).not.toBeNull();
    act(() => {
      deselectBtn!.click();
    });
    expect(onToggleAll).toHaveBeenCalledTimes(1);
    expect(onToggleAll.mock.calls[0]![1]).toBe(false);
    expect(
      onToggleAll.mock.calls[0]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['s-1', 's-2']);
  });

  it('tracks preview limit, collapse, and Show more for channel-grouped select-all', async () => {
    const sessions = [
      ...Array.from({ length: 7 }, (_, index) => ({
        sessionId: `ding-${index}`,
        displayName: `Ding ${index}`,
        sourceType: 'channel',
        sourceId: 'secondary-ding',
      })),
      {
        sessionId: 'feishu-0',
        displayName: 'Feishu 0',
        sourceType: 'channel',
        sourceId: 'secondary-feishu',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        workspaceChannelTypes: vi.fn().mockResolvedValue([
          {
            type: 'dingtalk',
            displayName: 'DingTalk',
            manageable: true,
            fields: [],
          },
          {
            type: 'feishu',
            displayName: 'Feishu',
            manageable: true,
            fields: [],
          },
        ]),
        workspaceChannels: vi.fn().mockResolvedValue({
          revision: '1',
          instances: {
            'secondary-ding': {
              name: 'secondary-ding',
              config: { type: 'dingtalk' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'connected' },
            },
            'secondary-feishu': {
              name: 'secondary-feishu',
              config: { type: 'feishu' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'connected' },
            },
          },
        }),
      })),
    } as unknown as DaemonClient;
    const onToggleAll = vi.fn();
    renderSection({
      workspace: { ...trustedWorkspace, primary: false },
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      organizationEnabled: true,
      selectionToggle: {
        isSelectable: () => true,
        isSelected: () => false,
        onToggleAll,
        selectAllLabel: 'Select all',
        deselectAllLabel: 'Deselect all',
        selectAllAriaLabel: 'Select all sessions in repo',
        deselectAllAriaLabel: 'Deselect all sessions in repo',
      },
    });
    await flush();

    // Initially DingTalk is preview-limited to 5 + 1 Feishu = 6 visible rows.
    const selectBtn = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Select all sessions in repo"]',
      )!;
    act(() => selectBtn().click());
    expect(
      onToggleAll.mock.calls[0]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['ding-0', 'ding-1', 'ding-2', 'ding-3', 'ding-4', 'feishu-0']);

    // Expand "Show 2 more" inside DingTalk -> now all 8 rows are visible.
    const showMore = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Show 2 more',
    );
    expect(showMore).toBeDefined();
    act(() => showMore!.click());
    await flush();
    act(() => selectBtn().click());
    expect(onToggleAll.mock.calls[1]![0]).toHaveLength(8);

    // Collapse DingTalk -> only Feishu remains visible.
    const dingHeader = container.querySelector<HTMLButtonElement>(
      'section[aria-label="DingTalk"] button[aria-expanded="true"]',
    );
    expect(dingHeader).not.toBeNull();
    act(() => dingHeader!.click());
    await flush();
    act(() => selectBtn().click());
    expect(
      onToggleAll.mock.calls[2]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['feishu-0']);
  });

  it('resets per-group preview counts on workspace collapse and source switch', async () => {
    const groupedPage = {
      sessions: Array.from({ length: 7 }, (_, index) => ({
        sessionId: `g-${index}`,
        displayName: `Group session ${index}`,
        groupId: 'g-1',
      })),
    };
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue(groupedPage),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [{ id: 'g-1', name: 'Design', color: 'blue', sortOrder: 0 }],
        }),
      })),
    } as unknown as DaemonClient;
    const onToggleAll = vi.fn();
    const toggle = {
      isSelectable: () => true,
      isSelected: () => false,
      onToggleAll,
      selectAllLabel: 'Select all',
      deselectAllLabel: 'Deselect all',
      selectAllAriaLabel: 'Select all sessions in repo',
      deselectAllAriaLabel: 'Deselect all sessions in repo',
    };

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sourceType: 'task',
      selectionToggle: toggle,
    });
    await flush();

    // Expand group preview to 7.
    const findShowMore = () =>
      Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'Show 2 more',
      );
    expect(findShowMore()).toBeDefined();
    act(() => findShowMore()!.click());
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Select all sessions in repo"]',
        )!
        .click();
    });
    expect(onToggleAll.mock.calls[0]![0]).toHaveLength(7);

    // Switch sourceType and back -> per-group preview count must reset to 5.
    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sourceType: 'channel',
      selectionToggle: toggle,
    });
    await flush();
    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sourceType: 'task',
      selectionToggle: toggle,
    });
    await flush();
    expect(findShowMore()).toBeDefined();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Select all sessions in repo"]',
        )!
        .click();
    });
    expect(onToggleAll.mock.calls[1]![0]).toHaveLength(5);

    // Expand again, then collapse and re-expand the workspace -> resets to 5.
    act(() => findShowMore()!.click());
    await flush();
    renderSection({
      client,
      expanded: false,
      organizationEnabled: true,
      sourceType: 'task',
      selectionToggle: toggle,
    });
    await flush();
    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sourceType: 'task',
      selectionToggle: toggle,
    });
    await flush();
    expect(findShowMore()).toBeDefined();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Select all sessions in repo"]',
        )!
        .click();
    });
    expect(onToggleAll.mock.calls[2]![0]).toHaveLength(5);
  });

  it('keeps grouped sections mounted during temporary drag collapse', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: Array.from({ length: 7 }, (_, index) => ({
            sessionId: `drag-${index}`,
            displayName: `Drag session ${index}`,
            groupId: 'g-1',
          })),
        }),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [{ id: 'g-1', name: 'Design', color: 'blue', sortOrder: 0 }],
        }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      temporarilyCollapsed: false,
      organizationEnabled: true,
    });
    await flush();
    const groupBefore = container.querySelector('section[aria-label="Design"]');
    expect(groupBefore).not.toBeNull();

    // During workspace drag, the body is hidden via CSS rather than unmounting group sections.
    renderSection({
      client,
      expanded: true,
      temporarilyCollapsed: true,
      organizationEnabled: true,
    });
    await flush();
    const groupDuringDrag = container.querySelector(
      'section[aria-label="Design"]',
    );
    expect(groupDuringDrag).toBe(groupBefore);
  });

  it('includes non-pinned color-grouped sessions and respects color-section collapse on Select all (S1/M14)', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'blue-plain',
              displayName: 'Blue plain',
              color: 'blue',
            },
            {
              sessionId: 'blue-pinned',
              displayName: 'Blue pinned',
              color: 'blue',
              isPinned: true,
              pinnedAt: '2026-01-02T00:00:00.000Z',
            },
            {
              sessionId: 'plain-ungrouped',
              displayName: 'Plain ungrouped',
            },
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const onToggleAll = vi.fn();
    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
      selectionToggle: {
        isSelectable: () => true,
        isSelected: () => false,
        onToggleAll,
        selectAllLabel: 'Select all',
        deselectAllLabel: 'Deselect all',
        selectAllAriaLabel: 'Select all sessions in repo',
        deselectAllAriaLabel: 'Deselect all sessions in repo',
      },
    });
    await flush();

    const selectBtn = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Select all sessions in repo"]',
      )!;
    act(() => selectBtn().click());
    expect(
      onToggleAll.mock.calls[0]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['blue-plain', 'plain-ungrouped']);

    // Collapse the Blue color section -> only ungrouped remains in Select all.
    const blueHeader = container.querySelector<HTMLButtonElement>(
      'section[aria-label="Blue"] button[aria-expanded="true"]',
    );
    expect(blueHeader).not.toBeNull();
    act(() => blueHeader!.click());
    await flush();
    act(() => selectBtn().click());
    expect(
      onToggleAll.mock.calls[1]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['plain-ungrouped']);
  });

  it('includes scheduled-task runs, stamps workspaceCwd, honors disabled, and clears all-unselectable selections', async () => {
    const sessions = [
      {
        sessionId: 'sched-run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
      {
        sessionId: 'ordinary-1',
        displayName: 'Ordinary session',
        sourceType: 'default',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const onToggleAll = vi.fn();

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sourceType: 'default',
      selectionToggle: {
        isSelectable: () => true,
        isSelected: () => false,
        onToggleAll,
        selectAllLabel: 'Select all',
        deselectAllLabel: 'Deselect all',
        selectAllAriaLabel: 'Select all sessions in repo',
        deselectAllAriaLabel: 'Deselect all sessions in repo',
      },
    });
    await flush();

    const selectBtn = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Select all sessions in repo"]',
      )!;
    act(() => selectBtn().click());
    const firstSelected = onToggleAll.mock
      .calls[0]![0] as DaemonSessionSummary[];
    expect(firstSelected.map((s) => s.sessionId)).toEqual([
      'sched-run-1',
      'ordinary-1',
    ]);
    // Collector stamps workspace.cwd onto sessions that omit workspaceCwd (D4-2).
    expect(
      firstSelected.every((s) => s.workspaceCwd === trustedWorkspace.cwd),
    ).toBe(true);

    // Collapse the scheduled-task section -> only the ordinary session remains.
    const schedHeader = container.querySelector<HTMLButtonElement>(
      'section[aria-label="Review PRs"] button[aria-expanded="true"]',
    );
    expect(schedHeader).not.toBeNull();
    act(() => schedHeader!.click());
    await flush();
    act(() => selectBtn().click());
    expect(
      onToggleAll.mock.calls[1]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['ordinary-1']);

    // Re-expand and verify disabled toggle blocks interaction (D4-4).
    const schedCollapsedHeader = container.querySelector<HTMLButtonElement>(
      'section[aria-label="Review PRs"] button[aria-expanded="false"]',
    );
    act(() => schedCollapsedHeader!.click());
    await flush();
    onToggleAll.mockClear();
    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sourceType: 'default',
      selectionToggle: {
        isSelectable: () => true,
        isSelected: () => false,
        onToggleAll,
        disabled: true,
        selectAllLabel: 'Select all',
        deselectAllLabel: 'Deselect all',
        selectAllAriaLabel: 'Select all sessions in repo',
        deselectAllAriaLabel: 'Deselect all sessions in repo',
      },
    });
    await flush();
    expect(selectBtn().disabled).toBe(true);
    act(() => selectBtn().click());
    expect(onToggleAll).not.toHaveBeenCalled();

    // All visible rows unselectable, yet one is already checked -> shows
    // Deselect all and clears that selected row (D4-5).
    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sourceType: 'default',
      selectionToggle: {
        isSelectable: () => false,
        isSelected: (session) => session.sessionId === 'ordinary-1',
        onToggleAll,
        selectAllLabel: 'Select all',
        deselectAllLabel: 'Deselect all',
        selectAllAriaLabel: 'Select all sessions in repo',
        deselectAllAriaLabel: 'Deselect all sessions in repo',
      },
    });
    await flush();
    const deselectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Deselect all sessions in repo"]',
    );
    expect(deselectBtn).not.toBeNull();
    act(() => deselectBtn!.click());
    expect(onToggleAll).toHaveBeenCalledTimes(1);
    expect(onToggleAll.mock.calls[0]![1]).toBe(false);
    expect(
      onToggleAll.mock.calls[0]![0].map(
        (s: DaemonSessionSummary) => s.sessionId,
      ),
    ).toEqual(['ordinary-1']);
  });
});
