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

const CWDS = ['/work/alpha', '/work/beta'];
const WORKSPACES: DaemonWorkspaceCapability[] = CWDS.map((cwd, index) => ({
  id: `ws-${index}`,
  cwd,
  primary: false,
  trusted: true,
  removable: true,
}));
const emptyLiveState = () => ({
  v: 1,
  catalogVersion: { generation: 'g', revision: 1 },
  sessions: [],
});

function makeClient() {
  const calls: Array<{ cwd: string; group?: string; sortBy?: string }> = [];
  const client = {
    workspaceByCwd: (cwd: string) => ({
      listWorkspaceSessionsPage: async (options: { group?: string }) => {
        calls.push({
          cwd,
          group: options?.group,
          sortBy: (options as { sortBy?: string }).sortBy,
        });
        return {
          sessions: [
            {
              sessionId: `${cwd}-s1`,
              workspaceCwd: cwd,
              displayName: `${cwd} chat`,
            } as DaemonSessionSummary,
          ],
        };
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
  return { client, calls };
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

async function mountBoth(client: DaemonClient, sortSupported: boolean) {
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
      sessionSort: 'recencyAt',
      sessionSortSupported: sortSupported,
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
            untrustedLabel="Untrusted workspace"
            readOnlyLabel="Read-only workspace"
            trustToOpenLabel="Trust to open"
            noSessionsLabel="No sessions"
            loadErrorLabel="Could not load sessions"
            ungroupedLabel="Ungrouped"
            renderSession={(session) => (
              <div key={session.sessionId}>{session.displayName}</div>
            )}
            expanded
            organizationEnabled
            sortBy="recencyAt"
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

function countPerCwd(calls: Array<{ cwd: string }>): Map<string, number> {
  const perCwd = new Map<string, number>();
  for (const call of calls) {
    perCwd.set(call.cwd, (perCwd.get(call.cwd) || 0) + 1);
  }
  return perCwd;
}

describe('WorkspaceSection + sidebar catalogs share one catalog page', () => {
  it('issues exactly one active catalog request per workspace on a single real store', async () => {
    const { client, calls } = makeClient();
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
    const { client, calls } = makeClient();
    await mountBoth(client, false);
    const counts = [...countPerCwd(calls).values()];
    expect(counts.some((n) => n > 1)).toBe(true);
  });
});
