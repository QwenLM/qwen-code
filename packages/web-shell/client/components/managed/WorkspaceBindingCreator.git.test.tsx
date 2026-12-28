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
import type { ManagedAgentProvider } from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import { useManagedGitDialog } from './use-managed-git-dialog';

vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

const pendingReadControl = vi.hoisted(() => ({
  override: undefined as undefined | ((key: string) => Promise<unknown>),
}));

vi.mock('./managed-pending-storage', async (importOriginal) => {
  const mod =
    await importOriginal<typeof import('./managed-pending-storage')>();
  return {
    ...mod,
    readManagedPending: (key: string) =>
      pendingReadControl.override
        ? pendingReadControl.override(key)
        : mod.readManagedPending(key),
  };
});

const workspace = {
  workspaceId: 'ws-a',
  displayName: 'A',
  state: 'active',
  canCreateSession: true,
};
const other = { ...workspace, workspaceId: 'ws-b', defaultCwdRelative: 'docs' };
const target = { workspaceId: 'ws-b', cwdRelative: 'docs' };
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
    sessionStorage.removeItem('qwen-managed-workspace-selection:git-creator');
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
  const pending = Promise.withResolvers<typeof other>();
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
  const { render, container, onGitSelection, provider, get } = setup();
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
  expect(provider.workspaceBinding?.get).toBe(get);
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
  { pendingWorkspace: 'ws-a', visible: true },
  { pendingWorkspace: 'ws-missing', visible: false },
])(
  'aligns Git discovery and status reads with the pending attempt banner ($pendingWorkspace)',
  async ({ pendingWorkspace, visible }) => {
    sessionStorage.setItem(
      'qwen-managed-workspace-create:git-creator',
      JSON.stringify({
        agentId: 'agent',
        workspaceId: pendingWorkspace,
        cwdRelative: 'services/api',
        input: [{ type: 'text', text: 'hi' }],
        clientId: 'client',
        idempotencyKey: 'idem-pending-1',
      }),
    );
    onTestFinished(() => {
      sessionStorage.removeItem('qwen-managed-workspace-create:git-creator');
    });
    const { root, provider } = setup();
    const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
    const readWorkspaceGit = vi.fn().mockResolvedValue({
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
    });
    provider.gitDiscovery = {
      capabilities,
      readWorkspaceGit,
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
    if (!visible) {
      expect(sidebarTarget).toBeUndefined();
      expect(
        capabilities.mock.calls.some(
          ([scope]) => scope.workspaceId === 'ws-missing',
        ),
      ).toBe(false);
      return;
    }
    expect(sidebarTarget).toEqual({
      workspaceId: 'ws-a',
      cwdRelative: 'services/api',
    });
    expect(
      capabilities.mock.calls.every(
        ([scope]) =>
          scope.workspaceId === 'ws-a' && scope.cwdRelative === 'services/api',
      ),
    ).toBe(true);
    const trigger = document.body.appendChild(document.createElement('button'));
    await act(async () =>
      openGit?.({ workspaceId: 'ws-a', cwdRelative: 'services/api' }, trigger),
    );
    trigger.remove();
    await act(flush);
    expect(readWorkspaceGit).toHaveBeenCalledWith(
      {
        workspaceId: 'ws-a',
        cwdRelative: 'services/api',
        operation: 'status',
      },
      expect.any(AbortSignal),
    );
  },
);

it('emits no probe or status read before an async pending record finishes restoring', async () => {
  const pendingKey = 'qwen-managed-workspace-create:git-creator';
  sessionStorage.setItem(
    pendingKey,
    JSON.stringify({ storage: 'indexeddb', pendingId: 'p-idb-1' }),
  );
  const record = Promise.withResolvers<unknown>();
  pendingReadControl.override = () => record.promise;
  onTestFinished(() => {
    pendingReadControl.override = undefined;
    sessionStorage.removeItem(pendingKey);
  });
  const { root, provider } = setup();
  const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
  const readWorkspaceGit = vi.fn().mockResolvedValue({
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
  });
  provider.gitDiscovery = { capabilities, readWorkspaceGit };
  let sidebarTarget: { workspaceId: string; cwdRelative: string } | undefined;
  let openGit:
    | ((target: { workspaceId: string; cwdRelative: string }) => void)
    | undefined;
  function Harness() {
    const git = useManagedGitDialog({ provider, interactive: true });
    sidebarTarget = git.gitWorkspace;
    openGit = git.openGit ? (target) => git.openGit?.(target, null) : undefined;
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
  expect(capabilities).not.toHaveBeenCalled();
  expect(sidebarTarget).toBeUndefined();
  await act(async () =>
    record.resolve({
      agentId: 'agent',
      workspaceId: 'ws-a',
      cwdRelative: 'services/api',
      input: [{ type: 'text', text: 'hi' }],
      clientId: 'client',
      idempotencyKey: 'idem-idb-1',
    }),
  );
  await act(flush);
  expect(capabilities.mock.calls.length).toBeGreaterThan(0);
  expect(
    capabilities.mock.calls.every(
      ([scope]) =>
        scope.workspaceId === 'ws-a' && scope.cwdRelative === 'services/api',
    ),
  ).toBe(true);
  await act(async () =>
    openGit?.({ workspaceId: 'ws-a', cwdRelative: 'services/api' }),
  );
  await act(flush);
  expect(readWorkspaceGit).toHaveBeenCalledWith(
    {
      workspaceId: 'ws-a',
      cwdRelative: 'services/api',
      operation: 'status',
    },
    expect.any(AbortSignal),
  );
  expect(
    readWorkspaceGit.mock.calls.every(
      ([request]) => request.cwdRelative === 'services/api',
    ),
  ).toBe(true);
});

it('keeps Git closed on failed pending restore until the user discards the record', async () => {
  const pendingKey = 'qwen-managed-workspace-create:git-creator';
  sessionStorage.setItem(
    pendingKey,
    JSON.stringify({ storage: 'indexeddb', pendingId: 'p-idb-err' }),
  );
  pendingReadControl.override = () =>
    Promise.reject(new Error('indexeddb unavailable'));
  onTestFinished(() => {
    pendingReadControl.override = undefined;
    sessionStorage.removeItem(pendingKey);
  });
  const { root, container, provider } = setup();
  const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
  provider.gitDiscovery = {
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
  };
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
  await act(flush);
  expect(container.querySelector('[role=alert]')).not.toBeNull();
  expect(capabilities).not.toHaveBeenCalled();
  expect(sidebarTarget).toBeUndefined();
  const discard = [...container.querySelectorAll('button')].find((b) =>
    /discard/i.test(b.textContent || ''),
  )!;
  await act(async () => discard.click());
  await act(flush);
  expect(sidebarTarget).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' });
});

function makeDiscoveryProvider(
  storageKey: string,
  capabilities: ReturnType<typeof vi.fn>,
) {
  return {
    ...setuplessProviderBase(storageKey),
    gitDiscovery: {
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
    },
  } as unknown as ManagedAgentProvider;
}

function setuplessProviderBase(storageKey: string) {
  return {
    storageKey,
    canCancel: false,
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
  };
}

it('clears prior provider selection and never probes new provider while its restore is pending or failed', async () => {
  const keyA = 'qwen-managed-workspace-create:prov-a';
  const keyB = 'qwen-managed-workspace-create:prov-b';
  sessionStorage.setItem(
    keyB,
    JSON.stringify({ storage: 'indexeddb', pendingId: 'p-b-restore' }),
  );
  const pendingB = Promise.withResolvers<unknown>();
  pendingReadControl.override = (key) =>
    key === keyB ? pendingB.promise : Promise.resolve(null);
  onTestFinished(() => {
    pendingReadControl.override = undefined;
    sessionStorage.removeItem(keyA);
    sessionStorage.removeItem(keyB);
  });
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
  await act(flush);
  expect(sidebarTarget).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' });
  expect(capA).toHaveBeenCalled();
  capB.mockClear();
  await act(async () => root.render(view(providerB)));
  await act(flush);
  expect(sidebarTarget).toBeUndefined();
  expect(capB).not.toHaveBeenCalled();
  await act(async () => pendingB.reject(new Error('idb restore failed')));
  await act(flush);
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
  const recB = {
    agentId: 'agent',
    workspaceId: 'ws-a',
    cwdRelative: 'dir-b',
    input: [{ type: 'text', text: 'B' }],
    clientId: 'client',
    idempotencyKey: 'idem-B',
  };
  sessionStorage.setItem(keyA, JSON.stringify(recA));
  sessionStorage.setItem(keyB, JSON.stringify(recB));
  pendingReadControl.override = (key) =>
    key === keyB
      ? new Promise(() => {})
      : Promise.resolve(JSON.parse(sessionStorage.getItem(key) || 'null'));
  onTestFinished(() => {
    pendingReadControl.override = undefined;
    sessionStorage.removeItem(keyA);
    sessionStorage.removeItem(keyB);
  });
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
      abandon?.click();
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
  await act(flush);
  await act(async () => root.render(view(providerB)));
  await act(flush);
  expect(layoutBannerLabels).toEqual(['none']);
  expect(sessionStorage.getItem(keyB)).not.toBeNull();
  expect(bCreateSession).not.toHaveBeenCalled();
});

it('hides Git entry and skips probes when pending banner workspace is not active in items', async () => {
  const storageKey = 'arch-prov';
  const key = `qwen-managed-workspace-create:${storageKey}`;
  sessionStorage.setItem(
    key,
    JSON.stringify({
      agentId: 'agent',
      workspaceId: 'ws-a',
      cwdRelative: 'services/api',
      input: [{ type: 'text', text: 'hi' }],
      clientId: 'client',
      idempotencyKey: 'idem-arch',
    }),
  );
  onTestFinished(() => sessionStorage.removeItem(key));
  const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
  const archivedWorkspace = { ...workspace, state: 'archived' };
  const provider = makeDiscoveryProvider(storageKey, capabilities);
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
  await act(flush);
  expect(sidebarTarget).toBeUndefined();
  expect(capabilities).not.toHaveBeenCalled();
});
