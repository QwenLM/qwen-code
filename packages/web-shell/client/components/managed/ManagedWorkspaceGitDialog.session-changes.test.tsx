// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import type { JavaManagedAgentClient } from './java-managed-agent-client';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type { ManagedSessionWorktree } from './managed-agent-provider';

const status = {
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
};
const diff = {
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
};
const changes = {
  operation: 'changes',
  data: {
    v: 1,
    baseCommit: 'a'.repeat(40),
    head: 'b'.repeat(40),
    snapshot: 'c'.repeat(64),
    files: [{ path: 'a.ts', status: 'M' }],
  },
};

let container: HTMLDivElement;
let portal: HTMLDivElement;
let root: Root;

beforeEach(() => {
  portal = document.body.appendChild(document.createElement('div'));
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  portal.remove();
});

async function mount(
  overrides: Partial<Parameters<typeof ManagedWorkspaceGitDialog>[0]> = {},
  tree: ManagedSessionWorktree,
) {
  const readWorkspaceGit = vi.fn(async (req: { operation: string }) =>
    req.operation === 'status' ? status : diff,
  );
  const inspectWorkspaceGit = vi.fn(async () => changes);
  const client = {
    readWorkspaceGit,
    inspectWorkspaceGit,
  } as unknown as JavaManagedAgentClient;
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <ManagedWorkspaceGitDialog
            client={client}
            locator={{ sessionId: 's1' }}
            onClose={onClose}
            inspectTree={tree}
            {...overrides}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { client, readWorkspaceGit, inspectWorkspaceGit, onClose };
}

const baseTree: ManagedSessionWorktree = {
  id: 'wt1',
  sessionId: 's1',
  workspaceId: 'ws',
  branch: 'main',
  baseCommit: 'a'.repeat(40),
  cwdRelative: '.',
  operationId: 'op1',
  state: 'ready',
  revision: 1,
  gitInspect: true,
} as ManagedSessionWorktree;

it('keeps the Session changes panel and does not refetch status when unrelated tree metadata changes', async () => {
  const { client, readWorkspaceGit, inspectWorkspaceGit } = await mount(
    {},
    baseTree,
  );
  const tab = [...portal.querySelectorAll('button')].find(
    (b) => b.textContent === 'Session changes',
  )!;
  await act(async () => tab.click());
  expect(portal.querySelector('[aria-label="Session changes"]')).not.toBeNull();
  const callsBefore = readWorkspaceGit.mock.calls.length;
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <ManagedWorkspaceGitDialog
            client={client}
            locator={{ sessionId: 's1' }}
            onClose={() => {}}
            inspectTree={
              {
                ...baseTree,
                branch: 'renamed-branch',
                operationId: 'op2',
                errorCode: undefined,
              } as ManagedSessionWorktree
            }
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(portal.querySelector('[aria-label="Session changes"]')).not.toBeNull();
  expect(readWorkspaceGit.mock.calls.length).toBe(callsBefore);
  expect(inspectWorkspaceGit).toHaveBeenCalledTimes(1);
});
