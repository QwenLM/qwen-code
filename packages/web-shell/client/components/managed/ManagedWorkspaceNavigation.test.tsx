// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import {
  PersonalWorkerCatalogContext,
  type PersonalWorkerCatalogValue,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import type { WorkerGatewayNode } from './compute-nodes/worker-gateway-client';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import { notifyManagedWorkspaceRefresh } from './local-workspace-managed-import-state';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

function session(
  sessionId: string,
  workspaceId?: string,
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title: `Task ${sessionId}`,
    ...(workspaceId ? { workspace: { workspaceId, cwdRelative: '.' } } : {}),
    createdAt: 1,
    admittedAt: 1,
    updatedAt: 1,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
  };
}

const workspace = {
  workspaceId: 'a',
  displayName: 'Project',
  state: 'active',
  canCreateSession: true,
};

describe('Managed workspace navigation', () => {
  let container: HTMLDivElement;
  let root: Root;
  let provider: ManagedAgentProvider;
  let props: ComponentProps<typeof ManagedWorkspaceNavigation>;
  const list = vi.fn();
  const selectSession = vi.fn();
  const selectWorkspace = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    list.mockResolvedValue({ data: [workspace], supported: true });
    provider = {
      storageKey: 'provider:a',
      canCancel: true,
      workspaceBinding: {
        agentId: 'agent',
        list,
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      listSessions: vi.fn(),
      getSession: vi.fn(),
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
    };
    props = {
      provider,
      clientId: 'client',
      sessions: [session('one', 'a')],
      sessionId: 'one',
      active: true,
      search: '',
      revision: 0,
      onSelectWorkspace: selectWorkspace,
      onSelectSession: selectSession,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(
    overrides: Partial<typeof props> = {},
    catalog?: Partial<PersonalWorkerCatalogValue>,
  ) {
    props = { ...props, ...overrides };
    const catalogValue: PersonalWorkerCatalogValue = {
      active: true,
      supported: true,
      loading: false,
      error: null,
      nodes: [],
      workspaces: [],
      hasPersonalWorkerContext: false,
      getWorkspaceMeta: () => undefined,
      client: null,
      refresh: () => {},
      notifyWorkspaceBound: () => {},
      ...catalog,
    };
    const tree = (
      <I18nProvider language="en">
        <ManagedWorkspaceNavigation {...props} />
      </I18nProvider>
    );
    await act(async () =>
      root.render(
        catalog ? (
          <PersonalWorkerCatalogContext.Provider value={catalogValue}>
            {tree}
          </PersonalWorkerCatalogContext.Provider>
        ) : (
          tree
        ),
      ),
    );
  }

  function workerNode(
    overrides: Partial<WorkerGatewayNode> = {},
  ): WorkerGatewayNode {
    return {
      nodeId: 'pwn_1',
      displayName: 'worker',
      status: 'ACTIVE',
      onlineState: 'ONLINE',
      online: true,
      tokenGeneration: 1,
      protocolVersion: 1,
      clientVersion: '0.32.0',
      platform: 'darwin',
      capabilities: [],
      allowedRoots: [],
      lastHeartbeatAt: 1,
      revokedAt: null,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    };
  }

  function group(id: string) {
    return container.querySelector<HTMLElement>(
      `[data-managed-workspace="${id}"]`,
    )!;
  }

  function trigger(id = 'a') {
    return group(id).querySelector<HTMLButtonElement>(
      '[aria-label^="Workspace actions:"]',
    )!;
  }

  async function toggle(id = 'a') {
    await act(async () => {
      trigger(id).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
  }

  function item(label: string) {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent === label);
  }

  async function focusHeader() {
    await act(async () => group('a').querySelector('button')!.focus());
    await act(
      async () => new Promise<void>((resolve) => setTimeout(resolve, 350)),
    );
  }

  it('loads workspace details on focus and counts sessions before local search', async () => {
    const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
    const readWorkspaceGit = vi.fn().mockResolvedValue({
      operation: 'status',
      data: { v: 2, branch: 'feature/test', ahead: 3, stashCount: 2 },
    });
    const extensions = vi
      .fn()
      .mockResolvedValue({ supported: true, extensions: [{}] });
    list.mockResolvedValueOnce({
      supported: true,
      data: [{ ...workspace, defaultCwdRelative: 'src' }],
    });
    await render({
      provider: {
        ...provider,
        gitDiscovery: { capabilities, readWorkspaceGit },
        extensions: {
          list: extensions,
        } as unknown as ManagedAgentProvider['extensions'],
      },
      sessions: [
        session('one', 'a'),
        session('two', 'a'),
        session('three', 'b'),
      ],
      sessionsTruncated: true,
      search: 'one',
    });
    expect(capabilities).not.toHaveBeenCalled();
    expect(extensions).not.toHaveBeenCalled();
    await focusHeader();
    const scope = { workspaceId: 'a', cwdRelative: 'src' };
    expect(capabilities).toHaveBeenCalledWith(scope, expect.any(AbortSignal));
    expect(readWorkspaceGit).toHaveBeenCalledWith(
      { ...scope, operation: 'status' },
      expect.any(AbortSignal),
    );
    expect(extensions).toHaveBeenCalledWith('a', {
      clientId: 'client',
      signal: expect.any(AbortSignal),
    });
    expect(document.body.textContent).toContain('feature/test');
    expect(
      document.querySelector('[data-web-shell-workspace-sessions]')
        ?.textContent,
    ).toContain('2+');
    const extensionRow = document.querySelector(
      '[data-web-shell-workspace-overview="extensions"]',
    );
    expect(extensionRow?.textContent).toContain('1');
    expect(extensionRow?.getAttribute('aria-label')).toBe('Extensions: 1');
    await render({ workspaceFilterId: '__none__' });
    expect(readWorkspaceGit.mock.calls[0][1].aborted).toBe(true);
    expect(document.body.textContent).not.toContain('feature/test');
  });

  it('opens only matching managed targets and keeps workspace channels read-only', async () => {
    const onOpenGit = vi.fn();
    const onOpenExtensions = vi.fn();
    const getSummary = vi.fn().mockResolvedValue({
      workspaces: [{ workspaceId: 'a' }],
      channels: [{ workspaceId: 'a', channelId: 'ch' }],
    });
    const scope = { workspaceId: 'a', cwdRelative: '.' };
    await render({
      workspaceId: 'a',
      onOpenExtensions,
      onOpenGit,
      gitWorkspace: { ...scope, cwdRelative: 'other' },
      provider: {
        ...provider,
        gitDiscovery: {
          capabilities: vi.fn(),
          readWorkspaceGit: vi.fn().mockResolvedValue({
            operation: 'status',
            data: { branch: 'main' },
          }),
        },
        extensions: {
          list: vi.fn().mockResolvedValue({ supported: true, extensions: [] }),
        } as unknown as ManagedAgentProvider['extensions'],
        status: { getSummary } as unknown as ManagedAgentProvider['status'],
      },
    });
    await focusHeader();
    expect(getSummary).toHaveBeenCalledWith(
      { workspaceId: 'a' },
      { clientId: 'client', signal: expect.any(AbortSignal) },
    );
    const channels = document.querySelector(
      '[data-web-shell-workspace-overview="channels"]',
    );
    expect(channels?.textContent).toMatch(/1$/);
    expect(channels?.tagName).toBe('DIV');
    const git = '[data-web-shell-workspace-git]';
    const extensions = 'button[data-web-shell-workspace-overview="extensions"]';
    expect(document.querySelector(git)).toBeNull();
    await render({ workspaceId: 'b' });
    expect(document.querySelector(extensions)).toBeNull();
    await render({ workspaceId: 'a', sessionId: 'other' });
    expect(document.querySelector(extensions)).toBeNull();
    await render({ sessionId: 'one', gitWorkspace: scope });
    await act(async () =>
      document.querySelector<HTMLButtonElement>(git)!.click(),
    );
    expect(onOpenGit).toHaveBeenCalledWith(
      scope,
      group('a').querySelector('button'),
    );
    expect(getSummary.mock.calls[0][1].signal.aborted).toBe(true);
    getSummary.mockResolvedValueOnce({
      workspaces: [{ workspaceId: 'a' }],
      channels: [{ workspaceId: 'b', channelId: 'other' }],
    });
    group('a').querySelector('button')!.blur();
    await focusHeader();
    expect(
      document.querySelector('[data-web-shell-workspace-overview="channels"]'),
    ).toBeNull();
    await act(async () =>
      document.querySelector<HTMLButtonElement>(extensions)!.click(),
    );
    expect(onOpenExtensions).toHaveBeenCalledOnce();
  });

  it('keeps session details when discovery denies Git, without a fallback read', async () => {
    const readWorkspaceGit = vi.fn();
    const capabilities = vi.fn().mockRejectedValue(new Error('unsupported'));
    await render({
      provider: {
        ...provider,
        gitDiscovery: { capabilities, readWorkspaceGit },
      },
    });
    await focusHeader();
    expect(capabilities).toHaveBeenCalledOnce();
    expect(readWorkspaceGit).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-workspace-sessions]'),
    ).not.toBeNull();
  });

  it('reads a bound Worker branch only from its gateway and clears it offline', async () => {
    const capabilities = vi.fn();
    const readWorkspaceGit = vi
      .fn()
      .mockResolvedValue({ branch: 'worker-head', changed: 1 });
    const binding = {
      ...workspace,
      nodeId: 'pwn_1',
      canonicalRoot: '/remote',
      markerId: 'marker',
      virtualMountRoot: '/mount',
      aliasPath: '/alias',
      isolationClass: 'workspace' as const,
    };
    const catalog = { workspaces: [binding], readWorkspaceGit };
    await render(
      {
        provider: {
          ...provider,
          gitDiscovery: { capabilities, readWorkspaceGit: vi.fn() },
        },
      },
      {
        ...catalog,
        getWorkspaceMeta: () => ({ ...binding, nodeState: 'ONLINE' }),
      },
    );
    // The visible Worker menu preloads its own status before the card opens.
    expect(readWorkspaceGit).toHaveBeenCalledOnce();
    readWorkspaceGit.mockClear();
    await focusHeader();
    expect(readWorkspaceGit).toHaveBeenCalledWith(
      'a',
      'status',
      expect.any(AbortSignal),
    );
    expect(document.body.textContent).toContain('worker-head');
    await render(
      {},
      {
        ...catalog,
        getWorkspaceMeta: () => ({ ...binding, nodeState: 'OFFLINE' }),
      },
    );
    expect(document.body.textContent).not.toContain('worker-head');
    expect(readWorkspaceGit).toHaveBeenCalledOnce();
    expect(capabilities).not.toHaveBeenCalled();
  });

  async function choose(label: string) {
    await toggle();
    await act(async () => item(label)!.click());
  }

  it.each(['resolve', 'reject'])(
    'keeps the Git trigger mounted during a background list refresh (%s)',
    async (outcome) => {
      const onOpenGit = vi.fn();
      const pending = createDeferred<{
        data: (typeof workspace)[];
        supported: boolean;
      }>();
      list
        .mockResolvedValueOnce({
          data: [{ ...workspace, defaultCwdRelative: 'src' }],
          supported: true,
        })
        .mockReturnValueOnce(pending.promise);
      const scopedProvider: ManagedAgentProvider = {
        ...provider,
        gitDiscovery: {
          capabilities: vi.fn(),
          readWorkspaceGit: vi.fn(),
        },
      };
      await render({
        provider: scopedProvider,
        gitWorkspace: { workspaceId: 'a', cwdRelative: 'src' },
        onOpenGit,
      });
      const before = group('a').querySelector<HTMLButtonElement>(
        '[aria-label="Git: Project"]',
      )!;
      expect(before).not.toBeNull();
      await render({ revision: props.revision + 1 });
      const after = group('a').querySelector<HTMLButtonElement>(
        '[aria-label="Git: Project"]',
      );
      expect(after).toBe(before);
      expect(after?.isConnected).toBe(true);
      await act(async () => {
        if (outcome === 'reject') pending.reject(new Error('503 busy'));
        else pending.resolve({ data: [workspace], supported: true });
      });
      expect(group('a').querySelector('[aria-label="Git: Project"]')).toBe(
        before,
      );
    },
  );

  it.each(['archived', 'recovery_blocked'] as const)(
    'hides discovered Git for a %s workspace group',
    async (state) => {
      list.mockResolvedValue({
        data: [{ ...workspace, state }],
        supported: true,
      });
      await render({
        provider: {
          ...provider,
          gitDiscovery: { capabilities: vi.fn(), readWorkspaceGit: vi.fn() },
        },
        gitWorkspace: { workspaceId: 'a', cwdRelative: 'src' },
        onOpenGit: vi.fn(),
      });
      await vi.waitFor(() => expect(list).toHaveBeenCalled());
      await act(async () => {
        await new Promise((done) => setTimeout(done, 20));
      });
      expect(container.querySelector('[aria-label="Git: Project"]')).toBeNull();
      await toggle();
      expect(item('Workspace details')).toBeDefined();
      expect(item('Git')).toBeUndefined();
    },
  );

  it('scopes discovered Git to its matching group without relying on caller filtering', async () => {
    const onOpenGit = vi.fn();
    list.mockResolvedValue({
      data: [
        { ...workspace, displayName: 'First', defaultCwdRelative: 'one' },
        {
          ...workspace,
          workspaceId: 'b',
          displayName: 'Second',
          defaultCwdRelative: 'two',
        },
      ],
      supported: true,
    });
    await render({
      provider: {
        ...provider,
        gitDiscovery: {
          capabilities: vi.fn(),
          readWorkspaceGit: vi.fn(),
        },
      },
      gitWorkspace: { workspaceId: 'b', cwdRelative: 'only-b' },
      onOpenGit,
    });
    expect(group('a').querySelector('[aria-label="Git: First"]')).toBeNull();
    await toggle();
    expect(item('Workspace details')).toBeDefined();
    expect(item('Git')).toBeUndefined();
    await toggle();
    await toggle('b');
    expect(item('Workspace details')).toBeDefined();
    expect(item('Git HTTPS credentials')).toBeUndefined();
    await act(async () => item('Git')!.click());
    expect(onOpenGit).toHaveBeenCalledWith(
      { workspaceId: 'b', cwdRelative: 'only-b' },
      trigger('b'),
    );
  });

  it('keeps the remembered workspace name for historical sessions after removal', async () => {
    const removedId = 'pw_0123456789abcdef';
    const removedWorkspace = {
      ...workspace,
      workspaceId: removedId,
      displayName: 'Repo',
    };
    list.mockResolvedValueOnce({
      data: [removedWorkspace],
      supported: true,
    });
    await render({ sessions: [session('one', removedId)] });
    expect(group(removedId).textContent).toContain('Repo');

    list.mockResolvedValueOnce({ data: [], supported: true });
    await render({ revision: props.revision + 1 });
    expect(group(removedId).textContent).toContain('Repo');
    expect(group(removedId).textContent).not.toContain(removedId);
  });

  it('derives creation availability from local import and directory selection gates', async () => {
    const onWorkspacesChange = vi.fn();
    provider.workspaceBinding!.directories = vi.fn();
    list.mockResolvedValue({
      data: [{ ...workspace, canSelectDirectory: true }],
      supported: true,
      canImportLocalDirectory: true,
    });
    await render({ onWorkspacesChange });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      expect.any(Array),
      true,
    );

    list.mockResolvedValue({
      data: [{ ...workspace, canSelectDirectory: true }],
      supported: true,
      canSelectDirectory: false,
    });
    await render({ revision: 1 });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      expect.any(Array),
      false,
    );

    list.mockResolvedValue({
      data: [{ ...workspace, canSelectDirectory: true }],
      supported: true,
      canSelectDirectory: true,
    });
    await render({ revision: 2 });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      expect.any(Array),
      true,
    );
  });

  it('derives worker creation from personalWorker binding and node readiness', async () => {
    const onWorkspacesChange = vi.fn();
    const withWorker = (): ManagedAgentProvider => ({
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        personalWorker: {} as NonNullable<
          ManagedAgentProvider['workspaceBinding']
        >['personalWorker'],
      },
    });
    const activeNodes = { nodes: [workerNode()] };
    await render({ provider: withWorker(), onWorkspacesChange }, activeNodes);
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      expect.any(Array),
      true,
    );

    await render(
      { onWorkspacesChange },
      { nodes: [workerNode({ draining: true })] },
    );
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      expect.any(Array),
      false,
    );

    await render(
      { onWorkspacesChange },
      { nodes: [workerNode({ online: false, onlineState: 'OFFLINE' })] },
    );
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      expect.any(Array),
      false,
    );

    await render(
      { onWorkspacesChange },
      { nodes: [workerNode({ status: 'REVOKED' })] },
    );
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      expect.any(Array),
      false,
    );

    await render({ provider, onWorkspacesChange }, activeNodes);
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      expect.any(Array),
      false,
    );
  });

  it('opens Git with the default directory and credentials with only the workspace id', async () => {
    const onOpenGit = vi.fn();
    list.mockResolvedValue({
      data: [{ ...workspace, defaultCwdRelative: 'src' }],
      supported: true,
    });
    await render({ onOpenGit });
    const trigger = group('a').querySelector<HTMLButtonElement>(
      '[aria-label="Git: Project"]',
    )!;
    expect(trigger.parentElement?.className).toContain(
      'group-focus-within/managed-workspace:opacity-100',
    );
    for (const label of ['Git', 'Git HTTPS credentials']) {
      await act(async () => {
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      const item = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent === label)!;
      await act(async () => item.click());
    }
    expect(onOpenGit.mock.calls).toEqual([
      [{ workspaceId: 'a', cwdRelative: 'src' }, trigger],
      [{ credentialsFor: 'a' }, trigger],
    ]);
  });

  it('groups by server identity, including empty, default, unpaged and unbound workspaces', async () => {
    list.mockResolvedValue({
      data: [workspace, { ...workspace, workspaceId: 'b' }],
      defaultWorkspace: {
        ...workspace,
        workspaceId: 'default',
        displayName: 'Default',
      },
      supported: true,
    });
    await render({
      sessions: [
        session('one', 'a'),
        session('outside', 'unpaged'),
        session('old'),
      ],
    });
    expect(group('a').textContent).toContain('Task one');
    expect(group('b').textContent).toContain('No sessions');
    expect(group('default').textContent).toContain('Default');
    expect(group('unpaged').textContent).toContain('Task outside');
    expect(group('').textContent).toContain('Task old');
    expect(container.querySelectorAll('[data-managed-workspace]')).toHaveLength(
      5,
    );
    expect(provider.listSessions).not.toHaveBeenCalled();
    expect(
      group('b').querySelector(
        '[data-workspace-actions][class*="workspaceHeaderActions"]',
      ),
    ).not.toBeNull();
    await act(async () =>
      group('b')
        .querySelector<HTMLButtonElement>('button[title="New session"]')!
        .click(),
    );
    expect(selectWorkspace).toHaveBeenCalledWith('b');
    expect(
      group('unpaged').querySelector<HTMLButtonElement>(
        'button[title="New session"]',
      )!.disabled,
    ).toBe(true);
    await act(async () =>
      group('unpaged')
        .querySelector<HTMLElement>('[data-managed-session-id="outside"]')!
        .click(),
    );
    expect(selectSession).toHaveBeenCalledWith('outside', 'unpaged');
  });

  it('keeps managed selection and filtering scoped to the portalled group', async () => {
    const slot = document.createElement('div');
    document.body.append(slot);
    try {
      await render({ workspaceTargets: new Map([['a', slot]]) });
      const row = '[data-managed-session-id="one"]';
      await act(async () => slot.querySelector<HTMLElement>(row)!.click());
      expect(selectSession).toHaveBeenCalledWith('one', 'a');
      await render({ workspaceFilterId: '__none__' });
      expect(slot.childElementCount).toBe(0);
      await render({ workspaceFilterId: 'a' });
      expect(slot.querySelectorAll(row)).toHaveLength(1);
      expect(container.querySelector(row)).toBeNull();
    } finally {
      slot.remove();
    }
  });

  it('falls back inline when the host still holds a detached slot', async () => {
    const slot = document.createElement('div');
    await render({ workspaceTargets: new Map([['a', slot]]) });
    expect(
      container.querySelector('[data-managed-session-id="one"]'),
    ).not.toBeNull();
    expect(slot.childElementCount).toBe(0);
  });

  it('keeps background navigation clickable without marking a hidden conversation current', async () => {
    await render({ active: false });
    expect(container.querySelector('[aria-current]')).toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-managed-session-id="one"]')!
        .click(),
    );
    expect(selectSession).toHaveBeenCalledWith('one', 'a');
    await render({ active: true });
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe(
      'Task one',
    );
  });

  it.each([
    ['created', false],
    ['admitted', true],
    ['runtime_starting', true],
    ['agent_running', true],
    ['waiting_runtime', true],
    ['tool_running', true],
    ['cancelling', true],
    ['completed', false],
    ['failed', false],
    ['cancelled', false],
  ] as const)(
    'uses daemon running indicators for %s',
    async (phase, running) => {
      await render({
        sessions: [{ ...session('one', 'a'), phase }],
        active: false,
      });
      const row = container.querySelector('[data-managed-session-id="one"]')!;
      expect(
        Boolean(row.querySelector('[data-web-shell-session-running]')),
      ).toBe(running);
      expect(
        Boolean(row.querySelector('[role="img"][aria-label="Running"]')),
      ).toBe(running);
      expect(row.getAttribute('aria-current')).toBeNull();
      await act(async () => (row as HTMLElement).click());
      expect(selectSession).toHaveBeenCalledWith('one', 'a');
    },
  );

  it('removes both running indicators when a task settles without changing selection', async () => {
    await render({
      sessions: [{ ...session('one', 'a'), phase: 'agent_running' }],
    });
    expect(
      group('a').querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    await render({ sessions: [session('one', 'a')] });
    expect(
      group('a').querySelector('[data-web-shell-session-running]'),
    ).toBeNull();
    expect(
      group('a').querySelector('[role="img"][aria-label="Running"]'),
    ).toBeNull();
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe(
      'Task one',
    );
  });

  it('keeps lifecycle actions independent from selecting a running session', async () => {
    const archive = vi.fn();
    await render({
      sessions: [{ ...session('one', 'a'), phase: 'agent_running' }],
      renderSessionActions: (item) => (
        <button onClick={archive} aria-label={`Archive ${item.sessionId}`}>
          Archive
        </button>
      ),
    });
    const row = container.querySelector<HTMLElement>(
      '[data-managed-session-id="one"]',
    )!;
    const action = container.querySelector<HTMLButtonElement>(
      '[aria-label="Archive one"]',
    )!;
    expect(
      row.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    expect(row.contains(action)).toBe(true);
    await act(async () => action.click());
    expect(archive).toHaveBeenCalledOnce();
    expect(selectSession).not.toHaveBeenCalled();
    await act(async () => row.click());
    expect(selectSession).toHaveBeenCalledWith('one', 'a');
  });

  it('filters by common workspace or session search without reloading the catalog', async () => {
    list.mockResolvedValue({
      data: [
        workspace,
        { ...workspace, workspaceId: 'b', displayName: 'Other' },
      ],
      supported: true,
    });
    await render({
      sessions: [session('one', 'a'), session('two', 'b')],
      search: 'two',
    });
    expect(container.querySelector('[data-managed-workspace="a"]')).toBeNull();
    expect(group('b').textContent).toContain('Task two');
    await render({ search: 'project' });
    expect(group('a').textContent).toContain('Task one');
    expect(container.querySelector('[data-managed-workspace="b"]')).toBeNull();
    expect(list).toHaveBeenCalledOnce();
  });

  it('loads workspace pages explicitly and deduplicates IDs without fetching sessions again', async () => {
    const onWorkspacesChange = vi.fn();
    const third = {
      ...workspace,
      workspaceId: 'c',
      displayName: 'Third',
      canSelectDirectory: true,
    };
    list
      .mockResolvedValueOnce({
        data: [workspace],
        nextCursor: 'next',
        supported: true,
        canSelectDirectory: true,
      })
      .mockResolvedValueOnce({
        data: [{ ...workspace, displayName: 'Updated' }, third],
        supported: true,
        canSelectDirectory: true,
      });
    provider.workspaceBinding!.directories = vi.fn();
    await render({ onWorkspacesChange });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith([workspace], false);
    expect(container.querySelector('[data-managed-workspace="c"]')).toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Load more Workspace"]')!
        .click(),
    );
    expect(list).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: 'next' }),
    );
    expect(group('a').textContent).toContain('Updated');
    expect(group('c').textContent).toContain('Third');
    expect(
      container.querySelectorAll('[data-managed-workspace="a"]'),
    ).toHaveLength(1);
    expect(provider.listSessions).not.toHaveBeenCalled();
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      [{ ...workspace, displayName: 'Updated' }, third],
      true,
    );
  });

  it('projects the supported default catalog and removes task choices after discovery fails', async () => {
    const onWorkspacesChange = vi.fn();
    const defaultWorkspace = {
      ...workspace,
      workspaceId: 'default',
      displayName: 'Default',
    };
    list
      .mockResolvedValueOnce({
        data: [workspace],
        defaultWorkspace,
        supported: true,
        canCreateWorkspace: true,
      })
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ data: [workspace], supported: false });
    await render({ onWorkspacesChange });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith(
      [workspace, defaultWorkspace],
      true,
    );
    await render({ revision: 1 });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith([], false);
    await render({ revision: 2 });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith([], false);
  });

  it('retains reachable history when workspace discovery fails and refreshes after creation', async () => {
    list
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce({
        data: [workspace, { ...workspace, workspaceId: 'new' }],
        supported: true,
      });
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Permission denied',
    );
    expect(group('a').textContent).toContain('Task one');
    expect(
      group('a').querySelector<HTMLButtonElement>(
        'button[title="New session"]',
      )!.disabled,
    ).toBe(true);
    await render({ revision: 1 });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(group('new')).not.toBeNull();
  });

  it('opens the artifact library with the workspace identity and hides it after a failed reload', async () => {
    const openLibrary = vi.fn();
    list.mockResolvedValue({
      data: [workspace],
      supported: true,
      artifactLibrary: true,
    });
    await render({
      provider: {
        ...provider,
        workspaceArtifacts: { listArtifacts: vi.fn() },
        toolResults: { canDownload: false } as never,
      },
      onOpenArtifactLibrary: openLibrary,
    });
    await choose('Artifact library');
    expect(openLibrary).toHaveBeenCalledWith('a', 'Project');
    expect(selectWorkspace).not.toHaveBeenCalled();

    list.mockRejectedValueOnce(new Error('Workspace list offline'));
    await render({ revision: 1 });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Workspace list offline',
    );
    expect(group('a').textContent).toContain('Project');
    expect(group('a').textContent).toContain('Task one');
    expect(container.querySelector('p[role="status"]')).toBeNull();
    expect(
      group('a').querySelector('[aria-label^="Artifact library:"]'),
    ).toBeNull();
    await toggle();
    expect(item('Workspace details')).toBeDefined();
    expect(item('Artifact library')).toBeUndefined();
  });

  it('requires both preview capabilities and revokes preview on pagination', async () => {
    const open = vi.fn();
    const invalidate = vi.fn();
    const githubPrs = {
      ...({} as NonNullable<ManagedAgentProvider['githubPrs']>),
      preview: { list: vi.fn(), checks: vi.fn() },
    };
    const page = {
      supported: true,
      data: [
        { ...workspace, defaultCwdRelative: 'src' },
        { ...workspace, workspaceId: 'pw_0011223344556677' },
      ],
      nextCursor: 'next',
    };
    const checkNoPreview = async (id = 'a') => {
      await toggle(id);
      expect(item('PR quick preview')).toBeUndefined();
      expect(item('Pull requests')).toBeDefined();
      await toggle(id);
    };
    list.mockResolvedValue({ ...page, githubPrCiPreview: true });
    await render({
      provider: {
        ...provider,
        githubPrs: { ...githubPrs, preview: undefined },
      },
      onOpenGitHubPrs: open,
      onInvalidatePrPreview: invalidate,
    });
    await checkNoPreview();
    list.mockResolvedValue({ ...page, githubPrCiPreview: 1 });
    await render({ provider: { ...provider, githubPrs } });
    await checkNoPreview();
    list.mockResolvedValue({ ...page, githubPrCiPreview: true });
    await render({
      revision: 1,
      sessions: [session('one', 'a'), session('outside', 'unpaged')],
    });
    await checkNoPreview('unpaged');
    await checkNoPreview('pw_0011223344556677');
    await choose('PR quick preview');
    expect(open).toHaveBeenCalledWith('a', 'Project', 'src', trigger());
    list.mockResolvedValue({ data: [], supported: true });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Load more Workspace"]')!
        .click(),
    );
    await checkNoPreview();
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it('opts discovered workspaces into list caching independently of preview', async () => {
    const open = vi.fn();
    list.mockResolvedValue({
      supported: true,
      data: [{ ...workspace, defaultCwdRelative: 'src' }],
      githubPrListCache: true,
    });
    await render({
      provider: {
        ...provider,
        githubPrs: {} as NonNullable<ManagedAgentProvider['githubPrs']>,
      },
      onOpenGitHubPrs: open,
    });
    await choose('Pull requests');
    expect(open).toHaveBeenCalledWith('a', 'Project', 'src', undefined, true);
  });

  it('passes the workspace defaultCwdRelative to the PR handler', async () => {
    const openGitHubPrs = vi.fn();
    list.mockResolvedValue({
      data: [{ ...workspace, defaultCwdRelative: 'packages/subapp' }],
      supported: true,
    });
    await render({
      provider: {
        ...provider,
        githubPrs: {} as NonNullable<ManagedAgentProvider['githubPrs']>,
      },
      onOpenGitHubPrs: openGitHubPrs,
    });
    await choose('Pull requests');
    expect(openGitHubPrs).toHaveBeenCalledWith(
      'a',
      'Project',
      'packages/subapp',
    );
    expect(selectWorkspace).not.toHaveBeenCalled();
  });

  it.each([
    ['the page omits the capability', false, true, true],
    ['the provider lacks the workspace reader', true, false, true],
    ['the provider lacks the session reader', true, true, false],
  ] as const)(
    'hides the artifact library entry when %s',
    async (_name, artifactLibrary, workspaceArtifacts, toolResults) => {
      list.mockResolvedValue({
        data: [workspace],
        supported: true,
        artifactLibrary,
      });
      await render({
        provider: {
          ...provider,
          ...(workspaceArtifacts
            ? { workspaceArtifacts: { listArtifacts: vi.fn() } }
            : {}),
          ...(toolResults
            ? { toolResults: { canDownload: false } as never }
            : {}),
        },
        onOpenArtifactLibrary: vi.fn(),
      });
      await toggle();
      expect(item('Workspace details')).toBeDefined();
      expect(item('Artifact library')).toBeUndefined();
    },
  );

  it('opens details from the header context menu without changing selection or expansion', async () => {
    list.mockResolvedValue({
      supported: true,
      data: [
        {
          ...workspace,
          defaultCwdRelative: 'src',
          capabilities: {
            rename: false,
            remove: false,
            sharedStorage: false,
            blocked: false,
          },
        },
      ],
    });
    provider.workspaceBinding!.renameWorkspace = vi.fn();
    provider.workspaceBinding!.removeWorkspace = vi.fn();
    await render();
    const header = group('a').querySelector('button')!;
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      header.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(item('Workspace details')).toBeDefined();
    expect(item('Copy workspace ID')).toBeDefined();
    expect(item('Rename…')).toBeUndefined();
    expect(item('Remove workspace')).toBeUndefined();
    await act(async () => item('Workspace details')!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Project · a');
    expect(dialog.textContent).toContain('src');
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(selectWorkspace).not.toHaveBeenCalled();
    await act(async () => dialog.querySelector('button')!.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger()));
  });

  it('opens by touch and copies the stable ID, not the display name', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      await render();
      await act(async () => {
        trigger().dispatchEvent(
          Object.assign(new MouseEvent('pointerdown', { bubbles: true }), {
            pointerType: 'touch',
          }),
        );
      });
      await act(async () => item('Copy workspace ID')!.click());
      expect(writeText).toHaveBeenCalledWith('a');
      const status = document.querySelector('[role="status"]');
      expect(status?.textContent).toBe('Copied!');
      expect(status?.closest('[role="menu"]')).toBeNull();
      expect(document.querySelector('[role="menu"]')?.textContent).toContain(
        'Copied!',
      );
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  const submit = () =>
    document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[type="submit"]',
    )!;
  it('renames by ID only on success, preserves selection and allows retry', async () => {
    const rename = vi
      .fn()
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValue(undefined);
    const renamed = vi.fn();
    provider.workspaceBinding!.renameWorkspace = rename;
    list.mockResolvedValue({
      supported: true,
      data: [{ ...workspace, capabilities: { rename: true, remove: true } }],
      nextCursor: 'next',
    });
    await render({ onWorkspaceRenamed: renamed });
    const stale = createDeferred<unknown>();
    list.mockReturnValueOnce(stale.promise);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Load more Workspace"]')!
        .click(),
    );
    await act(async () => {
      group('a')
        .querySelector('button')!
        .dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'F10',
            shiftKey: true,
            bubbles: true,
          }),
        );
    });
    expect(item('Rename…')).toBeDefined();
    expect(item('Remove workspace')).toBeUndefined();
    await act(async () => item('Rename…')!.click());
    const input = document.querySelector('input')!;
    expect(input.value).toBe('Project');
    for (const text of ['   ', '  Next ']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(submit().disabled).toBe(!text.trim());
    }
    await act(async () => submit().click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Unavailable',
    );
    expect(renamed).not.toHaveBeenCalled();
    expect(group('a').textContent).toContain('Project');
    await act(async () => submit().click());
    expect(rename).toHaveBeenCalledWith('a', 'Next');
    expect(renamed).toHaveBeenCalledWith('a', 'Next');
    await act(async () =>
      stale.resolve({ supported: true, data: [workspace] }),
    );
    expect(group('a').textContent).toContain('Next');
    expect(group('a').querySelector('[aria-current="page"]')).not.toBeNull();
  });

  it('confirms retention, handles cancellation and conflict, and hides removed groups even with stale sessions', async () => {
    const pending = createDeferred<void>();
    const remove = vi
      .fn()
      .mockRejectedValueOnce(new Error('Busy'))
      .mockReturnValue(pending.promise);
    const removed = vi.fn();
    provider.workspaceBinding!.removeWorkspace = remove;
    list.mockResolvedValue({
      supported: true,
      data: [{ ...workspace, capabilities: { remove: true } }],
    });
    const first = vi.fn();
    const changed = vi.fn();
    await render({
      workspaceId: 'a',
      onWorkspaceRemoved: first,
      onWorkspacesChange: changed,
    });
    await choose('Remove workspace');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Files and session history will be kept',
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('form button[type="button"]')!
        .click(),
    );
    expect(remove).not.toHaveBeenCalled();
    await choose('Remove workspace');
    await act(async () => submit().click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Busy',
    );
    expect(first).not.toHaveBeenCalled();
    expect(group('a')).not.toBeNull();
    await act(async () => submit().click());
    expect(submit().disabled).toBe(true);
    await render({ onWorkspaceRemoved: removed });
    await act(async () => pending.resolve());
    expect(first).not.toHaveBeenCalled();
    expect(changed).toHaveBeenLastCalledWith([], false);
    expect(remove).toHaveBeenCalledWith('a');
    expect(removed).toHaveBeenCalledWith('a');
    expect(group('a')).toBeNull();
    list.mockResolvedValue({ supported: true, data: [] });
    await render({ revision: 1 });
    expect(group('a')).toBeNull();
  });

  it.each(['navigation', 'reimport'])(
    'reveals a removed group after explicit restoration via %s',
    async (source) => {
      const restored = vi.fn();
      const restore = vi.fn().mockResolvedValue(workspace);
      const lookup = vi.fn().mockResolvedValue({ data: [workspace] });
      Object.assign(provider.workspaceBinding!, {
        removeWorkspace: vi.fn(),
        restoreWorkspace: restore,
        listRemovedWorkspaces: lookup,
      });
      list.mockResolvedValue({
        supported: true,
        canRestoreWorkspace: true,
        data: [{ ...workspace, capabilities: { remove: true } }],
      });
      await render({ onWorkspaceRestored: restored });
      await choose('Remove workspace');
      await act(async () => submit().click());
      expect(group('a')).toBeNull();
      if (source === 'navigation') {
        const click = async (text: string) =>
          act(async () =>
            Array.from(document.querySelectorAll('button'))
              .find((el) => el.textContent === text)!
              .click(),
          );
        await click('Removed workspaces');
        expect(lookup).toHaveBeenCalledWith({}, expect.anything());
        await click('Project · a');
        expect(restore).not.toHaveBeenCalled();
        await click('Restore workspace');
        expect(restore).toHaveBeenCalledWith(
          { workspaceId: 'a' },
          expect.anything(),
        );
      } else {
        await act(async () =>
          notifyManagedWorkspaceRefresh(
            provider.storageKey,
            workspace.workspaceId,
          ),
        );
        expect(restore).not.toHaveBeenCalled();
      }
      expect(restored).toHaveBeenCalledWith(workspace.workspaceId);
      expect(group('a').textContent).toContain('Project');
    },
  );

  it('closes the removed list when restore availability drops and does not reopen it after recovery', async () => {
    const lookup = vi.fn().mockResolvedValue({
      data: [{ workspaceId: 'ws-old', displayName: 'Old' }],
    });
    const restoreWorkspace = vi.fn();
    Object.assign(provider.workspaceBinding!, {
      restoreWorkspace,
      listRemovedWorkspaces: lookup,
    });
    list.mockResolvedValue({
      supported: true,
      canRestoreWorkspace: true,
      data: [workspace],
    });
    await render();
    const clickButton = async (text: string) => {
      const button = Array.from(document.querySelectorAll('button')).find(
        (el) => el.textContent === text,
      );
      expect(button).toBeDefined();
      await act(async () => button!.click());
    };
    await clickButton('Removed workspaces');
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Old · ws-old',
      ),
    );

    list.mockRejectedValueOnce(new Error('Workspace list offline'));
    await render({ revision: 1 });
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Workspace list offline',
      ),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    list.mockResolvedValueOnce({
      supported: true,
      canRestoreWorkspace: true,
      data: [workspace],
    });
    await render({ revision: 2 });
    await vi.waitFor(() =>
      expect(
        Array.from(document.querySelectorAll('button')).some(
          (el) => el.textContent === 'Removed workspaces',
        ),
      ).toBe(true),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(restoreWorkspace).not.toHaveBeenCalled();

    await clickButton('Removed workspaces');
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')).not.toBeNull(),
    );
    await clickButton('Cancel');
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')).toBeNull(),
    );
  });

  it('explains shared storage instead of offering removal', async () => {
    provider.workspaceBinding!.removeWorkspace = vi.fn();
    Object.assign(provider.workspaceBinding!, {
      restoreWorkspace: vi.fn(),
      listRemovedWorkspaces: vi.fn().mockResolvedValue({ data: [] }),
    });
    list.mockResolvedValue({
      supported: true,
      canRestoreWorkspace: true,
      data: [
        { ...workspace, capabilities: { remove: true, sharedStorage: true } },
      ],
    });
    await render();
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (element) => element.textContent === 'Removed workspaces',
      ),
    ).toBe(true);
    await toggle();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(item('Workspace details')).toBeDefined();
    expect(item('Remove workspace')).toBeUndefined();
    expect(document.body.textContent).toContain('shared storage');
  });

  it('explains busy removal instead of offering it', async () => {
    provider.workspaceBinding!.removeWorkspace = vi.fn();
    list.mockResolvedValue({
      supported: true,
      data: [{ ...workspace, capabilities: { remove: false, blocked: true } }],
    });
    await render();
    await toggle();
    expect(item('Remove workspace')).toBeUndefined();
    expect(document.body.textContent).toContain(
      'Close open sessions and finish running work',
    );
  });

  it('returns focus to the removed list after a successful removal', async () => {
    Object.assign(provider.workspaceBinding!, {
      removeWorkspace: vi.fn(),
      restoreWorkspace: vi.fn(),
      listRemovedWorkspaces: vi.fn().mockResolvedValue({ data: [] }),
    });
    list.mockResolvedValue({
      supported: true,
      canRestoreWorkspace: true,
      data: [{ ...workspace, capabilities: { remove: true } }],
    });
    await render();
    await choose('Remove workspace');
    await act(async () => submit().click());
    const removed = Array.from(document.querySelectorAll('button')).find(
      (element) => element.textContent === 'Removed workspaces',
    );
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(removed);
    });
  });

  it('does not leave focus on the body when removal succeeds without restore support', async () => {
    provider.workspaceBinding!.removeWorkspace = vi.fn();
    list.mockResolvedValue({
      supported: true,
      data: [{ ...workspace, capabilities: { remove: true } }],
    });
    await render();
    await choose('Remove workspace');
    await act(async () => submit().click());
    await vi.waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  it('scopes expansion preferences to the provider even for the same workspace ID', async () => {
    await render({ active: false });
    await act(async () =>
      group('a').querySelector<HTMLButtonElement>('[aria-expanded]')!.click(),
    );
    expect(
      group('a')
        .querySelector('[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
    await render({ provider: { ...provider, storageKey: 'provider:b' } });
    expect(
      group('a')
        .querySelector('[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
  });
});
