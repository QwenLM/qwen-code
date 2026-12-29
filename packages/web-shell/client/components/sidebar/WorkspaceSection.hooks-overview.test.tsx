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
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

const {
  workspaceGit,
  workspaceGitBranches,
  workspaceGitCheckout,
  pickerWorkspaceClient,
} = vi.hoisted(() => {
  const workspaceGit = vi.fn();
  const workspaceGitBranches = vi.fn();
  const workspaceGitCheckout = vi.fn();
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

const { I18nProvider } = await import('../../i18n');
const { SidebarHoverSuppressionContext } = await import(
  './sidebar-hover-suppression'
);
const { WorkspaceSection } = await import('./WorkspaceSection');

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

function renderSection(
  overrides: Partial<{
    workspace: DaemonWorkspaceCapability;
    client: DaemonClient;
    overviewEnabled: boolean;
  }> = {},
): void {
  act(() => {
    root.render(
      <SidebarHoverSuppressionContext.Provider value={false}>
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={overrides.workspace ?? trustedWorkspace}
            client={overrides.client ?? makeClient()}
            reloadToken={0}
            untrustedLabel="Untrusted"
            readOnlyLabel="Read-only"
            trustToOpenLabel="Trust to open"
            noSessionsLabel="No sessions"
            loadErrorLabel="Load failed"
            overviewEnabled={overrides.overviewEnabled}
          />
        </I18nProvider>
      </SidebarHoverSuppressionContext.Provider>,
    );
  });
}

/** A client whose facet calls are observable, for the overview gating tests. */
function makeOverviewClient(): DaemonClient & {
  workspaceMcp: ReturnType<typeof vi.fn>;
} {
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
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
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

/** Open the workspace hover popover (300 ms delay) and return its dialog. */
async function openDetailsDialog(): Promise<HTMLElement> {
  vi.useFakeTimers();
  const headerRow = container.querySelector<HTMLElement>(
    '[class*="headerRow"]',
  );
  await act(async () => {
    headerRow?.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
  vi.useRealTimers();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog).not.toBeNull();
  return dialog!;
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

describe('WorkspaceSection hooks overview gating', () => {
  it('withholds retained non-hooks facets after a workspace loses trust', async () => {
    const client = makeOverviewClient();
    renderSection({ client, overviewEnabled: true });
    await flush();
    const tooltip = await openDetailsDialog();
    await flush();
    expect(tooltip.textContent).toContain('MCP');
    expect(client.workspaceMcp).toHaveBeenCalledOnce();
    renderSection({
      client,
      overviewEnabled: true,
      workspace: untrustedWorkspace,
    });
    await flush();
    expect(
      document.querySelector('[role="dialog"]')?.textContent,
    ).not.toContain('MCP');
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
  });

  it('fetches the pending approval facet without opening trusted facets', async () => {
    const client = makeOverviewClient();
    const baseByCwd = client.workspaceByCwd;
    const workspaceHooks = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/danger',
      initialized: false,
      hooks: [],
      pendingApproval: true,
      pendingApprovalHash: 'hash-pending',
      pendingApprovalHooks: ['PreToolUse: ./check.sh'],
    });
    Object.assign(client, {
      workspaceHooks,
      workspaceByCwd: vi.fn((cwd: string) => ({
        ...baseByCwd(cwd),
        workspaceHooks,
      })),
    });
    renderSection({
      client,
      workspace: untrustedWorkspace,
      overviewEnabled: true,
    });
    await flush();
    const tooltip = await openDetailsDialog();
    await flush();

    const facet = tooltip.querySelector(
      '[data-web-shell-workspace-overview="hooks"]',
    );
    expect(facet).not.toBeNull();
    expect(facet?.textContent).toMatch(/1/);
    expect(workspaceHooks).toHaveBeenCalled();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
  });
});
