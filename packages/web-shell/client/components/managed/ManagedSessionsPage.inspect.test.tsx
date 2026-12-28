// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import { getShadowAwareActiveElement } from '../../utils/dom';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import type {
  ManagedAgentProvider,
  ManagedSessionWorktree,
} from './managed-agent-provider';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';

vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

const workspace = { workspaceId: 'ws', cwdRelative: '.' };
const ready: ManagedSessionWorktree = {
  ...workspace,
  sessionId: 's1',
  id: 'tree',
  operationId: 'op',
  revision: 1,
  branch: 'main',
  state: 'ready',
  baseCommit: 'a'.repeat(40),
  gitInspect: true,
};
const changes = {
  operation: 'changes',
  data: {
    v: 1,
    baseCommit: ready.baseCommit,
    head: ready.baseCommit,
    snapshot: 'b'.repeat(64),
    files: [{ path: 'new', status: 'A' }],
  },
};
const fetch = vi.fn<typeof globalThis.fetch>();
const container = document.createElement('div');
let root: ReturnType<typeof createRoot>;
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === text);
async function click(text: string) {
  await act(async () => button(text)!.click());
}
async function open(
  worktree: ManagedSessionWorktree | null = ready,
  supported = true,
  list?: Promise<{ sessions: ReturnType<typeof makeManagedSessionSummary>[] }>,
  selected = 's1',
  grant?: boolean,
) {
  stubMatchMedia(true);
  root = createRoot(document.body.appendChild(container));
  fetch.mockReset();
  if (grant !== undefined) {
    fetch.mockResolvedValueOnce(
      Response.json({
        operation: 'capabilities',
        data: {
          ...workspace,
          v: 1,
          gitRead: true,
          gitInspect: grant,
          sessionId: 's1',
          worktreeId: ready.id,
          worktreeRevision: ready.revision,
        },
      }),
    );
  }
  fetch
    .mockResolvedValueOnce(
      Response.json({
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
    )
    .mockResolvedValueOnce(
      Response.json({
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
      }),
    );
  const summary = makeManagedSessionSummary('s1', { workspace, worktree });
  const { workspaceGit, gitDiscovery } = createJavaManagedAgentProvider({
    baseUrl: 'https://managed.test',
    enableWorkspaceGit: grant === undefined,
    discoverWorkspaceGit: grant !== undefined,
    fetch,
  });
  const provider: ManagedAgentProvider = {
    storageKey: 'git',
    canCancel: false,
    gitDiscovery,
    workspaceGit: supported
      ? workspaceGit
      : { ...workspaceGit!, inspectWorkspaceGit: undefined },
    listSessions: vi.fn().mockResolvedValue(list ?? { sessions: [summary] }),
    getSession: vi
      .fn()
      .mockResolvedValue(
        selected === 's1'
          ? summary
          : makeManagedSessionSummary(selected, { workspace }),
      ),
    getTranscript: vi
      .fn()
      .mockResolvedValue(makeManagedSessionTranscript(selected)),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedSessionsPage
          sessionId={selected}
          managedAgentProvider={provider}
          onSelectSession={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  const trigger = container.querySelector<HTMLElement>(
    '[aria-label="Session actions: Task s1"]',
  )!;
  await act(async () => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const gitItem = [
    ...document.querySelectorAll<HTMLElement>('[role=menuitem]'),
  ].find((item) => item.textContent === 'Git')!;
  await act(async () => gitItem.click());
  expect(button('History')).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(grant === undefined ? 2 : 3);
}
const unflagged = { ...ready, gitInspect: undefined };
it('routes explicit controls only to the ready session and withdraws them on denial', async () => {
  await open(
    { ...ready, gitInspect: false, gitOperations: ['preview', 'stage'] },
    true,
    undefined,
    's1',
    false,
  );
  expect(button('Session changes')).toBeUndefined();
  expect(button('Branches and remotes')).toBeUndefined();
  fetch
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({
        operation: 'status',
        data: {
          v: 2,
          branch: 'main',
          hasHead: true,
          detached: false,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
        },
      }),
    );
  await click('Stage and commit');
  const previewCalls = fetch.mock.calls
    .map(([, init]) => JSON.parse(String(init?.body)))
    .filter((body) => body.operation === 'preview');
  expect(previewCalls.at(-1)).toEqual({
    operation: 'preview',
    sessionId: 's1',
  });
  expect(button('Stage and commit')).toBeUndefined();
  expect(button('History')).toBeTruthy();
});
it('uses discovery rather than a positive list flag to authorize inspection', async () => {
  await open(ready, true, undefined, 's1', false);
  expect(button('Session changes')).toBeUndefined();
});
it('opens inspection with a scoped grant and no summary flags', async () => {
  await open(unflagged, true, undefined, 's1', true);
  fetch.mockResolvedValueOnce(Response.json(changes));
  await click('Session changes');
  expect(button('Download patch')).toBeTruthy();
  expect(
    fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
  ).toEqual([
    { operation: 'capabilities', sessionId: 's1' },
    { operation: 'status', sessionId: 's1' },
    { operation: 'diff', sessionId: 's1' },
    { operation: 'changes', sessionId: 's1' },
  ]);
});
it('uses the menu target and displayed snapshot, requiring refresh after a stale patch', async () => {
  await open(ready, true, undefined, 's2');
  fetch
    .mockResolvedValueOnce(Response.json(changes))
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'workspace_git_stale', message: 'private' } },
        { status: 409 },
      ),
    );
  await click('Session changes');
  expect(
    document.querySelector('[aria-label="Session changes"]')?.textContent,
  ).toContain('new');
  await click('Download patch');
  expect(document.querySelector('[role=dialog]')?.textContent).toContain(
    'Patch unavailable',
  );
  expect(document.body.textContent).not.toContain('private');
  await click('Download patch');
  expect(
    fetch.mock.calls.slice(2).map(([url, init]) => {
      expect(url).toBe(
        'https://managed.test/api/agent/web-shell/v1/workspaces/git/inspect',
      );
      expect(init?.method).toBe('POST');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return JSON.parse(String(init?.body));
    }),
  ).toEqual([
    { sessionId: 's1', operation: 'changes' },
    { sessionId: 's1', operation: 'patch', snapshot: changes.data.snapshot },
  ]);
});
it.each([
  { worktree: { ...ready, revision: 2, gitInspect: false } },
  { worktree: unflagged },
  { worktree: { ...ready, cwdRelative: 'different' } },
  { grant: true, worktree: { ...unflagged, revision: 2 } },
  { grant: true, worktree: { ...unflagged, id: 'other' } },
  { grant: true, worktree: { ...unflagged, baseCommit: 'c'.repeat(40) } },
  { grant: true, worktree: { ...unflagged, gitInspect: false } },
  { grant: true, worktree: null },
])(
  'cancels pending export when the list invalidates old detail %j',
  async ({ worktree, grant }) => {
    const revoked = makeManagedSessionSummary('s1', {
      workspace,
      worktree,
    });
    let resolve!: (page: { sessions: (typeof revoked)[] }) => void;
    await open(
      grant ? unflagged : ready,
      true,
      new Promise((done) => {
        resolve = done;
      }),
      's1',
      grant,
    );
    let finish!: (response: Response) => void;
    fetch.mockResolvedValueOnce(Response.json(changes)).mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = done;
        }),
    );
    await click('Session changes');
    await click('Download patch');
    const [, request] = fetch.mock.calls.at(-1)!;
    expect(JSON.parse(String(request?.body))).toEqual({
      operation: 'patch',
      sessionId: 's1',
      snapshot: changes.data.snapshot,
    });
    const signal = request?.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => resolve({ sessions: [revoked] }));
    expect(signal?.aborted).toBe(true);
    expect(button('Session changes')).toBeUndefined();
    const createObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL });
    await act(async () =>
      finish(
        Response.json({ operation: 'patch', data: { v: 1, patch: 'late' } }),
      ),
    );
    expect(createObjectURL).not.toHaveBeenCalled();
  },
);
it.each(['changes', 'patch'])(
  'explains the %s size limit without exposing server details',
  async (operation) => {
    await open();
    if (operation === 'patch')
      fetch.mockResolvedValueOnce(Response.json(changes));
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'workspace_git_too_large', message: 'private' } },
        { status: 409 },
      ),
    );
    await click('Session changes');
    if (operation === 'patch') await click('Download patch');
    const panel = document.querySelector('[aria-label="Session changes"]')!;
    expect(panel.querySelector('[role=alert]')?.textContent).toContain(
      'too large',
    );
    expect(panel.textContent).not.toContain('private');
    expect(button('Download patch')?.getAttribute('aria-disabled')).toBe(
      'true',
    );
  },
);
it('aborts inspection when leaving the panel', async () => {
  await open();
  fetch.mockImplementationOnce(() => new Promise(() => {}));
  await click('Session changes');
  const signal = fetch.mock.calls[2][1]?.signal;
  expect(signal?.aborted).toBe(false);
  await click('Changes');
  expect(signal?.aborted).toBe(true);
});
it.each([
  null,
  { ...ready, gitInspect: false },
  { ...ready, baseCommit: '' },
  { ...ready, gitInspect: undefined },
  { ...ready, state: 'blocked' as const },
  { ...ready, sessionId: 'other' },
  { ...ready, workspaceId: 'other' },
  { ...ready, cwdRelative: 'other' },
])('hides inspection for %j', async (tree) => {
  await open(tree);
  expect(button('Session changes')).toBeUndefined();
});
it('requires an inspection method', async () => {
  await open(ready, false);
  expect(button('Session changes')).toBeUndefined();
});
it.each([503, 409])(
  'keeps inspection entry on non-permission inspect failure (%s)',
  async (status) => {
    await open(unflagged, true, undefined, 's1', true);
    expect(button('Session changes')).toBeTruthy();
    fetch.mockResolvedValueOnce(
      Response.json({ error: { code: 'failure' } }, { status }),
    );
    await click('Session changes');
    await act(async () => new Promise((done) => setTimeout(done, 30)));
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
    expect(button('Session changes')).toBeTruthy();
  },
);

it('drops inspection without closing the read dialog when inspect returns 403', async () => {
  await open(unflagged, true, undefined, 's1', true);
  expect(button('Session changes')).toBeTruthy();
  fetch.mockImplementation((input) => {
    const url = String(input);
    if (url.includes('/workspaces/git/inspect'))
      return Promise.resolve(
        Response.json({ error: { code: 'forbidden' } }, { status: 403 }),
      );
    if (url.includes('/workspaces/git/read'))
      return Promise.resolve(
        Response.json({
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
      );
    return new Promise(() => {});
  });
  await click('Session changes');
  await act(async () => new Promise((done) => setTimeout(done, 30)));
  expect(document.querySelector('[role=dialog]')).not.toBeNull();
  expect(button('Session changes')).toBeUndefined();
  expect(button('Changes')).toBeTruthy();
});

it.each(['tab', 'panel control'] as const)(
  'moves focus to Changes when inspect 403 unmounts the focused %s',
  async (target) => {
    await open(ready, true, undefined, 's1', true);
    const denied = createDeferred<Response>();
    fetch.mockImplementation((input) =>
      String(input).includes('/workspaces/git/inspect')
        ? denied.promise
        : Promise.resolve(
            Response.json({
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
          ),
    );
    const inDialog = (text: string) =>
      [
        ...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
      ].find((b) => b.textContent === text)!;
    const tab = inDialog('Session changes');
    await act(async () => {
      tab.focus();
      tab.click();
    });
    await vi.waitFor(() =>
      expect(
        fetch.mock.calls.some(([url]) =>
          String(url).includes('/workspaces/git/inspect'),
        ),
      ).toBe(true),
    );
    const focusTarget = target === 'panel control' ? inDialog('Refresh') : tab;
    await act(async () => focusTarget.focus());
    expect(getShadowAwareActiveElement(focusTarget)).toBe(focusTarget);
    await act(async () => {
      denied.resolve(
        Response.json({ error: { code: 'forbidden' } }, { status: 403 }),
      );
      await denied.promise;
      await new Promise((done) => setTimeout(done, 20));
    });
    const dialog = document.querySelector('[role=dialog]');
    expect(dialog).not.toBeNull();
    expect(button('Session changes')).toBeUndefined();
    expect(getShadowAwareActiveElement(dialog)).toBe(inDialog('Changes'));
  },
);

it.each([
  { ...changes.data, v: 2 },
  { ...changes.data, v: '1' },
  { ...changes.data, truncated: true },
  { ...changes.data, head: 'a'.repeat(64) },
  { ...changes.data, files: [{ path: 'new', status: 'unknown' }] },
  { ...changes.data, files: [{ path: 'new', status: 'R' }] },
  { ...changes.data, baseCommit: 'c'.repeat(40) },
])('refuses an unexpected version or base %j', async (data) => {
  await open();
  fetch.mockResolvedValueOnce(Response.json({ operation: 'changes', data }));
  await click('Session changes');
  expect(document.querySelector('[role=dialog]')?.textContent).toContain(
    'Session changes unavailable',
  );
  expect(fetch).toHaveBeenCalledTimes(3);
});
