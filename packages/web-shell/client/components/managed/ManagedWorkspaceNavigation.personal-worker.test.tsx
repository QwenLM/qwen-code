// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import {
  PersonalWorkerCatalogContext,
  PersonalWorkerCatalogProvider,
  type PersonalWorkerCatalogValue,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import {
  jsonResponse,
  makePersonalWorkspace,
  makeWorkerNode,
} from './compute-nodes/personal-worker-test-fixtures';
import {
  notifyManagedWorkspaceRefresh,
  notifyManagedWorkspaceRemoval,
} from './local-workspace-managed-import-state';
import { WorkerGatewayClientError } from './compute-nodes/worker-gateway-client';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import type { ManagedAgentProvider } from './managed-agent-provider';

const workspace = {
  workspaceId: 'a',
  displayName: 'Project',
  state: 'active',
  canCreateSession: true,
};

describe('Personal worker workspace navigation', () => {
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
      sessions: [],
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

  function group(id: string) {
    return container.querySelector<HTMLElement>(
      `[data-managed-workspace="${id}"]`,
    )!;
  }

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
          .querySelector(
            'button[aria-label="Worker workspace actions: Project"]',
          )!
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
        const manageWorkspace = vi.fn().mockResolvedValue(undefined);
        await render(
          {},
          {
            ...catalog,
            readWorkspaceGit,
            manageWorkspace,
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
        expect(document.body.textContent).toContain(
          'Renaming and removal are unavailable',
        );
        const labels = Array.from(
          document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).map((el) => el.textContent);
        expect(labels).not.toContain('Rename…');
        expect(labels).not.toContain('Remove workspace');
        expect(item('Diff · read-only').getAttribute('aria-disabled')).toBe(
          'true',
        );
        expect(manageWorkspace).not.toHaveBeenCalled();
        expect(document.body.textContent).not.toContain(
          'Failed to load changes',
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
      expect(menu().textContent).toContain('Failed to load changes');
      expect(menu().textContent).not.toContain('Git is not available');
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
      expect(document.body.textContent).toContain('Failed to load changes');
      expect(document.body.textContent).not.toContain('Git is not available');
      expect(document.body.textContent).not.toContain('0 changed files');
    });

    it('shows a retryable status failure without looping and recovers via manual Retry', async () => {
      const first = createDeferred<{ branch: string; changed: number }>();
      const second = createDeferred<{ branch: string; changed: number }>();
      const readWorkspaceGit = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      await render({}, { ...catalog, readWorkspaceGit });
      expect(readWorkspaceGit).toHaveBeenCalledTimes(1);
      await open();
      await act(async () => {
        first.reject(new WorkerGatewayClientError(500, 'internal', 'boom'));
      });
      const row = group(workspaceId);
      const menu = () => document.querySelector<HTMLElement>('[role="menu"]')!;
      expect(row.textContent).toContain('Failed to load changes');
      expect(row.textContent).not.toContain('Git is not available');
      expect(menu().textContent).toContain('Failed to load changes');
      expect(menu().textContent).not.toContain('Git is not available');
      expect(
        row.querySelector<HTMLButtonElement>('button[aria-label^="Diff"]')
          ?.disabled,
      ).toBe(false);
      await act(async () => {
        await new Promise((done) => setTimeout(done, 30));
      });
      expect(readWorkspaceGit).toHaveBeenCalledTimes(1);

      await act(async () => item('Try again').click());
      expect(readWorkspaceGit).toHaveBeenCalledTimes(2);
      expect(readWorkspaceGit).toHaveBeenLastCalledWith(
        workspaceId,
        'status',
        expect.any(AbortSignal),
      );
      await act(async () => second.resolve({ branch: 'release', changed: 4 }));
      expect(menu().textContent).toContain('release · 4 changed files');
      expect(row.textContent).toContain('release · 4 changed files');
      expect(menu().textContent).not.toContain('Try again');
    });

    it('keeps inline Diff working after a status failure', async () => {
      const readWorkspaceGit = vi
        .fn()
        .mockRejectedValueOnce(new Error('status offline'))
        .mockResolvedValueOnce({ branch: 'main', changed: 1, diff: '+line' });
      await render({}, { ...catalog, readWorkspaceGit });
      const row = group(workspaceId);
      expect(row.textContent).toContain('Failed to load changes');
      expect(row.textContent).not.toContain('Git is not available');
      await act(async () =>
        row
          .querySelector<HTMLButtonElement>('button[aria-label^="Diff"]')!
          .click(),
      );
      expect(readWorkspaceGit).toHaveBeenNthCalledWith(
        2,
        workspaceId,
        'diff',
        expect.any(AbortSignal),
      );
      expect(document.querySelector('[role="dialog"] pre')?.textContent).toBe(
        '+line',
      );
    });

    it('aborts an in-flight status retry when the node goes offline', async () => {
      const first = createDeferred<{ branch: string; changed: number }>();
      const retry = createDeferred<{ branch: string; changed: number }>();
      const readWorkspaceGit = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(retry.promise);
      await render({}, { ...catalog, readWorkspaceGit });
      await open();
      await act(async () => first.reject(new Error('busy')));
      await act(async () => item('Try again').click());
      expect(readWorkspaceGit).toHaveBeenCalledTimes(2);
      const retrySignal = readWorkspaceGit.mock.calls[1]![2] as AbortSignal;
      expect(retrySignal.aborted).toBe(false);

      await render(
        {},
        {
          ...catalog,
          readWorkspaceGit,
          getWorkspaceMeta: () => ({ ...meta, nodeState: 'OFFLINE' }),
        },
      );
      expect(retrySignal.aborted).toBe(true);
      await act(async () => retry.resolve({ branch: 'stale', changed: 5 }));
      expect(document.body.textContent).toContain(
        'Offline · Git is not available',
      );
      expect(document.body.textContent).not.toContain('stale');
    });

    it('hides Rename and Remove while the first status probe is still pending', async () => {
      const pending = createDeferred<{ branch: string; changed: number }>();
      const readWorkspaceGit = vi.fn().mockReturnValue(pending.promise);
      await render(
        {},
        { ...catalog, readWorkspaceGit, manageWorkspace: vi.fn() },
      );
      await open();
      const labels = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).map((el) => el.textContent);
      expect(labels).not.toContain('Rename…');
      expect(labels).not.toContain('Remove workspace');
      expect(document.body.textContent).not.toContain(
        'Renaming and removal are unavailable',
      );
      expect(document.body.textContent).toContain('Loading…');
    });

    it.each([
      [
        '409 workspace_git_unavailable',
        new WorkerGatewayClientError(
          409,
          'workspace_git_unavailable',
          'Git unavailable',
        ),
      ],
      ['plain Error', new Error('status conflict')],
    ])(
      'shows Rename and Remove after a non-501 status failure (%s)',
      async (_label, failure) => {
        const readWorkspaceGit = vi.fn().mockRejectedValue(failure);
        await render(
          {},
          { ...catalog, readWorkspaceGit, manageWorkspace: vi.fn() },
        );
        await act(async () => {
          await new Promise((done) => setTimeout(done, 0));
        });
        await open();
        await act(async () => {
          await new Promise((done) => setTimeout(done, 0));
        });
        const labels = Array.from(
          document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).map((el) => el.textContent);
        expect(labels).toContain('Rename…');
        expect(labels).toContain('Remove workspace');
        expect(document.body.textContent).not.toContain(
          'Renaming and removal are unavailable',
        );
      },
    );

    it('keeps Rename and Remove hidden on reopen until a post-501 probe succeeds', async () => {
      const refresh = createDeferred<{ branch: string; changed: number }>();
      const readWorkspaceGit = vi
        .fn()
        .mockRejectedValue(
          new WorkerGatewayClientError(501, 'unsupported', 'unsupported'),
        );
      await render(
        {},
        { ...catalog, readWorkspaceGit, manageWorkspace: vi.fn() },
      );
      await open();
      const menuItems = () =>
        Array.from(
          document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).map((el) => el.textContent);
      expect(menuItems()).not.toContain('Rename…');
      const menu = () => document.querySelector<HTMLElement>('[role="menu"]')!;
      await act(async () => {
        menu().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      readWorkspaceGit.mockReturnValueOnce(refresh.promise);
      const callsBeforeReopen = readWorkspaceGit.mock.calls.length;
      await open();
      expect(readWorkspaceGit.mock.calls.length).toBe(callsBeforeReopen + 1);
      expect(menuItems()).not.toContain('Rename…');
      expect(menuItems()).not.toContain('Remove workspace');
      await act(async () => refresh.resolve({ branch: 'main', changed: 1 }));
      expect(menuItems()).toContain('Rename…');
      expect(menuItems()).toContain('Remove workspace');
    });

    it('orders row buttons as New session, actions, then the Diff summary', async () => {
      await render(
        {},
        {
          ...catalog,
          readWorkspaceGit: vi
            .fn()
            .mockResolvedValue({ branch: 'main', changed: 0 }),
        },
      );
      const row = group(workspaceId);
      const newSession = row.querySelector('button[title="New session"]')!;
      const actions = row.querySelector(
        'button[aria-label="Worker workspace actions: Project"]',
      )!;
      const summary = row.querySelector('button[aria-label^="Diff"]')!;
      const buttons = Array.from(row.querySelectorAll('button'));
      expect(buttons.indexOf(newSession)).toBeLessThan(
        buttons.indexOf(actions),
      );
      expect(buttons.indexOf(actions)).toBeLessThan(buttons.indexOf(summary));
    });

    it('updates a historical session group label from catalog names without user interaction', async () => {
      const pendingList = createDeferred<{
        data: never[];
        supported: boolean;
      }>();
      list.mockReturnValueOnce(pendingList.promise);
      await render(
        {
          sessions: [
            {
              sessionId: 'historical',
              title: 'Historical',
              workspace: { workspaceId, cwdRelative: '.' },
              createdAt: 1,
              admittedAt: 1,
              updatedAt: 1,
              phase: 'completed',
              runtimeReady: true,
              runtimeState: 'ready',
              capabilities: { canSend: true, canCancel: false },
            },
          ],
        },
        {
          ...catalog,
          workspaces: [
            {
              workspaceId,
              nodeId: 'node',
              canonicalRoot: meta.canonicalRoot,
              displayName: 'Catalog Repo',
              isolationClass: 'workspace',
              virtualMountRoot: '/',
              aliasPath: '/',
              markerId: 'marker',
            },
          ],
        },
      );
      expect(group(workspaceId).textContent).toContain('Catalog Repo');
      expect(group(workspaceId).textContent).not.toContain(workspaceId);
    });

    it('shows a diff error and retries loading the patch on demand', async () => {
      const readWorkspaceGit = vi
        .fn()
        .mockResolvedValueOnce({ branch: 'main', changed: 1 })
        .mockRejectedValueOnce(
          new WorkerGatewayClientError(409, 'busy', 'too many changes'),
        )
        .mockResolvedValueOnce({
          branch: 'main',
          changed: 1,
          diff: '-old\n+new',
        });
      await render({}, { ...catalog, readWorkspaceGit });
      await act(async () =>
        group(workspaceId)
          .querySelector<HTMLButtonElement>('button[aria-label^="Diff"]')!
          .click(),
      );
      const dialog = () =>
        document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog().textContent).toContain('Failed to load changes');
      expect(dialog().textContent).not.toContain(
        'Git is not available for this workspace',
      );
      const retry = Array.from(
        dialog().querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent === 'Try again');
      expect(retry).toBeDefined();

      await act(async () => retry!.click());
      expect(readWorkspaceGit).toHaveBeenCalledTimes(3);
      expect(readWorkspaceGit).toHaveBeenLastCalledWith(
        workspaceId,
        'diff',
        expect.any(AbortSignal),
      );
      expect(dialog().querySelector('pre')?.textContent).toBe('-old\n+new');
      expect(dialog().textContent).not.toContain('Failed to load changes');
      expect(dialog().textContent).not.toContain('Try again');
    });

    it('drops the selected empty group on confirmed removal', async () => {
      const binding = makePersonalWorkspace({ workspaceId, markerId: 'm' });
      let removed = false;
      function Navigation() {
        const [selected, setSelected] = useState<string | undefined>(
          workspaceId,
        );
        return (
          <ManagedWorkspaceNavigation
            {...props}
            sessionId={undefined}
            workspaceId={selected}
            onClearWorkspace={() => setSelected(undefined)}
          />
        );
      }
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <PersonalWorkerCatalogProvider
              enabled
              managedProviderStorageKey={provider.storageKey}
              request={async (path) => {
                if (path.endsWith('/manage')) {
                  removed = true;
                  list.mockResolvedValue({ supported: true, data: [] });
                  return jsonResponse({ ok: true });
                }
                if (path.endsWith('/git'))
                  return jsonResponse({ branch: 'main', changed: 0 });
                if (path.endsWith('/workspaces'))
                  return jsonResponse({ workspaces: removed ? [] : [binding] });
                return jsonResponse({ nodes: [makeWorkerNode()] });
              }}
            >
              <Navigation />
            </PersonalWorkerCatalogProvider>
          </I18nProvider>,
        );
      });
      await open();
      await act(async () => item('Remove workspace').click());
      await act(async () => item('Remove workspace').click());
      expect(removed).toBe(true);
      expect(list).toHaveBeenCalledTimes(2);
      expect(group(workspaceId)).toBeNull();
    });

    it('drops the removed row even if reloading the managed list fails', async () => {
      const onWorkspaceRemoved = vi.fn();
      await render({ sessionId: undefined, onWorkspaceRemoved }, catalog);
      expect(group(workspaceId)).not.toBeNull();
      list.mockRejectedValueOnce(new Error('refresh failed'));
      await act(async () =>
        notifyManagedWorkspaceRemoval(provider.storageKey, workspaceId),
      );
      expect(onWorkspaceRemoved.mock.calls).toEqual([[workspaceId]]);
      expect(container.textContent).toContain('refresh failed');
      expect(group(workspaceId)).toBeNull();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(document.activeElement).toBe(
        container.querySelector('span.sr-only'),
      );
    });

    it('discards a workspace page that resolves after the removal', async () => {
      await render({ sessionId: undefined }, catalog);
      const pending = createDeferred<{
        data: (typeof workspace)[];
        supported: boolean;
      }>();
      list.mockReturnValueOnce(pending.promise);
      await act(async () => notifyManagedWorkspaceRefresh(provider.storageKey));
      expect(list).toHaveBeenCalledTimes(2);
      list.mockReturnValue(new Promise(() => {}));
      pending.resolve({ data: [workspace], supported: true });
      notifyManagedWorkspaceRemoval(provider.storageKey, workspaceId);
      await act(async () => {
        await Promise.resolve();
      });
      expect(group(workspaceId)).toBeNull();
      expect(list).toHaveBeenCalledTimes(3);
    });

    it('keeps session and unrelated selections on removal or pagination', async () => {
      const onClearWorkspace = vi.fn();
      await render({ workspaceId, onClearWorkspace }, catalog);
      const refresh = (removedId?: string) =>
        act(async () =>
          notifyManagedWorkspaceRemoval(provider.storageKey, removedId),
        );
      await refresh(workspaceId);
      await render({ sessionId: undefined }, catalog);
      list.mockResolvedValue({ supported: true, data: [], nextCursor: 'next' });
      await refresh();
      await refresh('pw_0000000000000000');
      expect(group(workspaceId)).not.toBeNull();
      expect(onClearWorkspace).not.toHaveBeenCalled();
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
        [workspaceId, { operation: 'remove' }, expect.any(AbortSignal)],
      ]);
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        'Failed to remove workspace',
      );
    });
  });
});
