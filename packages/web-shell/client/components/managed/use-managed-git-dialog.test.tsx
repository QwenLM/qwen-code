// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { WebShellPortalRootContext } from '../../portalRoot';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionWorktree,
} from './managed-agent-provider';
import { useManagedGitDialog } from './use-managed-git-dialog';

describe('useManagedGitDialog lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;

  const makeProvider = () =>
    ({
      workspaceGit: {
        readWorkspaceGit: vi.fn().mockRejectedValue(new Error('Unavailable')),
        getWorkspaceGitHubCredentialStatus: vi.fn(),
        setWorkspaceGitHubCredential: vi.fn(),
      },
    }) as unknown as ManagedAgentProvider;

  function Probe({
    provider,
    sessionId = 's1',
    interactive = true,
    findSession,
  }: {
    provider: ManagedAgentProvider;
    sessionId?: string;
    interactive?: boolean;
    findSession?: (id: string) => ManagedAgentSessionSummary | undefined;
  }) {
    const { openGit, gitDialog } = useManagedGitDialog({
      provider,
      workspaceId: 'ws',
      sessionId,
      interactive,
      findSession,
    });
    return (
      <div>
        <button
          type="button"
          id="menu-trigger"
          onClick={(event) => openGit?.({ sessionId }, event.currentTarget)}
        >
          menu
        </button>
        {gitDialog}
      </div>
    );
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('opens synchronously, closes on scope changes, and restores unclaimed focus on close', async () => {
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe provider={provider} />
        </I18nProvider>,
      );
    });
    const trigger =
      container.querySelector<HTMLButtonElement>('#menu-trigger')!;
    await act(async () => trigger.click());
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () =>
      dialog
        .querySelector<HTMLButtonElement>('[data-slot=dialog-close]')!
        .click(),
    );
    expect(dialog.isConnected).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(trigger);

    await act(async () => trigger.click());
    expect(document.querySelector('[role=dialog]')).toBeTruthy();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe provider={provider} sessionId="s2" />
        </I18nProvider>,
      );
    });
    expect(document.querySelector('[role=dialog]')).toBeNull();
  });

  it('blocks inspectTree when workspace state is not ready on the hook-only gate', async () => {
    const portal = document.body.appendChild(document.createElement('div'));
    const provider = {
      workspaceGit: {
        readWorkspaceGit: vi
          .fn()
          .mockImplementation(async (req: { operation: string }) =>
            req.operation === 'status'
              ? {
                  operation: 'status',
                  data: {
                    v: 2,
                    branch: 'main',
                    detached: false,
                    hasHead: true,
                    staged: 0,
                    unstaged: 0,
                    untracked: 0,
                    conflicted: 0,
                  },
                }
              : {
                  operation: 'diff',
                  data: {
                    v: 1,
                    available: true,
                    filesCount: 0,
                    linesAdded: 0,
                    linesRemoved: 0,
                    files: [],
                    hiddenCount: 0,
                  },
                },
          ),
        inspectWorkspaceGit: vi.fn(),
        getWorkspaceGitHubCredentialStatus: vi.fn(),
        setWorkspaceGitHubCredential: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    const worktree: ManagedSessionWorktree = {
      id: 't1',
      sessionId: 's1',
      workspaceId: 'ws',
      branch: 'main',
      baseCommit: 'a'.repeat(40),
      cwdRelative: '.',
      operationId: 'op',
      revision: 1,
      state: 'ready',
      gitInspect: true,
    } as ManagedSessionWorktree;
    const summary = (state: string) =>
      ({
        sessionId: 's1',
        workspace: { workspaceId: 'ws', cwdRelative: '.', state },
        worktree,
      }) as unknown as ManagedAgentSessionSummary;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <Probe provider={provider} findSession={() => summary('blocked')} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('#menu-trigger')!.click(),
    );
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(
      [...portal.querySelectorAll('button')].some(
        (b) => b.textContent === 'Session changes',
      ),
    ).toBe(false);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <Probe provider={provider} findSession={() => summary('ready')} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    // scope did not change, dialog still open; re-open explicitly if needed
    if (!portal.querySelector('[role=dialog]')) {
      await act(async () =>
        container.querySelector<HTMLButtonElement>('#menu-trigger')!.click(),
      );
      await act(async () => new Promise((r) => setTimeout(r, 20)));
    }
    expect(
      [...portal.querySelectorAll('button')].some(
        (b) => b.textContent === 'Session changes',
      ),
    ).toBe(true);
    portal.remove();
  });
});
