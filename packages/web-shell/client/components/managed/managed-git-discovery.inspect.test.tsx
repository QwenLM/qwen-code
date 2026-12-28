// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';
import { useManagedGitDialog } from './use-managed-git-dialog';

const workspace = { workspaceId: 'ws', cwdRelative: 'src' };
const session = { ...workspace, sessionId: 's' };
const host = (fetch: typeof globalThis.fetch) =>
  createJavaManagedAgentProvider({
    baseUrl: 'https://managed.test',
    discoverWorkspaceGit: true,
    fetch,
  });

it('keeps an in-flight capability recheck active when inspect returns 403', async () => {
  const summary = makeManagedSessionSummary('s', {
    workspace,
    worktree: {
      ...session,
      id: 't',
      revision: 2,
      state: 'ready',
      branch: 'test',
      baseCommit: 'a'.repeat(40),
    },
  });
  const recheck = Promise.withResolvers<{ gitInspect: boolean }>();
  let recheckSignal: AbortSignal | undefined;
  let capCalls = 0;
  const provider = {
    ...host(vi.fn()),
    gitDiscovery: {
      readWorkspaceGit: vi.fn().mockResolvedValue({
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
      }),
      capabilities: (_scope: unknown, signal?: AbortSignal) => {
        capCalls++;
        if (capCalls === 1) return Promise.resolve({ gitInspect: true });
        recheckSignal = signal;
        return recheck.promise;
      },
      inspectWorkspaceGit: vi
        .fn()
        .mockRejectedValue(
          new JavaManagedAgentHttpError(403, 'forbidden', 'forbidden'),
        ),
    },
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  let openFn:
    | ((
        target: { sessionId: string },
        trigger: HTMLButtonElement | null,
      ) => void)
    | undefined;
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
      findSession: () => summary,
    });
    openFn = git.openGit;
    return (
      <I18nProvider language="en">
        <div data-inspect={String(git.access?.gitInspect)}>{git.gitDialog}</div>
      </I18nProvider>
    );
  }
  const opener = document.body.appendChild(document.createElement('button'));
  try {
    await act(async () => root.render(<Probe />));
    await vi.waitFor(() => expect(capCalls).toBe(1));
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    await act(async () => openFn?.({ sessionId: 's' }, opener));
    await act(async () => window.dispatchEvent(new Event('focus')));
    await vi.waitFor(() => expect(recheckSignal).toBeDefined());
    let tab: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      tab = [...document.querySelectorAll('[role=dialog] button')].find(
        (b) => b.textContent === 'Session changes',
      ) as HTMLButtonElement | undefined;
      expect(tab).toBeTruthy();
    });
    await act(async () => tab!.click());
    await vi.waitFor(() => {
      expect(container.firstElementChild?.getAttribute('data-inspect')).toBe(
        'false',
      );
    });
    expect(recheckSignal?.aborted).toBe(false);
    await act(async () => recheck.resolve({ gitInspect: true }));
    await vi.waitFor(() => {
      expect(container.firstElementChild?.getAttribute('data-inspect')).toBe(
        'true',
      );
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    opener.remove();
  }
});
