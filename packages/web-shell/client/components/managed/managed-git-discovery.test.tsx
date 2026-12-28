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
import {
  InvalidWorkspaceGitCapabilitiesError,
  normalizeGitCwd,
} from './managed-workspace-git';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';
import { useManagedGitDialog } from './use-managed-git-dialog';

const workspace = { workspaceId: 'ws', cwdRelative: 'src' };
const session = { ...workspace, sessionId: 's' };
const tree = { ...session, worktreeId: 't', worktreeRevision: 2 };
const data = { ...tree, v: 1, gitRead: true, gitInspect: true };
const reply = (payload: unknown) =>
  Response.json({ operation: 'capabilities', data: payload });
function host(fetch: typeof globalThis.fetch) {
  return createJavaManagedAgentProvider({
    baseUrl: 'https://managed.test',
    discoverWorkspaceGit: true,
    fetch,
  });
}

it.each([
  { v: 2 },
  { v: '1' },
  { gitRead: false },
  { gitRead: 1 },
  { gitInspect: undefined },
  { gitInspect: 'true' },
  { workspaceId: 'other' },
  { cwdRelative: '.' },
  { sessionId: 'other' },
  { sessionId: undefined },
  { worktreeId: 'other' },
  { worktreeId: undefined },
  { worktreeRevision: '2' },
  { worktreeRevision: 3 },
])('rejects a mismatched discovery response %#', async (patch) => {
  const client = host(async () => reply({ ...data, ...patch })).gitDiscovery!;
  await expect(
    client.capabilities(tree, new AbortController().signal),
  ).rejects.toBeInstanceOf(InvalidWorkspaceGitCapabilitiesError);
});

it('rejects malformed capabilities when WebKit reports a DOMException', async () => {
  const response = new Response('<html>login</html>');
  vi.spyOn(response, 'json').mockRejectedValue(
    new DOMException('Invalid JSON', 'SyntaxError'),
  );
  const client = host(async () => response).gitDiscovery!;
  await expect(
    client.capabilities(tree, new AbortController().signal),
  ).rejects.toBeInstanceOf(InvalidWorkspaceGitCapabilitiesError);
});

it.each([workspace, session, tree])(
  'sends only the selected locator and does not infer inspect %#',
  async (target) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        reply({ ...target, v: 1, gitRead: true, gitInspect: false }),
      )
      .mockResolvedValueOnce(
        reply({ ...target, v: 1, gitRead: true, gitInspect: true }),
      );
    const client = host(fetch).gitDiscovery!;
    const signal = new AbortController().signal;
    expect(await client.capabilities(target, signal)).toEqual({
      gitInspect: false,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      'https://managed.test/api/agent/web-shell/v1/workspaces/git/read',
    );
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      operation: 'capabilities',
      ...('sessionId' in target ? { sessionId: 's' } : workspace),
    });
    if ('worktreeId' in target)
      expect(await client.capabilities(target, signal)).toEqual({
        gitInspect: true,
      });
    else await expect(client.capabilities(target, signal)).rejects.toThrow();
  },
);

it('drops late grants and removes access on focus revalidation or worktree changes', async () => {
  const late = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(reply({ ...data, worktreeRevision: 3 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  const provider = host(fetch);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe({ revision }: { revision: number }) {
    const summary = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...session,
        id: 't',
        revision,
        state: 'ready',
        branch: 'test',
        baseCommit: 'abc',
        operationId: 'op',
      },
    });
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return (
      <div>
        {git.access?.gitInspect ? git.access.scope.worktreeRevision : 'off'}
      </div>
    );
  }
  const view = (revision: number) =>
    act(async () => {
      root.render(<Probe revision={revision} />);
    });
  try {
    await view(2);
    await view(3);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => late.resolve(reply(data)));
    expect(container.textContent).toBe('3');
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(container.textContent).toBe('off');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([
  ['./src/', 'src'],
  ['./', '.'],
  ['.', '.'],
  ['a//./b', 'a/b'],
  ['dir with spaces/子目录', 'dir with spaces/子目录'],
])('normalizes relative directory %s like the server', (input, expected) => {
  expect(normalizeGitCwd(input)).toBe(expected);
});

it.each([
  '../escape',
  'a/../b',
  '/absolute',
  './C:x',
  'C:x',
  'a\\b',
  'bad\0path',
  '',
])('rejects invalid relative directory %s', (input) => {
  expect(() => normalizeGitCwd(input)).toThrow();
});

it('sends normalized cwdRelative and matches the normalized server echo', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
    reply({
      workspaceId: 'ws',
      cwdRelative: 'src',
      v: 1,
      gitRead: true,
      gitInspect: false,
    }),
  );
  const client = host(fetch).gitDiscovery!;
  await expect(
    client.capabilities(
      { workspaceId: 'ws', cwdRelative: './src/' },
      new AbortController().signal,
    ),
  ).resolves.toEqual({ gitInspect: false });
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    operation: 'capabilities',
    workspaceId: 'ws',
    cwdRelative: 'src',
  });
  await expect(
    client.capabilities(
      { workspaceId: 'ws', cwdRelative: '../escape' },
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('never reuses a grant across provider instances even with the same storageKey', async () => {
  const firstFetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(reply(data));
  const secondFetch = vi
    .fn<typeof globalThis.fetch>()
    .mockReturnValue(new Promise(() => {}));
  const p1 = {
    ...host(firstFetch),
    storageKey: 'same',
  };
  const p2 = {
    ...host(secondFetch),
    storageKey: 'same',
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe({ provider }: { provider: typeof p1 }) {
    const summary = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...session,
        id: 't',
        revision: 2,
        state: 'ready',
        branch: 'test',
        baseCommit: 'abc',
        operationId: 'op',
      },
    });
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  try {
    await act(async () => root.render(<Probe provider={p1} />));
    expect(container.textContent).toBe('granted');
    await act(async () => root.render(<Probe provider={p2} />));
    expect(container.textContent).toBe('off');
    expect(secondFetch).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([
  ['read denied', reply({ ...data, gitRead: false, gitInspect: false })],
  ['wrong directory', reply({ ...data, cwdRelative: 'other' })],
  ['wrong revision', reply({ ...data, worktreeRevision: 3 })],
  ['HTML', new Response('<html>login</html>')],
  ['empty body', new Response(null, { status: 204 })],
])(
  'revokes an existing grant on an invalid focus recheck (%s)',
  async (_reason, response) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(reply(data))
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(response);
    const provider = host(fetch);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    function Probe() {
      const summary = makeManagedSessionSummary('s', {
        workspace,
        worktree: {
          ...session,
          id: 't',
          revision: 2,
          state: 'ready',
          branch: 'test',
          baseCommit: 'abc',
          operationId: 'op',
        },
      });
      const git = useManagedGitDialog({
        provider,
        interactive: true,
        sessionId: 's',
        summary,
      });
      return (
        <I18nProvider language="en">
          {git.openGit && (
            <button
              onClick={(e) =>
                git.openGit?.({ sessionId: 's' }, e.currentTarget)
              }
            >
              Git
            </button>
          )}
          {git.gitDialog}
        </I18nProvider>
      );
    }
    try {
      await act(async () => root.render(<Probe />));
      const trigger = container.querySelector('button')!;
      await act(async () => trigger.click());
      const read = fetch.mock.calls[1]?.[1];
      expect(JSON.parse(String(read?.body))).toEqual({
        sessionId: 's',
        operation: 'status',
      });
      expect(read?.signal?.aborted).toBe(false);
      expect(document.querySelector('[role=dialog]')).not.toBeNull();
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(trigger.isConnected).toBe(false);
      expect(document.querySelector('[role=dialog]')).toBeNull();
      expect(read?.signal?.aborted).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  },
);

it('aborts in-flight focus probes on read 403 so a late reply cannot resurrect the grant', async () => {
  const worktree = {
    ...session,
    id: 't',
    revision: 2,
    state: 'ready' as const,
    branch: 'main',
    baseCommit: 'abc',
    operationId: 'op',
  };
  const summary = makeManagedSessionSummary('s', { workspace, worktree });
  const inFlightRead = Promise.withResolvers<never>();
  const read = vi.fn().mockReturnValue(inFlightRead.promise);
  const lateCap = Promise.withResolvers<{ gitInspect: boolean }>();
  const capabilities = vi
    .fn()
    .mockResolvedValueOnce({ gitInspect: true })
    .mockReturnValueOnce(lateCap.promise);
  const provider = {
    ...host(vi.fn()),
    gitDiscovery: {
      capabilities,
      readWorkspaceGit: read,
      inspectWorkspaceGit: vi.fn(),
    },
  };
  let openFn:
    | ((
        target: { sessionId: string },
        trigger: HTMLButtonElement | null,
      ) => void)
    | undefined;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    openFn = git.openGit;
    return (
      <div data-state={git.access ? 'granted' : 'off'}>{git.gitDialog}</div>
    );
  }
  try {
    await act(async () => root.render(<Probe />));
    expect(container.firstElementChild?.getAttribute('data-state')).toBe(
      'granted',
    );
    const opener = document.body.appendChild(document.createElement('button'));
    await act(async () => openFn?.({ sessionId: 's' }, opener));
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(capabilities).toHaveBeenCalledTimes(2);
    await act(async () => {
      inFlightRead.reject(
        new JavaManagedAgentHttpError(403, 'forbidden', 'Denied'),
      );
      await Promise.resolve();
    });
    expect(container.firstElementChild?.getAttribute('data-state')).toBe('off');
    expect(document.querySelector('[role=dialog]')).toBeNull();

    await act(async () => lateCap.resolve({ gitInspect: true }));
    expect(container.firstElementChild?.getAttribute('data-state')).toBe('off');
    expect(document.querySelector('[role=dialog]')).toBeNull();
    opener.remove();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('bounds initial transient retries to two attempts on the 2s and 5s schedule', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(
      Response.json(
        { error: { code: 'workspace_files_busy' } },
        { status: 503 },
      ),
    );
  const provider = host(fetch);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const summary = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...session,
        id: 't',
        revision: 2,
        state: 'ready',
        branch: 'test',
        baseCommit: 'abc',
        operationId: 'op',
      },
    });
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  try {
    vi.useFakeTimers();
    await act(async () => root.render(<Probe />));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(container.textContent).toBe('off');
    await act(async () => vi.advanceTimersByTimeAsync(1999));
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(4999));
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetch).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(container.textContent).toBe('off');
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps the grant and dialog on a 409 workspace_git_not_repository read failure', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(reply(data))
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'workspace_git_not_repository' } },
        { status: 409 },
      ),
    );
  const provider = host(fetch);
  let openFn:
    | ((
        target: { sessionId: string },
        trigger: HTMLButtonElement | null,
      ) => void)
    | undefined;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const summary = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...session,
        id: 't',
        revision: 2,
        state: 'ready',
        branch: 'test',
        baseCommit: 'abc',
        operationId: 'op',
      },
    });
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    openFn = git.openGit;
    return (
      <I18nProvider language="en">
        <div data-state={git.access ? 'granted' : 'off'}>{git.gitDialog}</div>
      </I18nProvider>
    );
  }
  const opener = document.body.appendChild(document.createElement('button'));
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => openFn?.({ sessionId: 's' }, opener));
    await act(async () => new Promise((done) => setTimeout(done, 40)));
    expect(container.firstElementChild?.getAttribute('data-state')).toBe(
      'granted',
    );
    expect(document.querySelector('[role=dialog]')?.textContent).toContain(
      'not a git repository',
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    opener.remove();
  }
});

it('retries an initial HTTP 408 probe automatically', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({ error: { code: 'timeout' } }, { status: 408 }),
    )
    .mockResolvedValueOnce(reply(data));
  const provider = host(fetch);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const summary = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...session,
        id: 't',
        revision: 2,
        state: 'ready',
        branch: 'test',
        baseCommit: 'abc',
        operationId: 'op',
      },
    });
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  try {
    vi.useFakeTimers();
    await act(async () => root.render(<Probe />));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(container.textContent).toBe('off');
    await act(async () => vi.advanceTimersByTimeAsync(1999));
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(container.textContent).toBe('granted');
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('does not arm background retries when a focus recheck fails transiently with a held grant', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(reply(data))
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'workspace_files_busy' } },
        { status: 503 },
      ),
    );
  const provider = host(fetch);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const summary = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...session,
        id: 't',
        revision: 2,
        state: 'ready',
        branch: 'test',
        baseCommit: 'abc',
        operationId: 'op',
      },
    });
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => {});
    expect(container.textContent).toBe('granted');
    vi.useFakeTimers();
    await act(async () => window.dispatchEvent(new Event('focus')));
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('granted');
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps the dialog open when a read fails with HTTP 408', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(reply(data))
    .mockResolvedValueOnce(
      Response.json({ error: { code: 'timeout' } }, { status: 408 }),
    );
  const provider = host(fetch);
  let openFn:
    | ((
        target: { sessionId: string },
        trigger: HTMLButtonElement | null,
      ) => void)
    | undefined;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const summary = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...session,
        id: 't',
        revision: 2,
        state: 'ready',
        branch: 'test',
        baseCommit: 'abc',
        operationId: 'op',
      },
    });
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    openFn = git.openGit;
    return (
      <I18nProvider language="en">
        <div data-state={git.access ? 'granted' : 'off'}>{git.gitDialog}</div>
      </I18nProvider>
    );
  }
  const opener = document.body.appendChild(document.createElement('button'));
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => openFn?.({ sessionId: 's' }, opener));
    await act(async () => new Promise((done) => setTimeout(done, 40)));
    expect(container.firstElementChild?.getAttribute('data-state')).toBe(
      'granted',
    );
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    opener.remove();
  }
});

it('does not even probe a stub discovery provider for a revision-0 worktree summary', async () => {
  const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
  const provider = {
    ...host(vi.fn()),
    gitDiscovery: { capabilities, readWorkspaceGit: vi.fn() },
  };
  const worktree = {
    ...session,
    id: 't',
    revision: 0,
    state: 'ready' as const,
    branch: 'test',
    baseCommit: 'abc',
    operationId: 'op',
  };
  const summary = makeManagedSessionSummary('s', { workspace, worktree });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => new Promise((done) => setTimeout(done, 30)));
    expect(capabilities).not.toHaveBeenCalled();
    expect(container.textContent).toBe('off');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([['workspace_file_scope_changed'], ['workspace_file_unavailable']])(
  'keeps the grant and dialog on transient 409 %s read failures',
  async (code) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(reply(data))
      .mockResolvedValueOnce(
        Response.json(
          { error: { code, message: `transient-marker-${code}` } },
          { status: 409 },
        ),
      );
    const provider = host(fetch);
    let openFn:
      | ((
          target: { sessionId: string },
          trigger: HTMLButtonElement | null,
        ) => void)
      | undefined;
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    function Probe() {
      const summary = makeManagedSessionSummary('s', {
        workspace,
        worktree: {
          ...session,
          id: 't',
          revision: 2,
          state: 'ready',
          branch: 'test',
          baseCommit: 'abc',
          operationId: 'op',
        },
      });
      const git = useManagedGitDialog({
        provider,
        interactive: true,
        sessionId: 's',
        summary,
      });
      openFn = git.openGit;
      return (
        <I18nProvider language="en">
          <div data-state={git.access ? 'granted' : 'off'}>{git.gitDialog}</div>
        </I18nProvider>
      );
    }
    const opener = document.body.appendChild(document.createElement('button'));
    try {
      await act(async () => root.render(<Probe />));
      await act(async () => openFn?.({ sessionId: 's' }, opener));
      await vi.waitFor(() => {
        const retry = [
          ...document.querySelectorAll('[role=dialog] button'),
        ].find((b) => b.textContent === 'Try again');
        expect(retry).toBeTruthy();
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(container.firstElementChild?.getAttribute('data-state')).toBe(
        'granted',
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      opener.remove();
    }
  },
);

it('treats a synchronously throwing discovery capabilities implementation as a transient failure without unmounting the tree', async () => {
  let calls = 0;
  const provider = {
    ...host(vi.fn()),
    gitDiscovery: {
      readWorkspaceGit: vi.fn(),
      capabilities: () => {
        calls++;
        if (calls === 1) throw new Error('sync boom');
        return Promise.resolve({ gitInspect: false });
      },
    },
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const summary = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...session,
        id: 't',
        revision: 2,
        state: 'ready',
        branch: 'test',
        baseCommit: 'abc',
        operationId: 'op',
      },
    });
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  try {
    vi.useFakeTimers();
    await act(async () => root.render(<Probe />));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(container.textContent).toBe('off');
    expect(calls).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(calls).toBe(2);
    expect(container.textContent).toBe('granted');
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([
  { worktreeId: 't', worktreeRevision: 0 },
  { worktreeId: 't' },
  { worktreeRevision: 2 },
])(
  'rejects invalid worktree locator pairing locally without sending HTTP (%j)',
  async (patch) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = host(fetch).gitDiscovery!;
    await expect(
      client.capabilities(
        { workspaceId: 'ws', cwdRelative: 'src', sessionId: 's', ...patch },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(InvalidWorkspaceGitCapabilitiesError);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  ['preparing worktree', { worktree: { state: 'preparing' } }],
  ['foreign session worktree', { worktree: { sessionId: 'other-session' } }],
  ['foreign workspace worktree', { worktree: { workspaceId: 'other-ws' } }],
  ['revision zero worktree', { worktree: { revision: 0 } }],
  ['mismatched cwd worktree', { worktree: { cwdRelative: 'other' } }],
  ['empty worktree id', { worktree: { id: '' } }],
  ['non-ready workspace', { workspace: { state: 'recovery_blocked' } }],
])('does not probe for %s summaries', async (_name, overrides) => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const provider = host(fetch);
  const baseWorktree = {
    ...session,
    id: 't',
    revision: 2,
    state: 'ready' as const,
    branch: 'test',
    baseCommit: 'abc',
    operationId: 'op',
  };
  const summary = makeManagedSessionSummary('s', {
    workspace: { ...workspace, ...(overrides.workspace ?? {}) },
    worktree: { ...baseWorktree, ...(overrides.worktree ?? {}) },
  });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => new Promise((done) => setTimeout(done, 30)));
    expect(container.textContent).toBe('off');
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
