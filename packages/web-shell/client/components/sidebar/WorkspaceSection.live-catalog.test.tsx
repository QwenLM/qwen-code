// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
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
import { I18nProvider } from '../../i18n';
import { WorkspaceSection } from './WorkspaceSection';
import { useSidebarSecondaryCatalogs } from './use-sidebar-secondary-catalogs';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const WORKSPACE: DaemonWorkspaceCapability = {
  id: 'ws-qwen',
  cwd: '/work/qwen-code',
  primary: false,
  trusted: true,
  removable: true,
};
const CWDS = ['/work/alpha', '/work/beta'];
const WORKSPACES: DaemonWorkspaceCapability[] = CWDS.map((cwd, index) => ({
  id: `ws-${index}`,
  cwd,
  primary: false,
  trusted: true,
  removable: true,
}));
const workspaceGit = vi.fn().mockResolvedValue({
  isGitRepo: true,
  branch: 'main',
  dirty: false,
  ahead: 0,
  behind: 0,
});
const LABELS = {
  untrustedLabel: 'Untrusted workspace',
  readOnlyLabel: 'Read-only workspace',
  trustToOpenLabel: 'Trust to open',
  noSessionsLabel: 'No sessions',
  loadErrorLabel: 'Could not load sessions',
  ungroupedLabel: 'Ungrouped',
};
const emptyLiveState = () => ({
  v: 1,
  catalogVersion: { generation: 'g', revision: 1 },
  sessions: [],
});
type RecordedCall = {
  cwd: string;
  group?: string;
  sortBy?: string;
  groupByParent?: boolean;
};
type ListPage = (options: unknown, cwd: string) => unknown;
function makeClient(listPage?: ListPage, calls?: RecordedCall[]): DaemonClient {
  const client = {
    workspaceByCwd: (cwd: string) => ({
      workspaceGit,
      listWorkspaceSessionsPage: async (options: unknown) => {
        calls?.push({
          cwd,
          group: (options as { group?: string })?.group,
          sortBy: (options as { sortBy?: string })?.sortBy,
          groupByParent: (options as { groupByParent?: boolean })
            ?.groupByParent,
        });
        if (listPage) return listPage(options, cwd);
        return { sessions: [] };
      },
      listSessionGroups: async () => ({ groups: [], colorOptions: [] }),
      getSessionsLiveState: async () => emptyLiveState(),
    }),
    getSessionsLiveState: async ({ workspaces }: { workspaces: string[] }) => ({
      workspaces: workspaces.map((cwd) => ({
        workspace: cwd,
        cwd,
        ...emptyLiveState(),
      })),
    }),
    getWorkspaceSessionLiveState: async () => emptyLiveState(),
  } as unknown as DaemonClient;
  return client;
}
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.useRealTimers();
});
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
function renderSection(
  overrides: Partial<Parameters<typeof WorkspaceSection>[0]> = {},
): void {
  const client = overrides.client ?? makeClient();
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WorkspaceSection
          workspace={WORKSPACE}
          client={client}
          reloadToken={0}
          {...LABELS}
          renderSession={(session) => (
            <div key={session.sessionId}>
              {session.displayName ?? session.sessionId}
            </div>
          )}
          expanded
          {...overrides}
        />
      </I18nProvider>,
    );
  });
}
describe('WorkspaceSection loading skeleton, sticky header, and touch sizing', () => {
  it('renders an accessible loading skeleton while initial sessions are pending and clears it on settle', async () => {
    let resolvePage:
      | ((value: { sessions: DaemonSessionSummary[] }) => void)
      | undefined;
    const listPage = vi.fn(
      () =>
        new Promise<{ sessions: DaemonSessionSummary[] }>((resolve) => {
          resolvePage = resolve;
        }),
    );
    renderSection({ client: makeClient(listPage), expanded: true });
    await flush();
    const skeleton = container.querySelector<HTMLElement>(
      '[data-web-shell-workspace-sessions-loading]',
    );
    expect(skeleton).not.toBeNull();
    expect(skeleton?.getAttribute('role')).toBe('status');
    expect(skeleton?.getAttribute('aria-busy')).toBe('true');
    expect(
      skeleton?.querySelectorAll('[data-web-shell-workspace-skeleton-row]'),
    ).toHaveLength(3);
    expect(container.textContent).not.toContain('No sessions');
    await act(async () => {
      resolvePage?.({
        sessions: [{ sessionId: 's-settled', displayName: 'Settled chat' }],
      });
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-web-shell-workspace-sessions-loading]'),
    ).toBeNull();
    expect(container.textContent).toContain('Settled chat');
  });
  it('shows the loading skeleton while awaiting initial live-state sync before fetch starts', async () => {
    renderSection({
      client: makeClient(vi.fn()),
      expanded: true,
      sessionLiveStateEnabled: true,
      sessionCatalogRequestsEnabled: true,
    });
    await flush();
    expect(
      container.querySelector('[data-web-shell-workspace-sessions-loading]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('No sessions');
  });
  it('marks expanded workspace headers sticky on headerRow for secondary and on section for primary, and clears sticky when collapsed', async () => {
    renderSection({
      expanded: true,
      renderSessions: true,
      isTouchActions: true,
    });
    await flush();
    const secondarySticky = container.querySelector<HTMLElement>(
      '[data-web-shell-workspace-header-sticky]',
    );
    expect(secondarySticky).not.toBeNull();
    expect(secondarySticky?.className).toContain('headerRow');
    expect(secondarySticky?.className).toContain('headerRowTouch');
    renderSection({
      expanded: true,
      renderSessions: false,
      isTouchActions: true,
    });
    await flush();
    const primarySticky = container.querySelector<HTMLElement>(
      '[data-web-shell-workspace-header-sticky]',
    );
    expect(primarySticky).not.toBeNull();
    expect(primarySticky?.className).toContain('section');
    expect(primarySticky?.className).not.toContain('headerRow');
    renderSection({
      expanded: false,
      renderSessions: true,
    });
    await flush();
    expect(
      container.querySelector('[data-web-shell-workspace-header-sticky]'),
    ).toBeNull();
  });
});
async function mountBoth(
  client: DaemonClient,
  sortSupported: boolean,
  options: { groupByParent?: boolean } = {},
) {
  const requestSort = sortSupported ? 'recencyAt' : undefined;
  function Probe() {
    useSidebarSecondaryCatalogs({
      client,
      displayedWorkspaces: WORKSPACES,
      liveStateWorkspaceCwdSet: new Set(CWDS),
      workspaceOrder: CWDS,
      primaryWorkspaceCwd: undefined,
      primaryExpanded: true,
      secondaryExpanded: {},
      activeWorkspaceCwds: [],
      workspaceSessionLiveStateEnabled: true,
      workspaceSessionLiveStateBatchSupported: true,
      sessionLiveStatePollIntervalMs: 1_000,
      organizationEnabled: true,
      channelGroupingEnabled: false,
      secondaryWorkspaceCwds: CWDS,
      requestSort,
      ...(options.groupByParent ? { groupByParent: true } : {}),
      selectedSessionSource: undefined,
      sessionCatalogRequestsEnabled: true,
      statusSurfaceHidden: false,
      secondaryWorkspaceSessionLiveStateEnabled: true,
      onCatalogVersionChange: () => undefined,
    });
    return (
      <I18nProvider language="en">
        {WORKSPACES.map((workspace) => (
          <WorkspaceSection
            key={workspace.cwd}
            workspace={workspace}
            client={client}
            reloadToken={0}
            {...LABELS}
            renderSession={(session) => (
              <div key={session.sessionId}>{session.displayName}</div>
            )}
            expanded
            organizationEnabled
            sortBy="recencyAt"
            groupByParent={options.groupByParent ?? false}
            sessionLiveStateEnabled
            sessionCatalogRequestsEnabled
          />
        ))}
      </I18nProvider>
    );
  }
  await act(async () => {
    root.render(<Probe />);
  });
  for (let i = 0; i < 12; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
  }
}
function countPerCwd(calls: RecordedCall[]): Map<string, number> {
  const perCwd = new Map<string, number>();
  for (const call of calls) {
    perCwd.set(call.cwd, (perCwd.get(call.cwd) || 0) + 1);
  }
  return perCwd;
}
const catalogClient = () => {
  const calls: RecordedCall[] = [];
  const client = makeClient(
    (_options, cwd) => ({
      sessions: [
        {
          sessionId: `${cwd}-s1`,
          workspaceCwd: cwd,
          displayName: `${cwd} chat`,
        } as DaemonSessionSummary,
      ],
    }),
    calls,
  );
  return { client, calls };
};
describe('WorkspaceSection + sidebar catalogs share one catalog page', () => {
  it('issues exactly one active catalog request per workspace on a single real store', async () => {
    const { client, calls } = catalogClient();
    await mountBoth(client, true);
    const perCwd = countPerCwd(calls);
    for (const cwd of CWDS) {
      expect(perCwd.get(cwd)).toBe(1);
    }
    // The shared page must actually reach the rendered rows: a subscription
    // drifting to an unfilled key would still show a request count of one
    // while the section renders its empty state.
    expect(container.textContent).toContain('/work/alpha chat');
    expect(container.textContent).toContain('/work/beta chat');
    expect(container.textContent).not.toContain('No sessions');
  });
  it('falls back to a second request when the sort key drifts apart (drift witness)', async () => {
    const { client, calls } = catalogClient();
    await mountBoth(client, false);
    const counts = [...countPerCwd(calls).values()];
    expect(counts.some((n) => n > 1)).toBe(true);
  });
  it('shares the grouped active catalog page when groupByParent is enabled on both sides', async () => {
    const { client, calls } = catalogClient();
    await mountBoth(client, true, { groupByParent: true });
    const perCwd = countPerCwd(calls);
    for (const cwd of CWDS) {
      expect(perCwd.get(cwd)).toBe(1);
    }
    expect(calls.every((call) => call.groupByParent === true)).toBe(true);
    expect(container.textContent).toContain('/work/alpha chat');
    expect(container.textContent).toContain('/work/beta chat');
  });
});
