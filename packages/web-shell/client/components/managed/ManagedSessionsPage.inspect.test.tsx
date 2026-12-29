// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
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
) {
  stubMatchMedia(true);
  root = createRoot(document.body.appendChild(container));
  fetch
    .mockReset()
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
        data: { v: 1, available: true, filesCount: 0, files: [] },
      }),
    );
  const summary = makeManagedSessionSummary('s1', { workspace, worktree });
  const git = createJavaManagedAgentProvider({
    baseUrl: 'https://managed.test',
    enableWorkspaceGit: true,
    fetch,
  }).workspaceGit!;
  const provider: ManagedAgentProvider = {
    storageKey: 'git',
    canCancel: false,
    workspaceGit: supported ? git : { ...git, inspectWorkspaceGit: undefined },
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
  expect(fetch).toHaveBeenCalledTimes(2);
}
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
  { ...ready, revision: 2, gitInspect: false },
  { ...ready, gitInspect: undefined },
  { ...ready, cwdRelative: 'different' },
])(
  'cancels pending export when the list invalidates old detail %j',
  async (worktree) => {
    const revoked = makeManagedSessionSummary('s1', {
      workspace,
      worktree,
    });
    let resolve!: (page: { sessions: (typeof revoked)[] }) => void;
    await open(
      ready,
      true,
      new Promise((done) => {
        resolve = done;
      }),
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
    const signal = fetch.mock.calls[3][1]?.signal;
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
