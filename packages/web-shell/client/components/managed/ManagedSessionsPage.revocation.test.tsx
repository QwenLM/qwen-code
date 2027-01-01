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
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionWorktree,
} from './managed-agent-provider';
import type { ManagedSidebarHostFilters } from './managed-sidebar-bridge';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';

vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

const workspace = { workspaceId: 'ws', cwdRelative: '.', state: 'ready' };
const readyWorktree: ManagedSessionWorktree = {
  sessionId: 's1',
  workspaceId: 'ws',
  cwdRelative: '.',
  id: 'tree',
  operationId: 'op',
  revision: 1,
  branch: 'main',
  state: 'ready',
  baseCommit: 'a'.repeat(40),
  gitInspect: true,
} as ManagedSessionWorktree;

const changesReply = {
  operation: 'changes',
  data: {
    v: 1,
    baseCommit: readyWorktree.baseCommit,
    head: readyWorktree.baseCommit,
    snapshot: 'b'.repeat(64),
    files: [{ path: 'new', status: 'A' }],
  },
} as const;

const statusReply = {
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
const diffReply = {
  operation: 'diff',
  data: {
    v: 1,
    available: true,
    filesCount: 0,
    files: [],
    linesAdded: 0,
    linesRemoved: 0,
    hiddenCount: 0,
  },
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  stubMatchMedia(true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document
    .querySelectorAll('[data-test-portal-slot]')
    .forEach((el) => el.remove());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === text);

async function waitFor(cond: () => boolean, label: string) {
  for (let i = 0; i < 80; i++) {
    if (cond()) return;
    await act(async () => {
      await sleep(25);
    });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const filters = (archivedSearchQuery: string): ManagedSidebarHostFilters => ({
  workspaceFilter: 'all',
  archivedSearchQuery,
  archivedWorkspaceFilter: 'all',
  useActionSheet: false,
});

function makeProvider(opts: {
  detail: ManagedAgentSessionSummary;
  list: (req: {
    archiveState?: string;
    titleQuery?: string;
  }) => Promise<{ sessions: ManagedAgentSessionSummary[] }>;
  inspect: ReturnType<typeof vi.fn>;
}) {
  return {
    storageKey: 'git',
    canCancel: false,
    titleSearch: true,
    lifecycle: {},
    workspaceGit: {
      readWorkspaceGit: vi.fn(async (req: { operation: string }) =>
        req.operation === 'status' ? statusReply : diffReply,
      ),
      inspectWorkspaceGit: opts.inspect,
      getWorkspaceGitHubCredentialStatus: vi.fn(),
      setWorkspaceGitHubCredential: vi.fn(),
    },
    listSessions: vi.fn(opts.list),
    getSession: vi.fn().mockResolvedValue(opts.detail),
    getTranscript: vi
      .fn()
      .mockResolvedValue(makeManagedSessionTranscript('s1')),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  } as unknown as ManagedAgentProvider;
}

async function openGitFromMenu(label = 'Session actions: Task s1') {
  await waitFor(
    () => Boolean(document.querySelector(`[aria-label="${label}"]`)),
    `menu trigger ${label}`,
  );
  const trigger = document.querySelector<HTMLElement>(
    `[aria-label="${label}"]`,
  )!;
  await act(async () => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  await waitFor(
    () =>
      Boolean(
        [...document.querySelectorAll('[role=menuitem]')].find(
          (el) => el.textContent === 'Git',
        ),
      ),
    'Git menu item',
  );
  const gitItem = [
    ...document.querySelectorAll<HTMLElement>('[role=menuitem]'),
  ].find((el) => el.textContent === 'Git')!;
  await act(async () => gitItem.click());
  await waitFor(() => Boolean(button('History')), 'Git dialog History tab');
}

function s1Detail() {
  return makeManagedSessionSummary('s1', {
    updatedAt: 20,
    workspace,
    worktree: { ...readyWorktree },
  });
}

it('P1a: a selected archived session with revoked archived list does not offer or run inspection', async () => {
  const inspect = vi.fn(async () => changesReply);
  const revoked = makeManagedSessionSummary('s1', {
    updatedAt: 21,
    workspace,
    worktree: { ...readyWorktree, revision: 2, gitInspect: false },
  });
  const provider = makeProvider({
    detail: s1Detail(),
    list: async (req) =>
      req.archiveState === 'archived'
        ? { sessions: [revoked] }
        : { sessions: [] },
    inspect,
  });
  const navDiv = document.body.appendChild(document.createElement('div'));
  navDiv.setAttribute('data-test-portal-slot', '1');
  const archDiv = document.body.appendChild(document.createElement('div'));
  archDiv.setAttribute('data-test-portal-slot', '1');

  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedSessionsPage
          sessionId="s1"
          managedAgentProvider={provider}
          onSelectSession={vi.fn()}
          navigationTarget={navDiv}
          archivedNavigationTarget={archDiv}
          renderArchivedNavigation={(node) => node}
          sidebarHostFilters={filters('')}
        />
      </I18nProvider>,
    );
  });
  await openGitFromMenu();
  if (button('Session changes'))
    await act(async () => button('Session changes')!.click());
  await act(async () => sleep(30));
  expect(inspect).not.toHaveBeenCalled();
  expect(button('Session changes')).toBeUndefined();
});

it('P1b: archived search revocation during export aborts the request and drops a late patch', async () => {
  const createObjectURL = vi.fn(() => 'blob:late');
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  let resolvePatch!: (value: unknown) => void;
  let patchSignal: AbortSignal | undefined;
  const inspect = vi
    .fn()
    .mockResolvedValueOnce(changesReply)
    .mockImplementationOnce((_req: unknown, signal: AbortSignal) => {
      patchSignal = signal;
      return new Promise((resolve) => {
        resolvePatch = resolve;
      });
    });
  const ok = makeManagedSessionSummary('s1', {
    updatedAt: 20,
    workspace,
    worktree: { ...readyWorktree },
  });
  const revoked = makeManagedSessionSummary('s1', {
    updatedAt: 21,
    workspace,
    worktree: { ...readyWorktree, revision: 2, gitInspect: false },
  });
  const provider = makeProvider({
    detail: s1Detail(),
    list: async (req) => {
      if (req.archiveState !== 'archived') return { sessions: [] };
      return { sessions: [req.titleQuery ? revoked : ok] };
    },
    inspect,
  });
  const navDiv = document.body.appendChild(document.createElement('div'));
  navDiv.setAttribute('data-test-portal-slot', '1');
  const archDiv = document.body.appendChild(document.createElement('div'));
  archDiv.setAttribute('data-test-portal-slot', '1');

  const render = (f: ManagedSidebarHostFilters) =>
    root.render(
      <I18nProvider language="en">
        <ManagedSessionsPage
          sessionId="s1"
          managedAgentProvider={provider}
          onSelectSession={vi.fn()}
          navigationTarget={navDiv}
          archivedNavigationTarget={archDiv}
          renderArchivedNavigation={(node) => node}
          sidebarHostFilters={f}
        />
      </I18nProvider>,
    );
  await act(async () => render(filters('')));
  await openGitFromMenu();
  expect(button('Session changes')).toBeTruthy();
  await act(async () => button('Session changes')!.click());
  await waitFor(
    () => Boolean(button('Download patch')),
    'Download patch button',
  );
  await act(async () => button('Download patch')!.click());
  expect(patchSignal?.aborted).toBe(false);

  await act(async () => render(filters('Task')));
  await waitFor(
    () =>
      (provider.listSessions as ReturnType<typeof vi.fn>).mock.calls.some(
        (call) => call[0]?.titleQuery === 'Task',
      ),
    'archived search listSessions call',
  );
  await waitFor(
    () => patchSignal?.aborted === true,
    'in-flight patch aborted on archived search revocation',
  );
  await act(async () => {
    resolvePatch({
      operation: 'patch',
      data: { v: 1, patch: 'late patch body' },
    });
    await sleep(30);
  });
  expect(patchSignal?.aborted).toBe(true);
  expect(document.querySelector('[aria-label="Session changes"]')).toBeNull();
  expect(createObjectURL).not.toHaveBeenCalled();
});

it('R2-1: unfilteredSessions fallback keeps Session changes for a non-selected row missing from sessions', async () => {
  const s1 = makeManagedSessionSummary('s1', {
    workspace,
    worktree: { ...readyWorktree },
  });
  const s2 = makeManagedSessionSummary('s2', {
    workspace,
    worktree: { ...readyWorktree, sessionId: 's2', id: 'tree-s2' },
  });
  const s3 = makeManagedSessionSummary('s3', { title: 'Search hit' });
  const inspect = vi.fn(async () => changesReply);
  const provider = makeProvider({
    detail: s1,
    list: async (req) => ({
      sessions: req.titleQuery ? [s3] : [s1, s2],
    }),
    inspect,
  });

  await act(async () => {
    root.render(
      <ManagedGatewayContext.Provider value={true}>
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            managedAgentProvider={provider}
            onSelectSession={vi.fn()}
            onSidebarSnapshotChange={vi.fn()}
          />
        </I18nProvider>
      </ManagedGatewayContext.Provider>,
    );
  });
  await waitFor(
    () =>
      Boolean(
        document.querySelector('[aria-label="Session actions: Task s2"]'),
      ),
    'initial s2 row',
  );
  const searchButton = [...document.querySelectorAll('button')].find((b) =>
    /search session titles/i.test(b.getAttribute('aria-label') || ''),
  );
  expect(searchButton).toBeTruthy();
  await act(async () => searchButton!.click());
  const inputs = document.querySelectorAll<HTMLInputElement>('input');
  const search = inputs[inputs.length - 1];
  expect(search).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    setter.call(search, 'zzz');
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(500);
  });
  await waitFor(
    () =>
      Boolean(
        document.querySelector('[aria-label="Session actions: Task s2"]'),
      ),
    's2 row still rendered from unfilteredSessions',
  );
  await openGitFromMenu('Session actions: Task s2');
  expect(button('Session changes')).toBeTruthy();
});
