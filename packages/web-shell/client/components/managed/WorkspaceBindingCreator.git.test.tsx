// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import { createFakeIndexedDB } from '../../test/fake-indexeddb';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { saveManagedPending } from './managed-pending-storage';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import { useManagedGitDialog } from './use-managed-git-dialog';

vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

const statusReply = {
  operation: 'status' as const,
  data: {
    v: 2 as const,
    branch: 'main',
    detached: false,
    hasHead: true,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
  },
};
const workspace = {
  workspaceId: 'ws-a',
  displayName: 'A',
  state: 'active',
  canCreateSession: true,
};
const other = { ...workspace, workspaceId: 'ws-b', defaultCwdRelative: 'docs' };
const target = { workspaceId: 'ws-b', cwdRelative: 'docs' };
const pendingKey = 'qwen-managed-workspace-create:git-creator';
const flush = () => new Promise((done) => setTimeout(done, 20));

function setup() {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const onGitSelection = vi.fn();
  const get = vi.fn().mockResolvedValue(other);
  const provider: ManagedAgentProvider = {
    storageKey: 'git-creator',
    canCancel: false,
    workspaceBinding: {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
      }),
      get,
      createEmpty: vi.fn(),
    },
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
  onTestFinished(async () => {
    await act(async () => root.unmount());
    container.remove();
    for (const key of Object.keys(sessionStorage)) {
      if (
        key.startsWith('qwen-managed-workspace-create:') ||
        key.startsWith('qwen-managed-workspace-selection:')
      )
        sessionStorage.removeItem(key);
    }
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const render = (workspaceId?: string) =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceBindingCreator
            provider={provider}
            clientId="client"
            workspaceId={workspaceId}
            onCreated={vi.fn()}
            onGitSelection={onGitSelection}
          />
        </I18nProvider>,
      );
    });
  return { container, root, render, get, onGitSelection, provider };
}

it('publishes the new Git target on switch and clears it on unmount', async () => {
  const { render, root, onGitSelection } = setup();
  await render();
  const initial = { workspaceId: 'ws-a', cwdRelative: '.' };
  expect(onGitSelection).toHaveBeenLastCalledWith(initial);
  onGitSelection.mockClear();
  await render('ws-b');
  expect(onGitSelection).not.toHaveBeenCalledWith(initial);
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  await act(async () => root.render(null));
  expect(onGitSelection).toHaveBeenLastCalledWith();
});

it('keeps an off-page Git selection while refreshing the workspace list', async () => {
  const { render, container, onGitSelection, get } = setup();
  await render('ws-b');
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  onGitSelection.mockClear();
  const pending = createDeferred<typeof other>();
  get.mockReturnValueOnce(pending.promise);
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  expect(get).toHaveBeenCalledTimes(2);
  expect(onGitSelection).not.toHaveBeenCalled();
  await act(async () => pending.resolve(other));
  expect(onGitSelection.mock.calls).toEqual([[target]]);
});

it('keeps an off-page Git selection when retention get fails transiently on refresh', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-b',
  );
  const { render, container, onGitSelection, get } = setup();
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  onGitSelection.mockClear();
  get.mockRejectedValueOnce(new Error('transient 503 busy'));
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  expect(onGitSelection).not.toHaveBeenCalledWith();
  for (const call of onGitSelection.mock.calls) {
    expect(call[0]).toBeTruthy();
  }
});

it('does not loop indefinitely when the parent passes an inline onGitSelection callback', async () => {
  const { provider } = setup();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  let bump: (() => void) | undefined;
  const received: unknown[] = [];
  function Wrapper() {
    const [, setTick] = useState(0);
    bump = () => setTick((n) => n + 1);
    return (
      <I18nProvider language="en">
        <WorkspaceBindingCreator
          provider={provider}
          clientId="client"
          onCreated={() => {}}
          onGitSelection={(next) => {
            received.push(next ?? null);
          }}
        />
      </I18nProvider>
    );
  }
  try {
    await act(async () => root.render(<Wrapper />));
    await act(flush);
    expect(received.length).toBeGreaterThan(0);
    const afterInitial = received.length;
    await act(async () => bump?.());
    await act(flush);
    // Unchanged selection must NOT be re-published merely because the callback identity changed.
    expect(received.length).toBe(afterInitial);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps the Git target while typing and publishes only the final directory', async () => {
  const { render, container, onGitSelection } = setup();
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
  onGitSelection.mockClear();
  vi.useFakeTimers();
  const input = container.querySelector<HTMLInputElement>(
    '#managed-workspace-cwd',
  )!;
  for (const value of ['s', 'src']) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(onGitSelection).not.toHaveBeenCalled();
  }
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(onGitSelection.mock.calls).toEqual([
    [{ workspaceId: 'ws-a', cwdRelative: 'src' }],
  ]);
});

it('publishes the active selection when onGitSelection becomes available', async () => {
  const { provider, root, onGitSelection } = setup();
  const view = (callback: typeof onGitSelection | undefined) => (
    <I18nProvider language="en">
      <WorkspaceBindingCreator
        provider={provider}
        clientId="client"
        onCreated={vi.fn()}
        onGitSelection={callback}
      />
    </I18nProvider>
  );
  await act(async () => root.render(view(undefined)));
  await act(flush);
  onGitSelection.mockClear();
  await act(async () => root.render(view(onGitSelection)));
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
});

it('suspends publication when an on-page retention get fails transiently until reload confirms', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get } = setup();
  get
    .mockReset()
    .mockResolvedValueOnce(workspace)
    .mockRejectedValueOnce(new Error('503 busy'))
    .mockResolvedValue(workspace);
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  onGitSelection.mockClear();
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).not.toHaveBeenCalled();
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
  expect(get).toHaveBeenCalledWith(
    'ws-a',
    expect.objectContaining({ clientId: 'client' }),
  );
  expect(get.mock.calls.length).toBeGreaterThan(2);
});

it('resumes publication when an explicit request confirms the same workspace after retention failure', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get } = setup();
  get
    .mockReset()
    .mockResolvedValueOnce(workspace)
    .mockRejectedValueOnce(new Error('503 busy'))
    .mockResolvedValue(workspace);
  await render();
  onGitSelection.mockClear();
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).not.toHaveBeenCalled();
  await render('ws-a');
  await act(flush);
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
});

it('keeps retention publication suspended when a subsequent list reload fails', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get, provider } = setup();
  get
    .mockReset()
    .mockResolvedValueOnce(workspace)
    .mockRejectedValueOnce(new Error('503 busy'));
  await render();
  onGitSelection.mockClear();
  vi.mocked(provider.workspaceBinding!.list).mockRejectedValueOnce(
    new Error('list unavailable'),
  );
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(flush);
  await act(flush);
  expect(onGitSelection).not.toHaveBeenCalled();
});

it('clears publication when an explicit request for a suspended target fails and removes it from items', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get } = setup();
  get
    .mockReset()
    .mockResolvedValueOnce(workspace)
    .mockRejectedValueOnce(new Error('503 busy'))
    .mockRejectedValue(new Error('explicit load failed'));
  await render();
  onGitSelection.mockClear();
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(flush);
  await act(async () => render('ws-a'));
  await act(flush);
  expect(onGitSelection).toHaveBeenLastCalledWith(undefined);
});

it('clears retention suspension when the list reload explicit get fails before external get starts', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get, provider } = setup();
  const page = {
    data: [workspace],
    defaultWorkspace: workspace,
    supported: true,
  };
  let phase: 'initial' | 'suspend' | 'explicit' = 'initial';
  let listSignal: AbortSignal | undefined;
  get
    .mockReset()
    .mockImplementation((_id: string, options?: { signal?: AbortSignal }) => {
      if (phase === 'initial') return Promise.resolve(workspace);
      if (phase === 'suspend') return Promise.reject(new Error('503 busy'));
      return listSignal !== undefined && options?.signal === listSignal
        ? Promise.reject(new Error('explicit 404'))
        : new Promise(() => {});
    });
  vi.mocked(provider.workspaceBinding!.list).mockImplementation(
    async (request: { signal?: AbortSignal }) => {
      if (phase === 'explicit') listSignal = request?.signal;
      return page;
    },
  );
  await render();
  onGitSelection.mockClear();
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  phase = 'suspend';
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).not.toHaveBeenCalled();
  listSignal = undefined;
  phase = 'explicit';
  await render('ws-a');
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).toHaveBeenLastCalledWith(undefined);
});

it.each([
  { pendingWorkspace: 'ws-a', storage: 'inline' },
  { pendingWorkspace: 'ws-missing', storage: 'inline' },
  { pendingWorkspace: 'ws-a', storage: 'deferred' },
  { pendingWorkspace: 'ws-a', storage: 'missing' },
])(
  'aligns Git discovery and reads with the pending attempt ($pendingWorkspace, $storage)',
  async ({ pendingWorkspace, storage }) => {
    const { root, container, provider: base } = setup();
    const db = createFakeIndexedDB({ deferGets: storage === 'deferred' });
    vi.stubGlobal('indexedDB', db.factory);
    const text = storage === 'inline' ? 'hi' : 'x'.repeat(200 * 1024);
    expect(
      await saveManagedPending(pendingKey, {
        agentId: 'agent',
        workspaceId: pendingWorkspace,
        cwdRelative: 'services/api',
        input: [{ type: 'text', text }],
        clientId: 'client',
        idempotencyKey: 'idem-pending-1',
      }),
    ).toBe(true);
    if (storage === 'missing') db.stores.clear();
    const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
    const readWorkspaceGit = vi.fn().mockResolvedValue(statusReply);
    const provider = {
      ...base,
      gitDiscovery: { capabilities, readWorkspaceGit },
    };
    let openGit:
      | ((
          target: { workspaceId: string; cwdRelative: string },
          trigger: HTMLButtonElement | null,
        ) => void)
      | undefined;
    let sidebarTarget: { workspaceId: string; cwdRelative: string } | undefined;
    function Harness() {
      const git = useManagedGitDialog({ provider, interactive: true });
      openGit = git.openGit;
      sidebarTarget = git.gitWorkspace;
      return (
        <>
          <WorkspaceBindingCreator
            provider={provider}
            clientId="client"
            onCreated={vi.fn()}
            onGitSelection={git.onGitSelection}
          />
          {git.gitDialog}
        </>
      );
    }
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <Harness />
        </I18nProvider>,
      ),
    );
    await act(flush);
    expect(readWorkspaceGit).not.toHaveBeenCalled();
    if (storage !== 'inline' || pendingWorkspace === 'ws-missing') {
      expect(sidebarTarget).toBeUndefined();
      expect(capabilities).not.toHaveBeenCalled();
    }
    if (pendingWorkspace === 'ws-missing') return;
    if (storage === 'missing') {
      expect(container.querySelector('[role=alert]')?.textContent).toContain(
        'may already have been submitted',
      );
      const discard = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Discard this request',
      )!;
      await act(async () => discard.click());
      expect(sidebarTarget).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' });
      return;
    }
    if (storage === 'deferred') await act(async () => db.releaseLoads());
    const expected = { workspaceId: 'ws-a', cwdRelative: 'services/api' };
    expect(sidebarTarget).toEqual(expected);
    expect(capabilities).toHaveBeenCalled();
    expect(readWorkspaceGit).not.toHaveBeenCalled();
    for (const [scope] of capabilities.mock.calls)
      expect(scope).toEqual(expected);
    const trigger = document.body.appendChild(document.createElement('button'));
    await act(async () => openGit?.(expected, trigger));
    trigger.remove();
    await act(flush);
    expect(readWorkspaceGit).toHaveBeenCalledWith(
      { ...expected, operation: 'status' },
      expect.any(AbortSignal),
    );
    for (const [request] of readWorkspaceGit.mock.calls)
      expect(request).toMatchObject(expected);
  },
);
function makeDiscoveryProvider(
  storageKey: string,
  capabilities: ReturnType<typeof vi.fn>,
) {
  return {
    storageKey,
    canCancel: false,
    gitDiscovery: {
      capabilities,
      readWorkspaceGit: vi.fn().mockResolvedValue(statusReply),
    },
    workspaceBinding: {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
      }),
      get: vi.fn().mockResolvedValue(workspace),
      createEmpty: vi.fn(),
    },
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  } as unknown as ManagedAgentProvider;
}

it('clears prior provider selection and never probes a new provider whose pending restore fails', async () => {
  const keyB = 'qwen-managed-workspace-create:prov-b';
  sessionStorage.setItem(
    keyB,
    JSON.stringify({ storage: 'indexeddb', pendingId: 'p-b-restore' }),
  );
  const db = createFakeIndexedDB({ failRequests: true });
  vi.stubGlobal('indexedDB', db.factory);
  const capA = vi.fn().mockResolvedValue({ gitInspect: false });
  const capB = vi.fn().mockResolvedValue({ gitInspect: false });
  const providerA = makeDiscoveryProvider('prov-a', capA);
  const providerB = makeDiscoveryProvider('prov-b', capB);
  const { root } = setup();
  let sidebarTarget: { workspaceId: string; cwdRelative: string } | undefined;
  function Harness({ p }: { p: ManagedAgentProvider }) {
    const git = useManagedGitDialog({ provider: p, interactive: true });
    sidebarTarget = git.gitWorkspace;
    return (
      <>
        <WorkspaceBindingCreator
          provider={p}
          clientId="client"
          onCreated={vi.fn()}
          onGitSelection={git.onGitSelection}
        />
        {git.gitDialog}
      </>
    );
  }
  const view = (p: ManagedAgentProvider) => (
    <I18nProvider language="en">
      <Harness p={p} />
    </I18nProvider>
  );
  await act(async () => root.render(view(providerA)));
  await vi.waitFor(() =>
    expect(sidebarTarget).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' }),
  );
  capB.mockClear();
  await act(async () => root.render(view(providerB)));
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(sidebarTarget).toBeUndefined();
  expect(capB).not.toHaveBeenCalled();
});

it('never renders or clicks an old-key pending banner on a new provider before restore settles', async () => {
  const keyA = 'qwen-managed-workspace-create:pka';
  const keyB = 'qwen-managed-workspace-create:pkb';
  const recA = {
    agentId: 'agent',
    workspaceId: 'ws-a',
    cwdRelative: 'dir-a',
    input: [{ type: 'text', text: 'A' }],
    clientId: 'client',
    idempotencyKey: 'idem-A',
  };
  const recB = { ...recA, cwdRelative: 'dir-b', idempotencyKey: 'idem-B' };
  expect(await saveManagedPending(keyA, recA)).toBe(true);
  expect(await saveManagedPending(keyB, recB)).toBe(true);
  const providerA = makeDiscoveryProvider('pka', vi.fn());
  const providerB = makeDiscoveryProvider('pkb', vi.fn());
  const bCreateSession = providerB.createSession as ReturnType<typeof vi.fn>;
  const { root, container } = setup();
  const layoutBannerLabels: string[] = [];
  function LayoutProbe({ p }: { p: ManagedAgentProvider }) {
    useLayoutEffect(() => {
      if (p.storageKey !== 'pkb') return;
      const abandon = [...container.querySelectorAll('button')].find((b) =>
        /abandon/i.test(b.textContent || ''),
      );
      layoutBannerLabels.push(abandon ? abandon.textContent || '' : 'none');
      if (p.storageKey === 'pkb') abandon?.click();
    }, [p]);
    return (
      <WorkspaceBindingCreator
        provider={p}
        clientId="client"
        onCreated={vi.fn()}
      />
    );
  }
  const view = (p: ManagedAgentProvider) => (
    <I18nProvider language="en">
      <LayoutProbe p={p} />
    </I18nProvider>
  );
  await act(async () => root.render(view(providerA)));
  await vi.waitFor(() =>
    expect(
      [...container.querySelectorAll('button')].some((b) =>
        /abandon/i.test(b.textContent || ''),
      ),
    ).toBe(true),
  );
  await act(async () => root.render(view(providerB)));
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(layoutBannerLabels).toEqual(['none']);
  expect(JSON.parse(sessionStorage.getItem(keyB) || 'null')).toEqual(recB);
  expect(bCreateSession).not.toHaveBeenCalled();
});

it('hides Git entry and skips probes when pending banner workspace is not active in items', async () => {
  const storageKey = 'arch-prov';
  const key = `qwen-managed-workspace-create:${storageKey}`;
  onTestFinished(() => sessionStorage.removeItem(key));
  expect(
    await saveManagedPending(key, {
      agentId: 'agent',
      workspaceId: 'ws-a',
      cwdRelative: 'services/api',
      input: [{ type: 'text', text: 'hi' }],
      clientId: 'client',
      idempotencyKey: 'idem-arch',
    }),
  ).toBe(true);
  const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
  const provider = makeDiscoveryProvider(storageKey, capabilities);
  const archivedWorkspace = { ...workspace, state: 'archived' };
  provider.workspaceBinding!.list = vi.fn().mockResolvedValue({
    data: [archivedWorkspace],
    defaultWorkspace: archivedWorkspace,
    supported: true,
  });
  provider.workspaceBinding!.get = vi.fn().mockResolvedValue(archivedWorkspace);
  const { root } = setup();
  let sidebarTarget: { workspaceId: string; cwdRelative: string } | undefined;
  function Harness() {
    const git = useManagedGitDialog({ provider, interactive: true });
    sidebarTarget = git.gitWorkspace;
    return (
      <>
        <WorkspaceBindingCreator
          provider={provider}
          clientId="client"
          onCreated={vi.fn()}
          onGitSelection={git.onGitSelection}
        />
        {git.gitDialog}
      </>
    );
  }
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <Harness />
      </I18nProvider>,
    ),
  );
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
  expect(sidebarTarget).toBeUndefined();
  expect(capabilities).not.toHaveBeenCalled();
});

it('keeps selection on a shallow provider copy and republishes when the discovery source changes', async () => {
  const capA = vi.fn().mockResolvedValue({ gitInspect: false });
  const capB = vi.fn().mockResolvedValue({ gitInspect: false });
  const p1 = makeDiscoveryProvider('same-storage', capA);
  const { root } = setup();
  let sidebarTarget: { workspaceId: string; cwdRelative: string } | undefined;
  function Harness({ p }: { p: ManagedAgentProvider }) {
    const git = useManagedGitDialog({ provider: p, interactive: true });
    sidebarTarget = git.gitWorkspace;
    return (
      <>
        <WorkspaceBindingCreator
          provider={p}
          clientId="client"
          onCreated={vi.fn()}
          onGitSelection={git.onGitSelection}
        />
        {git.gitDialog}
      </>
    );
  }
  const view = (p: ManagedAgentProvider) => (
    <I18nProvider language="en">
      <Harness p={p} />
    </I18nProvider>
  );
  await act(async () => root.render(view(p1)));
  await vi.waitFor(() =>
    expect(sidebarTarget).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' }),
  );
  const shallow = { ...p1 } as ManagedAgentProvider;
  await act(async () => root.render(view(shallow)));
  await act(async () => {
    await new Promise((done) => setTimeout(done, 10));
  });
  expect(sidebarTarget).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' });
  const swapped: ManagedAgentProvider = {
    ...shallow,
    gitDiscovery: {
      ...shallow.gitDiscovery!,
      capabilities: capB,
    },
  };
  await act(async () => root.render(view(swapped)));
  await vi.waitFor(() =>
    expect(capB).toHaveBeenCalledWith(
      { workspaceId: 'ws-a', cwdRelative: '.' },
      expect.any(AbortSignal),
    ),
  );
  expect(sidebarTarget).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' });
});

it('does not loop when the caller constructs a fresh provider object on every render', async () => {
  const baseP = makeDiscoveryProvider(
    'inline-provider',
    vi.fn().mockResolvedValue({ gitInspect: false }),
  );
  const { root } = setup();
  let renders = 0;
  let sidebarTarget: { workspaceId: string; cwdRelative: string } | undefined;
  function InlineHost() {
    renders++;
    const inlineProvider = {
      ...baseP,
      gitDiscovery: baseP.gitDiscovery,
    } as ManagedAgentProvider;
    const git = useManagedGitDialog({
      provider: inlineProvider,
      interactive: true,
    });
    sidebarTarget = git.gitWorkspace;
    return (
      <WorkspaceBindingCreator
        provider={inlineProvider}
        clientId="client"
        onCreated={vi.fn()}
        onGitSelection={git.onGitSelection}
      />
    );
  }
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <InlineHost />
      </I18nProvider>,
    ),
  );
  await act(async () => {
    await new Promise((done) => setTimeout(done, 100));
  });
  expect(renders).toBeLessThan(12);
  expect(sidebarTarget).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' });
});

it('resets the cwd input and cwdEdited flag when an explicit workspace request fails', async () => {
  const { render, container, get } = setup();
  await render();
  const input = container.querySelector<HTMLInputElement>(
    '#managed-workspace-cwd',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'services/api');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input.value).toBe('services/api');
  get.mockRejectedValueOnce(new Error('explicit not found'));
  await render('ws-a');
  await act(flush);
  expect(input.value).toBe('.');
  get.mockResolvedValue({ ...workspace, defaultCwdRelative: 'refreshed-dir' });
  const refresh = [...container.querySelectorAll('button')].find(
    (b) => b.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(flush);
  expect(input.value).toBe('refreshed-dir');
});

it('does not show provider A failed-restore Discard on provider B first layout or delete B record', async () => {
  const keyA = 'qwen-managed-workspace-create:prov-a';
  sessionStorage.setItem(
    keyA,
    JSON.stringify({ storage: 'indexeddb', pendingId: 'p-a-fail' }),
  );
  const keyB = 'qwen-managed-workspace-create:keycheck-b';
  const recB = {
    agentId: 'agent',
    workspaceId: 'ws-a',
    cwdRelative: 'dir-b',
    input: [{ type: 'text', text: 'b' }],
    clientId: 'client',
    idempotencyKey: 'idem-kc-b',
  };
  sessionStorage.setItem(keyB, JSON.stringify(recB));
  const db = createFakeIndexedDB({ failRequests: true });
  vi.stubGlobal('indexedDB', db.factory);
  const providerA = makeDiscoveryProvider('prov-a', vi.fn());
  const providerB = makeDiscoveryProvider('keycheck-b', vi.fn());
  const { root, container } = setup();
  const sawDiscard: boolean[] = [];
  function Probe({ p }: { p: ManagedAgentProvider }) {
    useLayoutEffect(() => {
      if (p.storageKey !== 'keycheck-b') return;
      const discard = [...container.querySelectorAll('button')].find((b) =>
        /discard/i.test(b.textContent || ''),
      );
      sawDiscard.push(Boolean(discard));
      discard?.click();
    }, [p]);
    return (
      <WorkspaceBindingCreator
        provider={p}
        clientId="client"
        onCreated={vi.fn()}
      />
    );
  }
  const view = (p: ManagedAgentProvider) => (
    <I18nProvider language="en">
      <Probe p={p} />
    </I18nProvider>
  );
  await act(async () => root.render(view(providerA)));
  await vi.waitFor(() =>
    expect(container.querySelector('[role=alert]')).not.toBeNull(),
  );
  await act(async () => root.render(view(providerB)));
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(sawDiscard).toEqual([false]);
  expect(JSON.parse(sessionStorage.getItem(keyB) || 'null')).toEqual(recB);
});
