// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { SidebarCreations } from './PendingSessions';
import styles from './WebShellSidebar.module.css';

const { workspaceGit } = vi.hoisted(() => ({ workspaceGit: vi.fn() }));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: { workspaceByCwd: () => ({ workspaceGit }) },
      capabilities: { features: [] },
    }),
  };
});

const { I18nProvider } = await import('../../i18n');
const { WorkspaceSection } = await import('./WorkspaceSection');

let root: Root;
let container: HTMLDivElement;

function makeClient(list: ReturnType<typeof vi.fn>): DaemonClient {
  return {
    workspaceByCwd: vi.fn(() => ({
      workspaceGit,
      listWorkspaceSessionsPage: list,
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    })),
  } as unknown as DaemonClient;
}

function makeCreations(
  client: DaemonClient,
  cwd: string,
  session?: DaemonSessionSummary,
  expectsSecondaryMeta = false,
): SidebarCreations {
  return {
    rows: [
      {
        key: 1,
        client,
        workspaceCwd: cwd,
        sourceType: 'default',
        displayName: 'Optimistic row',
        expectsSecondaryMeta,
        startedAt: Date.now(),
        ...(session ? { session } : {}),
      },
    ],
    remove: vi.fn(),
  };
}

function renderSection(
  cwd: string,
  client: DaemonClient,
  creations: SidebarCreations,
  options: { detailed?: boolean; isTouchActions?: boolean } = {},
): void {
  const workspace: DaemonWorkspaceCapability = {
    id: cwd,
    cwd,
    primary: true,
    trusted: true,
    removable: false,
  };
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WorkspaceSection
          workspace={workspace}
          client={client}
          reloadToken={0}
          expanded
          untrustedLabel="Untrusted"
          readOnlyLabel="Read-only"
          trustToOpenLabel="Trust to open"
          noSessionsLabel="No sessions"
          loadErrorLabel="Load failed"
          organizationEnabled={false}
          sessionCatalogRequestsEnabled
          ungroupedLabel="Ungrouped"
          creations={creations}
          detailed={options.detailed}
          isTouchActions={options.isTouchActions}
          renderSession={(session: DaemonSessionSummary) => (
            <div key={session.sessionId}>{session.displayName}</div>
          )}
        />
      </I18nProvider>,
    );
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('WorkspaceSection optimistic creations', () => {
  it('keeps an allocated creation row visible when the catalog load fails', async () => {
    const cwd = '/tmp/creations-error';
    const client = makeClient(vi.fn().mockRejectedValue(new Error('boom')));
    const session: DaemonSessionSummary = {
      sessionId: 'opt-1',
      workspaceCwd: cwd,
      displayName: 'Optimistic row',
      createdAt: new Date().toISOString(),
    };
    renderSection(cwd, client, makeCreations(client, cwd, session));
    await flush();
    await flush();

    expect(container.textContent).toContain('Load failed');
    expect(container.textContent).toContain('Optimistic row');
  });

  it('keeps an allocated creation row out of the skeleton while the first catalog page is unresolved', async () => {
    const cwd = '/tmp/creations-loading';
    const client = makeClient(vi.fn(() => new Promise(() => {})));
    const session: DaemonSessionSummary = {
      sessionId: 'opt-loading',
      workspaceCwd: cwd,
      displayName: 'Optimistic row',
      createdAt: new Date().toISOString(),
    };
    renderSection(cwd, client, makeCreations(client, cwd, session));
    await flush();
    await flush();

    expect(container.textContent).toContain('Optimistic row');
    expect(
      container.querySelector('[data-web-shell-workspace-sessions-loading]'),
    ).toBeNull();
  });

  it('shows a creating placeholder without the empty label before allocation', async () => {
    const cwd = '/tmp/creations-pending';
    const client = makeClient(vi.fn().mockResolvedValue({ sessions: [] }));
    renderSection(cwd, client, makeCreations(client, cwd));
    await flush();

    expect(container.textContent).toContain('Optimistic row');
    expect(container.textContent).not.toContain('No sessions');
    expect(
      container.querySelector('[role="status"][aria-disabled="true"]'),
    ).not.toBeNull();
  });

  it('renders the detailed placeholder with its reserved meta slot', async () => {
    const cwd = '/tmp/creations-pending-detailed';
    const client = makeClient(vi.fn().mockResolvedValue({ sessions: [] }));
    renderSection(cwd, client, makeCreations(client, cwd), {
      detailed: true,
    });
    await flush();

    const row = container.querySelector(
      '[role="status"][aria-disabled="true"]',
    );
    expect(row?.classList.contains(styles.detailedRow)).toBe(true);
    expect(row?.querySelector(`.${styles.sessionMetaSlot}`)).not.toBeNull();
  });

  it('renders the touch two-line placeholder with its reserved meta line', async () => {
    const cwd = '/tmp/creations-pending-touch';
    const client = makeClient(vi.fn().mockResolvedValue({ sessions: [] }));
    renderSection(cwd, client, makeCreations(client, cwd, undefined, true), {
      isTouchActions: true,
    });
    await flush();

    const row = container.querySelector(
      '[role="status"][aria-disabled="true"]',
    );
    expect(row?.classList.contains(styles.sessionRowTwoLine)).toBe(true);
    expect(
      row?.querySelector(`.${styles.sessionSecondaryMetaPlaceholder}`),
    ).not.toBeNull();
  });

  it('keeps touch placeholders single-line when no secondary meta is expected', async () => {
    const cwd = '/tmp/creations-pending-touch-compact';
    const client = makeClient(vi.fn().mockResolvedValue({ sessions: [] }));
    renderSection(cwd, client, makeCreations(client, cwd), {
      isTouchActions: true,
    });
    await flush();

    const row = container.querySelector(
      '[role="status"][aria-disabled="true"]',
    );
    expect(row?.classList.contains(styles.sessionRowTwoLine)).toBe(false);
    expect(row?.querySelector(`.${styles.sessionSecondaryMeta}`)).toBeNull();
  });
});
