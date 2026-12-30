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
import {
  WorkerGatewayClientError,
  type WorkerGatewayNode,
} from './compute-nodes/worker-gateway-client';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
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
    const trigger = group('b').querySelector<HTMLButtonElement>(
      '[aria-label="Git: Second"]',
    )!;
    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const items = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
    expect(items.map((el) => el.textContent)).toEqual(['Git']);
    await act(async () => items[0]!.click());
    expect(onOpenGit).toHaveBeenCalledWith(
      { workspaceId: 'b', cwdRelative: 'only-b' },
      trigger,
    );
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

  describe('empty personal worker workspace', () => {
    const workspaceId = 'pw_0123456789abcdef';
    const meta = {
      workspaceId,
      canonicalRoot: '/remote/project',
      nodeState: 'ONLINE' as const,
    };
    const worker = { ...workspace, workspaceId, defaultCwdRelative: 'src' };
    const catalog = { getWorkspaceMeta: () => meta };
    const item = (label: string) =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[role="menuitem"], [role="dialog"] button',
        ),
      ).find((el) => el.textContent === label)!;
    const open = async () =>
      act(async () => {
        group(workspaceId)
          .querySelector('button[aria-label="Workspace actions: Project"]')!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
          );
      });

    beforeEach(() => {
      list.mockResolvedValue({ supported: true, data: [worker] });
      props.sessions = [];
    });

    it('keeps creation, copies the root and loads Diff only on demand without local fallback', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const readWorkspaceGit = vi
        .fn()
        .mockResolvedValue({ branch: 'main', changed: 2, diff: '-foo\n+bar' });
      await render({ onOpenGit: vi.fn() }, { ...catalog, readWorkspaceGit });
      const row = group(workspaceId);
      expect(row.querySelector('button[title="Git"]')).toBeNull();
      await act(async () =>
        row
          .querySelector<HTMLButtonElement>('button[title="New session"]')!
          .click(),
      );
      expect(selectWorkspace).toHaveBeenCalledWith(workspaceId);
      expect(readWorkspaceGit).toHaveBeenCalledTimes(1);
      expect(row.textContent).toContain('main · 2 changed files');
      await open();
      expect(document.body.textContent).toContain('main · 2 changed files');
      vi.stubGlobal(
        'navigator',
        Object.create(navigator, { clipboard: { value: { writeText } } }),
      );
      try {
        await act(async () => item('Copy path').click());
        expect(writeText).toHaveBeenCalledWith(meta.canonicalRoot);
      } finally {
        vi.unstubAllGlobals();
      }
      await act(async () => item('Diff · read-only').click());
      expect(document.querySelector('[role="dialog"] pre')?.textContent).toBe(
        '-foo\n+bar',
      );
      expect(readWorkspaceGit.mock.calls).toEqual([
        [workspaceId, 'status', expect.any(AbortSignal)],
        [workspaceId, 'status', expect.any(AbortSignal)],
        [workspaceId, 'diff', expect.any(AbortSignal)],
      ]);
    });

    it('opens Diff from the row and discards results when the scope changes', async () => {
      const pending = createDeferred<{
        branch: string;
        changed: number;
        diff: string;
      }>();
      const readWorkspaceGit = vi
        .fn()
        .mockResolvedValueOnce({ branch: 'old', changed: 1 })
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue({ branch: 'new', changed: 3 });
      await render({}, { ...catalog, readWorkspaceGit, scopeKey: 'private-A' });
      const row = group(workspaceId);
      expect(row.outerHTML).not.toContain('private-A');
      await act(async () =>
        row
          .querySelector<HTMLButtonElement>('button[aria-label^="Diff"]')!
          .click(),
      );
      expect(readWorkspaceGit).toHaveBeenLastCalledWith(
        workspaceId,
        'diff',
        expect.any(AbortSignal),
      );
      await render({}, { ...catalog, readWorkspaceGit, scopeKey: 'private-B' });
      await act(async () =>
        pending.resolve({ branch: 'old', changed: 1, diff: 'old text' }),
      );
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(row.textContent).toContain('new · 3 changed files');
      expect(row.textContent).not.toContain('old');
    });

    it.each(['legacy binding', '501'])(
      'explains how to upgrade without removal for %s',
      async (reason) => {
        const readWorkspaceGit = vi
          .fn()
          .mockRejectedValue(
            new WorkerGatewayClientError(501, 'unsupported', 'unsupported'),
          );
        await render(
          {},
          {
            ...catalog,
            readWorkspaceGit,
            workspaces:
              reason === '501'
                ? []
                : [
                    {
                      workspaceId,
                      nodeId: 'node',
                      canonicalRoot: meta.canonicalRoot,
                      displayName: 'Project',
                      isolationClass: 'workspace',
                      virtualMountRoot: '/',
                      aliasPath: '/',
                      markerId: null,
                    },
                  ],
          },
        );
        await open();
        expect(readWorkspaceGit).toHaveBeenCalledTimes(
          reason === '501' ? 2 : 0,
        );
        expect(document.body.textContent).toContain(
          'Upgrade the Worker, then use Add workspace',
        );
        expect(document.body.textContent).toContain(
          'Do not remove this workspace',
        );
        expect(item('Diff · read-only').getAttribute('aria-disabled')).toBe(
          'true',
        );
      },
    );

    it('bounds concurrent reads and cancels queued reads when rows disappear', async () => {
      const pending = createDeferred<{ branch: string; changed: number }>();
      const readWorkspaceGit = vi.fn().mockReturnValue(pending.promise);
      list.mockResolvedValue({
        supported: true,
        data: Array.from({ length: 10 }, (_, index) => ({
          ...worker,
          workspaceId: `${index}`,
        })),
      });
      const scope = {
        readWorkspaceGit,
        getWorkspaceMeta: (id?: string) =>
          id ? { ...meta, workspaceId: id } : undefined,
      };
      await render({}, scope);
      expect(readWorkspaceGit).toHaveBeenCalledTimes(2);
      await render({ search: 'missing' }, scope);
      await act(async () => pending.resolve({ branch: 'stale', changed: 3 }));
      expect(readWorkspaceGit).toHaveBeenCalledTimes(2);
    });

    it('aborts pending reads and hides stale results when the node goes offline', async () => {
      const pending = createDeferred<{ branch: string; changed: number }>();
      const readWorkspaceGit = vi.fn().mockReturnValue(pending.promise);
      await render(
        { onSelectWorkspace: undefined },
        { ...catalog, readWorkspaceGit },
      );
      await open();
      const signal = readWorkspaceGit.mock.calls[0][2];
      await render(
        {},
        {
          readWorkspaceGit,
          getWorkspaceMeta: () => ({ ...meta, nodeState: 'OFFLINE' }),
        },
      );
      expect(signal.aborted).toBe(true);
      await act(async () => pending.resolve({ branch: 'stale', changed: 0 }));
      expect(document.body.textContent).toContain(
        'Offline · Git is not available',
      );
      expect(document.body.textContent).not.toContain('stale');
      expect(item('Diff · read-only').getAttribute('aria-disabled')).toBe(
        'true',
      );
      expect(document.body.textContent).toContain(
        'Renaming and removal are unavailable',
      );
      expect(readWorkspaceGit).toHaveBeenCalledTimes(1);
    });

    it('shares the pending status and refreshes failures and successes on reopen', async () => {
      const pending = createDeferred<{ branch: string; changed: number }>();
      const readWorkspaceGit = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce({ branch: 'first', changed: 2 })
        .mockResolvedValueOnce({ branch: 'second', changed: 4 });
      await render({}, { ...catalog, readWorkspaceGit });
      await open();
      expect(readWorkspaceGit).toHaveBeenCalledTimes(1);
      await act(async () => pending.reject(new Error('busy')));
      const menu = () => document.querySelector<HTMLElement>('[role="menu"]')!;
      expect(menu().textContent).toContain('Git is not available');
      for (const expected of [
        'first · 2 changed files',
        'second · 4 changed files',
      ]) {
        await act(async () => {
          menu().dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
          );
        });
        await open();
        expect(menu().textContent).toContain(expected);
        expect(group(workspaceId).textContent).toContain(expected);
      }
      expect(readWorkspaceGit).toHaveBeenCalledTimes(3);
    });

    it('never reports a clean working tree for a failed Git read', async () => {
      await render(
        {},
        {
          ...catalog,
          readWorkspaceGit: vi.fn().mockRejectedValue(new Error('unavailable')),
        },
      );
      await open();
      expect(document.body.textContent).toContain('Git is not available');
      expect(document.body.textContent).not.toContain('0 changed files');
    });

    it('requires explicit confirmation and keeps a rejected removal visible', async () => {
      const manageWorkspace = vi.fn().mockRejectedValue(new Error('busy'));
      await render({}, { ...catalog, manageWorkspace });
      await open();
      await act(async () => item('Remove workspace').click());
      expect(document.body.textContent).toContain(
        'Remote files and session history will not be deleted',
      );
      expect(document.body.textContent).toContain(
        'Adding the same directory again creates a new workspace',
      );
      await act(async () => item('Cancel').click());
      expect(manageWorkspace).not.toHaveBeenCalled();
      await open();
      await act(async () => item('Remove workspace').click());
      await act(async () => item('Remove workspace').click());
      expect(manageWorkspace.mock.calls).toEqual([
        [workspaceId, { operation: 'remove' }],
      ]);
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        'Failed to remove workspace',
      );
    });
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
    await act(async () =>
      group('a')
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Artifact library: Project"]',
        )!
        .click(),
    );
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
      group('a').querySelector('button[aria-label^="Artifact library: "]'),
    ).toBeNull();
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
    const preview = () =>
      group('a').querySelector<HTMLButtonElement>(
        'button[aria-label="PR quick preview: Project"]',
      );
    list.mockResolvedValue({ ...page, githubPrCiPreview: true });
    await render({
      provider: {
        ...provider,
        githubPrs: { ...githubPrs, preview: undefined },
      },
      onOpenGitHubPrs: open,
      onInvalidatePrPreview: invalidate,
    });
    expect(preview()).toBeNull();
    list.mockResolvedValue({ ...page, githubPrCiPreview: 1 });
    await render({ provider: { ...provider, githubPrs } });
    expect(preview()).toBeNull();
    list.mockResolvedValue({ ...page, githubPrCiPreview: true });
    await render({
      revision: 1,
      sessions: [session('one', 'a'), session('outside', 'unpaged')],
    });
    expect(
      group('unpaged').querySelector('button[aria-label^="PR quick preview:"]'),
    ).toBeNull();
    const remote = group('pw_0011223344556677');
    expect(
      remote.querySelector('[aria-label^="PR quick preview:"]'),
    ).toBeNull();
    expect(
      remote.querySelector('[aria-label^="Pull requests:"]'),
    ).not.toBeNull();
    await act(async () => preview()!.click());
    expect(open).toHaveBeenCalledWith('a', 'Project', 'src', preview());
    list.mockResolvedValue({ data: [], supported: true });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Load more Workspace"]')!
        .click(),
    );
    expect(preview()).toBeNull();
    expect(invalidate).toHaveBeenCalledOnce();
    expect(
      group('a').querySelector('button[aria-label="Pull requests: Project"]'),
    ).not.toBeNull();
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
    await act(async () =>
      group('a')
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Pull requests: Project"]',
        )!
        .click(),
    );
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
    await act(async () =>
      group('a')
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Pull requests: Project"]',
        )!
        .click(),
    );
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
      expect(
        group('a').querySelector(
          'button[aria-label="Artifact library: Project"]',
        ),
      ).toBeNull();
    },
  );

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
