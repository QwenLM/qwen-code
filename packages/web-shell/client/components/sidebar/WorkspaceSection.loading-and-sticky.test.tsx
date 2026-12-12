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

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE: DaemonWorkspaceCapability = {
  id: 'ws-qwen',
  cwd: '/work/qwen-code',
  primary: false,
  trusted: true,
  removable: true,
};

const workspaceGit = vi.fn().mockResolvedValue({
  isGitRepo: true,
  branch: 'main',
  dirty: false,
  ahead: 0,
  behind: 0,
});

let container: HTMLDivElement;
let root: Root;

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderSection(
  overrides: Partial<Parameters<typeof WorkspaceSection>[0]> = {},
): void {
  const client =
    overrides.client ??
    ({
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WorkspaceSection
          workspace={WORKSPACE}
          client={client}
          reloadToken={0}
          untrustedLabel="Untrusted workspace"
          readOnlyLabel="Read-only workspace"
          trustToOpenLabel="Trust to open"
          noSessionsLabel="No sessions"
          loadErrorLabel="Could not load sessions"
          ungroupedLabel="Ungrouped"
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

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('WorkspaceSection loading skeleton, sticky header, and touch sizing', () => {
  it('renders an accessible loading skeleton while initial sessions are pending and clears it on settle', async () => {
    let resolvePage:
      | ((value: { sessions: DaemonSessionSummary[] }) => void)
      | undefined;
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn(
          () =>
            new Promise<{ sessions: DaemonSessionSummary[] }>((resolve) => {
              resolvePage = resolve;
            }),
        ),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true });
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
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn(),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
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
