// @vitest-environment jsdom

import { act, StrictMode, useLayoutEffect, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedGitTarget } from './ManagedWorkspaceNavigation';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';
import type { GitScope } from './managed-workspace-git';
import { useManagedGitDialog } from './use-managed-git-dialog';

const workspace = { workspaceId: 'ws', cwdRelative: 'src' };
const summary = makeManagedSessionSummary('s', { workspace });

function customProvider(
  gitDiscovery: NonNullable<ManagedAgentProvider['gitDiscovery']>,
): ManagedAgentProvider {
  return {
    storageKey: 'custom-discovery',
    canCancel: false,
    gitDiscovery,
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  } as unknown as ManagedAgentProvider;
}

function mount(element: ReactElement) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return {
    container,
    render: (next: ReactElement) => act(async () => root.render(next)),
    initial: () => act(async () => root.render(element)),
  };
}

it.each(['pending', 'denied', 'transient'] as const)(
  'clears the workspace selection on Session switch before returning (%s Session probe)',
  async (mode) => {
    const pending = createDeferred<{ gitInspect: boolean }>();
    const provider = customProvider({
      capabilities: vi.fn().mockImplementation((scope: GitScope) => {
        if (scope.sessionId !== 's')
          return Promise.resolve({ gitInspect: false });
        if (mode === 'pending') return pending.promise;
        if (mode === 'denied')
          return Promise.reject(
            Object.assign(new Error('denied'), { status: 403 }),
          );
        return Promise.reject(new Error('network'));
      }),
      readWorkspaceGit: vi.fn(),
    });
    let publish: ((target?: typeof workspace) => void) | undefined;
    function Probe({ inSession }: { inSession: boolean }) {
      const git = useManagedGitDialog({
        provider,
        interactive: true,
        sessionId: inSession ? 's' : undefined,
        summary: inSession ? summary : undefined,
      });
      publish = git.onGitSelection;
      return <div>{git.access ? 'granted' : 'off'}</div>;
    }
    const view = (inSession: boolean) => (
      <I18nProvider language="en">
        <Probe inSession={inSession} />
      </I18nProvider>
    );
    const m = mount(view(false));
    await m.initial();
    await act(async () => publish?.(workspace));
    expect(m.container.textContent).toBe('granted');
    await m.render(view(true));
    if (mode !== 'pending') {
      await act(async () => {
        await new Promise((done) => setTimeout(done, 10));
      });
    }
    expect(m.container.textContent).toBe('off');
    await m.render(view(false));
    expect(m.container.textContent).toBe('off');
    await act(async () => publish?.(workspace));
    expect(m.container.textContent).toBe('granted');
  },
);

it.each(['undefined', 'non-boolean'] as const)(
  'fails closed on a malformed capabilities result (%s)',
  async (kind) => {
    const capabilities = vi.fn().mockImplementation(() => {
      if (capabilities.mock.calls.length === 1)
        return Promise.resolve({ gitInspect: true });
      return Promise.resolve(
        kind === 'undefined' ? undefined : { gitInspect: 'yes' },
      );
    });
    const provider = customProvider({
      capabilities,
      readWorkspaceGit: vi.fn(),
    });
    function Probe() {
      const git = useManagedGitDialog({
        provider,
        interactive: true,
        sessionId: 's',
        summary,
      });
      return <div>{git.access ? 'granted' : 'off'}</div>;
    }
    const m = mount(
      <I18nProvider language="en">
        <Probe />
      </I18nProvider>,
    );
    await m.initial();
    expect(m.container.textContent).toBe('granted');
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(m.container.textContent).toBe('off');
  },
);

it('keeps the grant on a transient sync throw from capabilities without crashing', async () => {
  let calls = 0;
  const provider = customProvider({
    capabilities: vi.fn().mockImplementation(() => {
      calls++;
      if (calls === 1) return Promise.resolve({ gitInspect: true });
      if (calls === 2) throw new Error('sync network failure');
      return Promise.resolve(undefined as unknown as { gitInspect: boolean });
    }),
    readWorkspaceGit: vi.fn(),
  });
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe />
    </I18nProvider>,
  );
  await m.initial();
  expect(m.container.textContent).toBe('granted');
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(m.container.textContent).toBe('granted');
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(m.container.textContent).toBe('off');
});

it.each(['capabilities', 'read', 'inspect'] as const)(
  'honours plain numeric-status 403 errors from a custom provider (%s)',
  async (kind) => {
    const denied = () =>
      Promise.reject(
        Object.assign(new Error('forbidden'), {
          status: 403,
          code: 'forbidden',
        }),
      );
    const capabilities = vi
      .fn()
      .mockResolvedValueOnce({ gitInspect: kind === 'inspect' })
      .mockImplementation(() =>
        kind === 'capabilities'
          ? denied()
          : Promise.resolve({ gitInspect: kind === 'inspect' }),
      );
    const summaryWithTree = makeManagedSessionSummary('s', {
      workspace,
      worktree: {
        ...workspace,
        sessionId: 's',
        id: 't',
        revision: 1,
        branch: 'main',
        baseCommit: 'a'.repeat(40),
        state: 'ready',
        operationId: 'op',
      },
    });
    const provider = customProvider({
      capabilities,
      readWorkspaceGit:
        kind === 'read'
          ? vi.fn().mockImplementation(denied)
          : vi.fn().mockResolvedValue({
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
      inspectWorkspaceGit: vi.fn().mockImplementation(denied),
    });
    let open: ((trigger: HTMLButtonElement | null) => void) | undefined;
    function Probe() {
      const git = useManagedGitDialog({
        provider,
        interactive: true,
        sessionId: 's',
        summary: summaryWithTree,
        findSession: () => summaryWithTree,
      });
      open = git.sessionAction?.(summaryWithTree);
      return (
        <>
          <div data-testid="state">
            {git.access ? `granted:${git.access.gitInspect}` : 'off'}
          </div>
          {git.gitDialog}
        </>
      );
    }
    const m = mount(
      <I18nProvider language="en">
        <Probe />
      </I18nProvider>,
    );
    await m.initial();
    expect(m.container.querySelector('[data-testid=state]')?.textContent).toBe(
      kind === 'inspect' ? 'granted:true' : 'granted:false',
    );
    if (kind === 'capabilities') {
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(
        m.container.querySelector('[data-testid=state]')?.textContent,
      ).toBe('off');
      return;
    }
    const opener = document.body.appendChild(document.createElement('button'));
    await act(async () => open?.(opener));
    opener.remove();
    if (kind === 'read') {
      await vi.waitFor(() =>
        expect(
          m.container.querySelector('[data-testid=state]')?.textContent,
        ).toBe('off'),
      );
      expect(document.querySelector('[role=dialog]')).toBeNull();
      return;
    }
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')]
        .find((b) => b.textContent === 'Session changes')!
        .click();
    });
    await vi.waitFor(() =>
      expect(
        m.container.querySelector('[data-testid=state]')?.textContent,
      ).toBe('granted:false'),
    );
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
  },
);

it('does not issue a duplicate probe when the first scheduled run is aborted before its microtask', async () => {
  const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
  const provider = customProvider({ capabilities, readWorkspaceGit: vi.fn() });
  function Probe() {
    useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return null;
  }
  const m = mount(
    <StrictMode>
      <I18nProvider language="en">
        <Probe />
      </I18nProvider>
    </StrictMode>,
  );
  await m.initial();
  expect(capabilities).toHaveBeenCalledTimes(1);
});

it('blocks credentials and foreign targets on openGit even with a hybrid provider', async () => {
  const workspaceGit = {
    readWorkspaceGit: vi.fn(),
    getWorkspaceGitHubCredentialStatus: vi.fn(),
    setWorkspaceGitHubCredential: vi.fn(),
  };
  const discoveryRead = vi.fn().mockReturnValue(new Promise(() => {}));
  const provider: ManagedAgentProvider = {
    ...customProvider({
      capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
      readWorkspaceGit: discoveryRead,
    }),
    workspaceGit,
  };
  let open:
    | ((target: ManagedGitTarget, trigger: HTMLButtonElement | null) => void)
    | undefined;
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    open = git.openGit;
    return (
      <>
        <div>{git.access ? 'granted' : 'off'}</div>
        {git.gitDialog}
      </>
    );
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe />
    </I18nProvider>,
  );
  await m.initial();
  for (const target of [
    { credentialsFor: 'ws' },
    { sessionId: 'other' },
    { workspaceId: 'ws', cwdRelative: 'other' },
    { workspaceId: 'ws', cwdRelative: 'src' },
  ] as ManagedGitTarget[]) {
    await act(async () => open?.(target, null));
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(m.container.textContent).toBe('granted');
  }
  expect(discoveryRead).not.toHaveBeenCalled();
  expect(
    workspaceGit.getWorkspaceGitHubCredentialStatus,
  ).not.toHaveBeenCalled();
});

it('ignores a late read 403 after the dialog already aborted its signal', async () => {
  const pending = createDeferred<never>();
  let readSignal: AbortSignal | undefined;
  const provider = customProvider({
    capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
    readWorkspaceGit: vi
      .fn()
      .mockImplementation((_req: unknown, signal: AbortSignal) => {
        readSignal = signal;
        return pending.promise;
      }),
  });
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary,
    });
    return (
      <>
        <button
          onClick={(e) => git.openGit?.({ sessionId: 's' }, e.currentTarget)}
        >
          Open
        </button>
        <div>{git.access ? 'granted' : 'off'}</div>
        {git.gitDialog}
      </>
    );
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe />
    </I18nProvider>,
  );
  await m.initial();
  await act(async () => m.container.querySelector('button')!.click());
  expect(document.querySelector('[role=dialog]')).not.toBeNull();
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(readSignal?.aborted).toBe(true);
  await act(async () => {
    pending.reject(
      Object.assign(new Error('late forbidden'), {
        status: 403,
        code: 'forbidden',
      }),
    );
    await pending.promise.catch(() => {});
    await new Promise((done) => setTimeout(done, 10));
  });
  expect(m.container.textContent).toContain('granted');
});

it('normalizes an unnormalized summary cwd across session menu and inspect matching', async () => {
  const rawCwd = './src//.';
  const s = makeManagedSessionSummary('s', {
    workspace: { workspaceId: 'ws', cwdRelative: rawCwd },
    worktree: {
      workspaceId: 'ws',
      cwdRelative: rawCwd,
      sessionId: 's',
      id: 't',
      revision: 1,
      branch: 'main',
      baseCommit: 'a'.repeat(40),
      state: 'ready',
      operationId: 'op',
    },
  });
  const provider = customProvider({
    capabilities: vi.fn().mockResolvedValue({ gitInspect: true }),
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
    inspectWorkspaceGit: vi.fn().mockReturnValue(new Promise(() => {})),
  });
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary: s,
      findSession: () => s,
    });
    const action = git.sessionAction?.(s);
    return (
      <>
        {action && (
          <button onClick={(e) => action(e.currentTarget)}>Open</button>
        )}
        {git.gitDialog}
      </>
    );
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe />
    </I18nProvider>,
  );
  await m.initial();
  const button = m.container.querySelector('button');
  expect(button).not.toBeNull();
  await act(async () => button!.click());
  await vi.waitFor(() =>
    expect(
      [
        ...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
      ].some((b) => b.textContent === 'Session changes'),
    ).toBe(true),
  );
});

it('aborts an in-flight focus probe on inspect 403 so a late probe cannot revive inspect', async () => {
  const lateCap = createDeferred<{ gitInspect: boolean }>();
  const inspectResult = createDeferred<never>();
  const capabilities = vi
    .fn()
    .mockResolvedValueOnce({ gitInspect: true })
    .mockReturnValueOnce(lateCap.promise);
  const s = makeManagedSessionSummary('s', {
    workspace,
    worktree: {
      ...workspace,
      sessionId: 's',
      id: 't',
      revision: 1,
      branch: 'main',
      baseCommit: 'a'.repeat(40),
      state: 'ready',
      operationId: 'op',
    },
  });
  const provider = customProvider({
    capabilities,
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
    inspectWorkspaceGit: vi.fn().mockReturnValue(inspectResult.promise),
  });
  let open: ((trigger: HTMLButtonElement | null) => void) | undefined;
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: 's',
      summary: s,
      findSession: () => s,
    });
    open = git.sessionAction?.(s);
    return (
      <>
        <div>
          {git.access ? `gitInspect=${String(git.access.gitInspect)}` : 'off'}
        </div>
        {git.gitDialog}
      </>
    );
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe />
    </I18nProvider>,
  );
  await m.initial();
  const opener = document.body.appendChild(document.createElement('button'));
  await act(async () => open?.(opener));
  opener.remove();
  await act(async () => {
    [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')]
      .find((b) => b.textContent === 'Session changes')!
      .click();
  });
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(capabilities).toHaveBeenCalledTimes(2);
  await act(async () => {
    inspectResult.reject(
      Object.assign(new Error('forbidden'), {
        status: 403,
        code: 'forbidden',
      }),
    );
    await inspectResult.promise.catch(() => {});
    await new Promise((done) => setTimeout(done, 10));
  });
  expect(m.container.textContent).toContain('gitInspect=false');
  await act(async () => lateCap.resolve({ gitInspect: true }));
  expect(m.container.textContent).toContain('gitInspect=false');
  expect(
    [
      ...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
    ].some((b) => b.textContent === 'Session changes'),
  ).toBe(false);
});

it('drops a legacy dialog from the committed DOM on provider swap before passive effects flush', async () => {
  const makeLegacy = (name: string): ManagedAgentProvider => {
    const base = customProvider({
      capabilities: vi.fn(),
      readWorkspaceGit: vi.fn(),
    });
    const { gitDiscovery: _omit, ...legacy } = base;
    return {
      ...legacy,
      storageKey: name,
      workspaceGit: {
        readWorkspaceGit: vi.fn().mockReturnValue(new Promise(() => {})),
        getWorkspaceGitHubCredentialStatus: vi.fn(),
        setWorkspaceGitHubCredential: vi.fn(),
      },
    };
  };
  const p1 = makeLegacy('p1');
  const p2 = makeLegacy('p2');
  const layoutDialogPresence: boolean[] = [];
  function Probe({ provider }: { provider: ManagedAgentProvider }) {
    useLayoutEffect(() => {
      layoutDialogPresence.push(
        document.querySelector('[role=dialog]') !== null,
      );
    }, [provider]);
    const git = useManagedGitDialog({ provider, interactive: true });
    return (
      <>
        {git.openGit && (
          <button
            onClick={(e) => git.openGit?.({ sessionId: 's' }, e.currentTarget)}
          >
            Open
          </button>
        )}
        {git.gitDialog}
      </>
    );
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe provider={p1} />
    </I18nProvider>,
  );
  await m.initial();
  await act(async () => m.container.querySelector('button')!.click());
  expect(document.querySelector('[role=dialog]')).not.toBeNull();
  await m.render(
    <I18nProvider language="en">
      <Probe provider={p2} />
    </I18nProvider>,
  );
  expect(layoutDialogPresence.at(-1)).toBe(false);
  expect(document.querySelector('[role=dialog]')).toBeNull();
});

it('matches lexically different but equivalent valid cwd strings for embedded inspect', async () => {
  const eqSummary = makeManagedSessionSummary('s', {
    workspace: { workspaceId: 'ws', cwdRelative: './src/', state: 'ready' },
    worktree: {
      workspaceId: 'ws',
      cwdRelative: 'src/',
      sessionId: 's',
      id: 't',
      revision: 1,
      branch: 'main',
      baseCommit: 'a'.repeat(40),
      state: 'ready',
      operationId: 'op',
      gitInspect: true,
    },
  });
  const base = customProvider({
    capabilities: vi.fn(),
    readWorkspaceGit: vi.fn(),
  });
  const { gitDiscovery: _omit, ...rest } = base;
  const inspectWorkspaceGit = vi.fn().mockReturnValue(new Promise(() => {}));
  const provider: ManagedAgentProvider = {
    ...rest,
    workspaceGit: {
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
      inspectWorkspaceGit,
      getWorkspaceGitHubCredentialStatus: vi.fn(),
      setWorkspaceGitHubCredential: vi.fn(),
    },
  };
  let open:
    | ((target: ManagedGitTarget, trigger: HTMLButtonElement | null) => void)
    | undefined;
  function Probe() {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      findSession: () => eqSummary,
    });
    open = git.openGit;
    return <>{git.gitDialog}</>;
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe />
    </I18nProvider>,
  );
  await m.initial();
  const trigger = document.body.appendChild(document.createElement('button'));
  await act(async () => open?.({ sessionId: 's' }, trigger));
  trigger.remove();
  await act(flush);
  expect(document.querySelector('[role=dialog]')).not.toBeNull();
  expect(
    [
      ...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
    ].some((b) => b.textContent === 'Session changes'),
  ).toBe(true);
  expect(inspectWorkspaceGit).not.toHaveBeenCalled();
});

async function flush() {
  await new Promise((done) => setTimeout(done, 20));
}

it.each([
  ['../outside', '../outside'],
  ['/abs', '/abs'],
])(
  'rejects identical invalid cwd strings in embedded inspect (%s)',
  async (wsCwd, treeCwd) => {
    const badSummary = makeManagedSessionSummary('s', {
      workspace: { workspaceId: 'ws', cwdRelative: wsCwd, state: 'ready' },
      worktree: {
        workspaceId: 'ws',
        cwdRelative: treeCwd,
        sessionId: 's',
        id: 't',
        revision: 1,
        branch: 'main',
        baseCommit: 'a'.repeat(40),
        state: 'ready',
        operationId: 'op',
        gitInspect: true,
      },
    });
    const base = customProvider({
      capabilities: vi.fn(),
      readWorkspaceGit: vi.fn(),
    });
    const { gitDiscovery: _omit, ...rest } = base;
    const provider: ManagedAgentProvider = {
      ...rest,
      workspaceGit: {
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
        inspectWorkspaceGit: vi.fn().mockReturnValue(new Promise(() => {})),
        getWorkspaceGitHubCredentialStatus: vi.fn(),
        setWorkspaceGitHubCredential: vi.fn(),
      },
    };
    let open:
      | ((target: ManagedGitTarget, trigger: HTMLButtonElement | null) => void)
      | undefined;
    function Probe() {
      const git = useManagedGitDialog({
        provider,
        interactive: true,
        findSession: () => badSummary,
      });
      open = git.openGit;
      return <>{git.gitDialog}</>;
    }
    const m = mount(
      <I18nProvider language="en">
        <Probe />
      </I18nProvider>,
    );
    await m.initial();
    const trigger = document.body.appendChild(document.createElement('button'));
    await act(async () => open?.({ sessionId: 's' }, trigger));
    trigger.remove();
    await act(flush);
    expect(
      [
        ...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
      ].some((b) => b.textContent === 'Session changes'),
    ).toBe(false);
  },
);

it('matches openGit workspace targets by normalized relative directory', async () => {
  const provider = customProvider({
    capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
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
  });
  let open:
    | ((target: ManagedGitTarget, trigger: HTMLButtonElement | null) => void)
    | undefined;
  let select:
    | ((w: { workspaceId: string; cwdRelative: string }) => void)
    | undefined;
  function Probe() {
    const git = useManagedGitDialog({ provider, interactive: true });
    select = git.onGitSelection;
    open = git.openGit;
    return <>{git.gitDialog}</>;
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe />
    </I18nProvider>,
  );
  await m.initial();
  await act(async () => select?.({ workspaceId: 'ws', cwdRelative: 'src' }));
  expect(open).toBeDefined();
  await act(async () =>
    open?.({ workspaceId: 'ws', cwdRelative: './src/' }, null),
  );
  expect(document.querySelector('[role=dialog]')).not.toBeNull();
});

it('clears published selection when storageKey changes even with the same discovery instance', async () => {
  const sharedDiscovery = {
    capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
    readWorkspaceGit: vi.fn(),
  };
  const base = customProvider(sharedDiscovery);
  const p1: ManagedAgentProvider = { ...base, storageKey: 'tenant-a' };
  const p2: ManagedAgentProvider = { ...base, storageKey: 'tenant-b' };
  let select:
    | ((w: { workspaceId: string; cwdRelative: string }) => void)
    | undefined;
  function Probe({ p }: { p: ManagedAgentProvider }) {
    const git = useManagedGitDialog({ provider: p, interactive: true });
    select = git.onGitSelection;
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe p={p1} />
    </I18nProvider>,
  );
  await m.initial();
  await act(async () => select?.({ workspaceId: 'ws', cwdRelative: 'src' }));
  expect(m.container.textContent).toBe('granted');
  await m.render(
    <I18nProvider language="en">
      <Probe p={p2} />
    </I18nProvider>,
  );
  expect(m.container.textContent).toBe('off');
});

it('does not resurrect an earlier discovery grant on A to B to A before the return probe settles', async () => {
  const a2 = Promise.withResolvers<{ gitInspect: boolean }>();
  const discoveryA = {
    capabilities: vi
      .fn()
      .mockResolvedValueOnce({ gitInspect: true })
      .mockReturnValueOnce(a2.promise),
    readWorkspaceGit: vi.fn(),
  };
  const discoveryB = {
    capabilities: vi.fn().mockReturnValue(new Promise(() => {})),
    readWorkspaceGit: vi.fn(),
  };
  const baseA = customProvider(discoveryA);
  const baseB = customProvider(discoveryB);
  const pA: ManagedAgentProvider = { ...baseA, storageKey: 'shared' };
  const pB: ManagedAgentProvider = { ...baseB, storageKey: 'shared' };
  let select:
    | ((w: { workspaceId: string; cwdRelative: string }) => void)
    | undefined;
  function Probe({ p }: { p: ManagedAgentProvider }) {
    const git = useManagedGitDialog({ provider: p, interactive: true });
    select = git.onGitSelection;
    return (
      <div>
        {git.access ? `granted:${git.access.gitInspect}` : 'off'}|
        {git.openGit ? 'openable' : 'closed'}
      </div>
    );
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe p={pA} />
    </I18nProvider>,
  );
  await m.initial();
  await act(async () => select?.({ workspaceId: 'ws', cwdRelative: '.' }));
  expect(m.container.textContent).toBe('granted:true|openable');
  await m.render(
    <I18nProvider language="en">
      <Probe p={pB} />
    </I18nProvider>,
  );
  await act(async () => {
    await new Promise((done) => setTimeout(done, 10));
  });
  expect(m.container.textContent).toBe('off|closed');
  await m.render(
    <I18nProvider language="en">
      <Probe p={pA} />
    </I18nProvider>,
  );
  await act(async () => select?.({ workspaceId: 'ws', cwdRelative: '.' }));
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
  expect(discoveryA.capabilities).toHaveBeenCalledTimes(2);
  expect(m.container.textContent).toBe('off|closed');
  await act(async () => a2.resolve({ gitInspect: false }));
});

it('clears cached grant on interactive round-trip before the return probe settles', async () => {
  const back = Promise.withResolvers<{ gitInspect: boolean }>();
  const disc = {
    capabilities: vi
      .fn()
      .mockResolvedValueOnce({ gitInspect: true })
      .mockReturnValueOnce(back.promise),
    readWorkspaceGit: vi.fn(),
  };
  const provider = customProvider(disc);
  let select:
    | ((w: { workspaceId: string; cwdRelative: string }) => void)
    | undefined;
  function Probe({ active }: { active: boolean }) {
    const git = useManagedGitDialog({ provider, interactive: active });
    select = git.onGitSelection;
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  const m = mount(
    <I18nProvider language="en">
      <Probe active />
    </I18nProvider>,
  );
  await m.initial();
  await act(async () => select?.({ workspaceId: 'ws', cwdRelative: '.' }));
  expect(m.container.textContent).toBe('granted');
  await m.render(
    <I18nProvider language="en">
      <Probe active={false} />
    </I18nProvider>,
  );
  await m.render(
    <I18nProvider language="en">
      <Probe active />
    </I18nProvider>,
  );
  await act(async () => select?.({ workspaceId: 'ws', cwdRelative: '.' }));
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(m.container.textContent).toBe('off');
  await act(async () => back.resolve({ gitInspect: true }));
});

it('normalizes and fail-closes Workspace and Session relative directories', async () => {
  const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
  const provider = customProvider({ capabilities, readWorkspaceGit: vi.fn() });
  let select:
    | ((w: { workspaceId: string; cwdRelative: string }) => void)
    | undefined;
  function Probe({ s }: { s?: typeof summary }) {
    const git = useManagedGitDialog({
      provider,
      interactive: true,
      sessionId: s ? 's' : undefined,
      summary: s,
    });
    select = git.onGitSelection;
    return <div>{git.access ? 'granted' : 'off'}</div>;
  }
  const view = (s?: typeof summary) => (
    <I18nProvider language="en">
      <Probe s={s} />
    </I18nProvider>
  );
  const m = mount(view());
  await m.initial();
  await act(async () =>
    select?.({ workspaceId: 'ws', cwdRelative: './src//.' }),
  );
  expect(capabilities.mock.calls.at(-1)?.[0].cwdRelative).toBe('src');
  capabilities.mockClear();
  for (const bad of [
    '../x',
    '/abs',
    'a\\b',
    'a\u0001b',
    './C:x',
    'a'.repeat(1025),
  ]) {
    await act(async () => select?.({ workspaceId: 'ws', cwdRelative: bad }));
    expect(m.container.textContent).toBe('off');
  }
  await m.render(
    view(
      makeManagedSessionSummary('s', {
        workspace: { workspaceId: 'ws', cwdRelative: '../bad' },
      }),
    ),
  );
  expect(m.container.textContent).toBe('off');
  expect(capabilities).not.toHaveBeenCalled();
});
