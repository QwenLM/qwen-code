// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { WorkspaceSelector } from '../WorkspaceSelector';
import { SessionSearchDialog } from '../sidebar/SessionSearchDialog';
import { SessionSortMenu } from '../sidebar/SessionSortMenu';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';
import type { ManagedSidebarSnapshot } from './managed-sidebar-bridge';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import {
  PersonalWorkerCatalogContext,
  PersonalWorkerCatalogProvider,
  type PersonalWorkerCatalogValue,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import {
  notifyPersonalWorkerCatalogRefresh,
  resolvePersonalWorkerWorkspaceMeta,
  subscribePersonalWorkerCatalogRefresh,
} from './compute-nodes/personal-worker-workspace-meta';
import { RemoteComputeNodesCard } from './compute-nodes/RemoteComputeNodesCard';
import {
  flushMicrotasks,
  jsonResponse,
  makePersonalWorkspace,
  makeWorkerNode,
  setInputValue,
} from './compute-nodes/personal-worker-test-fixtures';
import {
  createWorkerGatewayClient,
  type WorkerGatewayRequester,
} from './compute-nodes/worker-gateway-client';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from './managed-agent-provider';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeSessionSummary(
  sessionId: string,
  workspaceId?: string,
  cwdRelative = '.',
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    ...(workspaceId
      ? {
          workspace: {
            workspaceId,
            cwdRelative,
            state: 'ready',
            contextRevision: 1,
          },
        }
      : {}),
    createdAt: 1,
    admittedAt: 1,
    updatedAt: 1,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false, workspaceTurns: true },
  };
}

function makeProvider(
  workspaces: ManagedAgentWorkspace[],
  sessions: ManagedAgentSessionSummary[] = [],
  storageKey = 'provider:unified-worker-test',
): ManagedAgentProvider {
  return {
    storageKey,
    canCancel: true,
    workspaceBinding: {
      agentId: 'agent-1',
      list: vi.fn(async () => ({
        data: workspaces,
        supported: true,
        canCreateWorkspace: true,
      })),
      get: vi.fn(async (id: string) =>
        workspaces.find((w) => w.workspaceId === id),
      ),
      createEmpty: vi.fn(),
      createWorkspace: vi.fn(async ({ displayName }) => ({
        workspaceId: 'ws_created_local',
        displayName,
        state: 'active',
        canCreateSession: true,
      })),
    },
    listSessions: vi.fn(async () => ({ sessions })),
    getSession: vi.fn(
      async (id: string) =>
        sessions.find((s) => s.sessionId === id) ?? sessions[0]!,
    ),
    getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    async *subscribeEvents() {
      yield* [];
    },
  };
}

describe('Unified Local vs Remote Worker Workspace UX', () => {
  let host: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    host = document.createElement('div');
    portal = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(portal);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    portal.remove();
  });

  it('unambiguously badges identically named Local and Remote Worker workspaces in the sidebar and supports searching by node or remote path', async () => {
    const macNode = makeWorkerNode();
    const macRecord = makePersonalWorkspace();
    const localWs: ManagedAgentWorkspace = {
      workspaceId: 'ws_local_fastjson2',
      displayName: 'fastjson2',
      state: 'active',
      canCreateSession: true,
    };
    const remoteWs: ManagedAgentWorkspace = {
      workspaceId: macRecord.workspaceId,
      displayName: 'fastjson2',
      state: 'active',
      canCreateSession: true,
    };
    const provider = makeProvider([localWs, remoteWs]);

    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [macNode] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [macRecord] });
      }
      return jsonResponse({}, 404);
    });

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogProvider enabled request={request}>
              <ManagedWorkspaceNavigation
                provider={provider}
                clientId="c1"
                sessions={[
                  makeSessionSummary('s-local', localWs.workspaceId),
                  makeSessionSummary('s-mac', remoteWs.workspaceId),
                ]}
                active
                search=""
                revision={0}
                onSelectSession={vi.fn()}
              />
            </PersonalWorkerCatalogProvider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flushMicrotasks();

    const localGroup = host.querySelector(
      `[data-managed-workspace="${localWs.workspaceId}"]`,
    )!;
    const remoteGroup = host.querySelector(
      `[data-managed-workspace="${remoteWs.workspaceId}"]`,
    )!;

    expect(localGroup.getAttribute('data-workspace-execution')).toBe('local');
    expect(
      localGroup.querySelector(
        '[data-testid="remote-worker-workspace-folder-icon"]',
      ),
    ).toBeNull();
    expect(
      localGroup.querySelector(
        '[data-testid="managed-workspace-execution-badge"]',
      )?.textContent,
    ).toBe('This machine');

    expect(remoteGroup.getAttribute('data-workspace-execution')).toBe(
      'remote-worker',
    );
    expect(remoteGroup.getAttribute('data-worker-node-id')).toBe(
      'node-mac-128',
    );
    expect(
      remoteGroup.querySelector(
        '[data-testid="remote-worker-workspace-folder-icon"]',
      ),
    ).not.toBeNull();
    const remoteBadge = remoteGroup.querySelector(
      '[data-testid="managed-workspace-execution-badge"]',
    )!;
    expect(remoteBadge.textContent).toBe('MacBook Pro');
    expect(remoteBadge.getAttribute('title')).toContain(
      '/Users/wenshao/git/fastjson2',
    );

    // Search by remote node displayName filters to only the Mac workspace.
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogProvider enabled request={request}>
              <ManagedWorkspaceNavigation
                provider={provider}
                clientId="c1"
                sessions={[
                  makeSessionSummary('s-local', localWs.workspaceId),
                  makeSessionSummary('s-mac', remoteWs.workspaceId),
                ]}
                active
                search="MacBook"
                revision={0}
                onSelectSession={vi.fn()}
              />
            </PersonalWorkerCatalogProvider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flushMicrotasks();

    expect(
      host.querySelector(`[data-managed-workspace="${remoteWs.workspaceId}"]`),
    ).not.toBeNull();
    expect(
      host.querySelector(`[data-managed-workspace="${localWs.workspaceId}"]`),
    ).toBeNull();
  });

  it.each(['unified', 'standalone'])(
    'finds only the remote session by node or path in %s search',
    async (mode) => {
      const remote = makePersonalWorkspace();
      const sessions = [
        makeSessionSummary('remote', remote.workspaceId),
        makeSessionSummary('local', 'local-id'),
      ];
      const provider: ManagedAgentProvider = {
        ...makeProvider(
          [remote.workspaceId, 'local-id'].map((workspaceId) => ({
            workspaceId,
            displayName: remote.displayName,
            state: 'active',
            canCreateSession: true,
          })),
        ),
        titleSearch: true,
        listSessions: async ({ titleQuery }) => ({
          sessions: titleQuery ? [] : sessions,
        }),
      };
      const unified = mode === 'unified';
      const nav = document.createElement('aside');
      host.after(nav);
      const request: WorkerGatewayRequester = async (path) =>
        jsonResponse(
          path.includes('/nodes')
            ? { nodes: [makeWorkerNode()] }
            : { workspaces: [remote] },
        );
      function Search() {
        const [query, setQuery] = useState('');
        const [snapshot, setSnapshot] = useState<ManagedSidebarSnapshot>();
        return (
          <ManagedGatewayContext.Provider value={!unified}>
            <ManagedSessionsPage
              managedAgentProvider={provider}
              navigationTarget={unified ? nav : undefined}
              navigationActive
              navigationSearch={unified ? query : undefined}
              interactive
              onSidebarSnapshotChange={unified ? setSnapshot : undefined}
            />
            {unified && (
              <SessionSearchDialog
                client={undefined}
                initialSessions={[]}
                workspaces={[]}
                includeStandalone={false}
                organizationEnabled
                qualified
                catalogKey="v1"
                onClose={vi.fn()}
                onSelect={vi.fn()}
                restoreFocus={null}
                managedCandidates={snapshot?.searchCandidates}
                managedActive
                onQueryChange={setQuery}
              />
            )}
          </ManagedGatewayContext.Provider>
        );
      }
      try {
        await act(async () => {
          root.render(
            <WebShellPortalRootContext.Provider value={portal}>
              <I18nProvider language="en">
                <PersonalWorkerCatalogProvider enabled request={request}>
                  <Search />
                </PersonalWorkerCatalogProvider>
              </I18nProvider>
            </WebShellPortalRootContext.Provider>,
          );
        });
        if (!unified) {
          await act(async () =>
            host
              .querySelector<HTMLButtonElement>(
                '[aria-label="Search session titles"]',
              )!
              .click(),
          );
        }
        const attr = unified
          ? 'data-managed-search-option'
          : 'data-managed-session-id';
        for (const term of ['macbook', '/Users/wenshao/git']) {
          await act(async () =>
            setInputValue(portal.querySelector('input')!, term),
          );
          const options = [...portal.querySelectorAll(`[${attr}]`)];
          expect(options.map((el) => el.getAttribute(attr))).toEqual([
            'remote',
          ]);
          const labelBadge = options[0]!.querySelector<HTMLElement>(
            `span[title="${remote.displayName}"]`,
          );
          expect(labelBadge).not.toBeNull();
          expect(labelBadge?.textContent).toBe(remote.displayName);
          expect(options[0]!.textContent).not.toContain('MacBook Pro');
        }
      } finally {
        nav.remove();
      }
    },
  );

  it('degrades gracefully on 16-hex pw_ workspaces when gateway metadata fails, and adds zero badge clutter when no worker context exists', async () => {
    const localWs: ManagedAgentWorkspace = {
      workspaceId: 'ws_local_only',
      displayName: 'fastjson2',
      state: 'active',
      canCreateSession: true,
    };
    const remoteWs: ManagedAgentWorkspace = {
      workspaceId: 'pw_deadbeef00112233',
      displayName: 'fastjson2',
      state: 'active',
      canCreateSession: true,
    };

    const failingRequest = vi.fn<WorkerGatewayRequester>(async () =>
      jsonResponse({ error: 'temporarily unavailable' }, 503),
    );
    const mixedProvider = makeProvider(
      [localWs, remoteWs],
      [],
      'provider:degraded',
    );

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogProvider enabled request={failingRequest}>
              <ManagedWorkspaceNavigation
                provider={mixedProvider}
                clientId="c1"
                sessions={[]}
                active
                search=""
                revision={0}
                onSelectSession={vi.fn()}
              />
            </PersonalWorkerCatalogProvider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flushMicrotasks();

    expect(
      host
        .querySelector('[data-managed-workspace="pw_deadbeef00112233"]')
        ?.querySelector('[data-testid="managed-workspace-execution-badge"]')
        ?.textContent,
    ).toBe('Remote worker');
    expect(
      host
        .querySelector('[data-managed-workspace="ws_local_only"]')
        ?.querySelector('[data-testid="managed-workspace-execution-badge"]')
        ?.textContent,
    ).toBe('This machine');

    const localOnlyProvider = makeProvider(
      [localWs],
      [],
      'provider:no-workers',
    );
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogProvider enabled={false}>
              <ManagedWorkspaceNavigation
                provider={localOnlyProvider}
                clientId="c1"
                sessions={[]}
                active
                search=""
                revision={0}
                onSelectSession={vi.fn()}
              />
            </PersonalWorkerCatalogProvider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flushMicrotasks();

    expect(
      host.querySelector('[data-testid="managed-workspace-execution-badge"]'),
    ).toBeNull();
  });

  it.each([200, 503])(
    'keeps local creation reachable across node refresh after HTTP %i',
    async (initial) => {
      const provider = makeProvider([]);
      let finish!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      let refreshing = false;
      const request: WorkerGatewayRequester = async (path) => {
        if (!path.includes('/nodes')) return jsonResponse({ workspaces: [] });
        if (refreshing) return pending;
        return jsonResponse(
          initial === 200 ? { nodes: [makeWorkerNode()] } : {},
          initial,
        );
      };
      await act(async () => {
        root.render(
          <WebShellPortalRootContext.Provider value={portal}>
            <I18nProvider language="en">
              <PersonalWorkerCatalogProvider enabled request={request}>
                <WorkspaceBindingCreator
                  provider={provider}
                  clientId="c1"
                  interactive
                  workspaceCreationOpen
                  onCreated={vi.fn()}
                />
              </PersonalWorkerCatalogProvider>
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
      const click = (id: string) =>
        act(async () =>
          portal
            .querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!
            .click(),
        );
      await click('workspace-target-remote-worker');
      expect(portal.querySelector('#managed-new-workspace-name')).toBeNull();
      refreshing = true;
      await click('workspace-remote-nodes-refresh');
      if (initial === 503) {
        await click('workspace-target-local');
        expect(
          portal.querySelector('#managed-new-workspace-name'),
        ).not.toBeNull();
        await act(async () =>
          finish(jsonResponse({ nodes: [makeWorkerNode()] })),
        );
      } else {
        await act(async () => finish(jsonResponse({}, 404)));
        expect(
          portal.querySelector('[data-testid="workspace-target-local"]'),
        ).toBeNull();
      }
      expect(
        portal.querySelector('#managed-new-workspace-name'),
      ).not.toBeNull();
    },
  );

  it.each(['success', 'missing', 'denied', 'directory picker'])(
    'verifies remote workspace before selecting it (%s)',
    async (scenario) => {
      const createdRemoteRecord = makePersonalWorkspace();
      const localWs: ManagedAgentWorkspace = {
        workspaceId: 'ws_local_1',
        displayName: 'fastjson2',
        state: 'active',
        canCreateSession: true,
      };

      const request = vi.fn<WorkerGatewayRequester>(async (path, init) => {
        if (path.split('?')[0] === '/v1/personal-workers/nodes') {
          return jsonResponse({ nodes: [makeWorkerNode()] });
        }
        if (path === '/v1/personal-workers/probe-directory') {
          return jsonResponse({
            canonicalPath: createdRemoteRecord.canonicalRoot,
            exists: true,
            isDirectory: true,
            allowed: true,
          });
        }
        if (path === '/v1/personal-workers/workspaces')
          return init?.method === 'POST'
            ? jsonResponse(createdRemoteRecord, 201)
            : jsonResponse({ workspaces: [] });
        return jsonResponse({}, 404);
      });

      const baseProvider = makeProvider([localWs]);
      const provider: ManagedAgentProvider = {
        ...baseProvider,
        workspaceBinding: {
          ...baseProvider.workspaceBinding!,
          list: async () => ({
            supported: true,
            canCreateWorkspace: true,
            canImportLocalDirectory: true,
            defaultWorkspace: localWs,
            data: [localWs],
          }),
          directories: vi.fn().mockResolvedValue({
            root: '/tmp',
            directories: [],
            truncated: false,
          }),
          get: vi.fn(async (id: string) => {
            if (id === localWs.workspaceId) return localWs;
            if (scenario === 'missing')
              throw new JavaManagedAgentHttpError(
                404,
                'workspace_not_found',
                'gone',
              );
            return {
              ...localWs,
              workspaceId: id,
              canCreateSession: scenario !== 'denied',
            };
          }),
        },
      };
      const onWorkspaceCreated = vi.fn();
      const onSelectWorkspace = vi.fn();

      const renderCreator = (active: boolean) =>
        act(async () => {
          root.render(
            <WebShellPortalRootContext.Provider value={portal}>
              <I18nProvider language="en">
                <PersonalWorkerCatalogProvider
                  enabled
                  request={request}
                  managedProviderStorageKey={provider.storageKey}
                >
                  <WorkspaceBindingCreator
                    provider={provider}
                    clientId="c1"
                    interactive={active}
                    workspaceCreationOpen={active}
                    onCreated={vi.fn()}
                    onSelectWorkspace={onSelectWorkspace}
                    onWorkspaceCreated={onWorkspaceCreated}
                  />
                </PersonalWorkerCatalogProvider>
              </I18nProvider>
            </WebShellPortalRootContext.Provider>,
          );
        });

      const click = async (selector: string) => {
        const button = portal.querySelector<HTMLButtonElement>(selector)!;
        expect(button.disabled).toBe(false);
        await act(async () => button.click());
        await flushMicrotasks();
      };
      const chooseRemote = async () => {
        await click('[data-testid="workspace-target-remote-worker"]');
        await click('[data-testid="workspace-remote-continue-bind"]');
        expect(
          portal.querySelector('[data-testid="worker-workspace-bind-dialog"]'),
        ).not.toBeNull();
      };
      await renderCreator(true);
      await flushMicrotasks();
      if (scenario === 'success') {
        await chooseRemote();
        await renderCreator(false);
        await flushMicrotasks();
        expect(portal.querySelector('#worker-workspace-path')).toBeNull();
        await renderCreator(true);
        await flushMicrotasks();
      }
      if (scenario === 'directory picker') {
        await click('[data-testid="managed-workspace-choose-directory"]');
        expect(provider.workspaceBinding!.directories).toHaveBeenCalled();
      }
      await chooseRemote();
      await act(async () => {
        setInputValue(
          portal.querySelector<HTMLInputElement>('#worker-workspace-path')!,
          createdRemoteRecord.canonicalRoot,
        );
      });
      if (scenario === 'directory picker') {
        request.mockResolvedValueOnce(jsonResponse({ nodes: [] }));
        await act(async () => notifyPersonalWorkerCatalogRefresh());
        for (const selector of [
          '[data-testid="worker-directory-probe"]',
          'button[type="submit"]',
        ]) {
          expect(
            portal.querySelector<HTMLButtonElement>(selector)?.disabled,
          ).toBe(true);
        }
        await act(async () => notifyPersonalWorkerCatalogRefresh());
      }
      await click('[data-testid="worker-directory-probe"]');
      expect(
        portal.querySelector('[data-testid="directory-probe-result"]'),
      ).not.toBeNull();
      await click('button[type="submit"]');
      expect(request).toHaveBeenCalledWith(
        '/v1/personal-workers/probe-directory',
        expect.anything(),
      );
      expect(provider.workspaceBinding!.get).toHaveBeenCalledWith(
        createdRemoteRecord.workspaceId,
        expect.anything(),
      );
      if (scenario === 'missing' || scenario === 'denied') {
        expect(onWorkspaceCreated).not.toHaveBeenCalled();
        expect(onSelectWorkspace).not.toHaveBeenCalledWith(
          createdRemoteRecord.workspaceId,
        );
        expect(portal.querySelector('[role="alert"]')).not.toBeNull();
        expect(
          portal.querySelector<HTMLInputElement>('#worker-workspace-path')
            ?.value,
        ).toBe(createdRemoteRecord.canonicalRoot);
        expect(
          portal.querySelector<HTMLButtonElement>('button[type="submit"]')
            ?.disabled,
        ).toBe(false);
        return;
      }
      expect(onWorkspaceCreated).toHaveBeenCalledWith(
        createdRemoteRecord.workspaceId,
      );
      expect(onSelectWorkspace).toHaveBeenCalledWith(
        createdRemoteRecord.workspaceId,
      );
      expect(portal.querySelector('[role="dialog"]')).toBeNull();
    },
  );

  it('displays unmistakable Remote Worker vs Local badges in active Managed session headers (home and standalone layouts)', async () => {
    const macNode = makeWorkerNode();
    const macRecord = makePersonalWorkspace();
    const remoteSession = makeSessionSummary(
      'sess-remote',
      macRecord.workspaceId,
      'core',
    );
    const localSession = makeSessionSummary('sess-local', 'ws_local_1', '.');
    const provider = makeProvider(
      [
        {
          workspaceId: macRecord.workspaceId,
          displayName: 'fastjson2',
          state: 'active',
          canCreateSession: true,
        },
        {
          workspaceId: 'ws_local_1',
          displayName: 'fastjson2',
          state: 'active',
          canCreateSession: true,
        },
      ],
      [remoteSession, localSession],
      'provider:session-header',
    );

    const catalog: PersonalWorkerCatalogValue = {
      active: true,
      supported: true,
      loading: false,
      error: null,
      nodes: [macNode],
      workspaces: [macRecord],
      hasPersonalWorkerContext: true,
      getWorkspaceMeta: (id) =>
        resolvePersonalWorkerWorkspaceMeta(id, [macRecord], [macNode]),
      client: createWorkerGatewayClient({}),
      refresh: vi.fn(),
      notifyWorkspaceBound: vi.fn(),
    };

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogContext.Provider value={catalog}>
              <ManagedSessionsPage
                managedAgentProvider={provider}
                sessionId="sess-remote"
                hostSessionOnly
                onSelectSession={vi.fn()}
              />
            </PersonalWorkerCatalogContext.Provider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flushMicrotasks();

    expect(
      host.querySelector('[data-testid="chat-header-workspace-remote-icon"]'),
    ).not.toBeNull();
    const headerLocation = host.querySelector(
      '[data-testid="chat-header-location"]',
    )!;
    const remoteBadge = headerLocation.querySelector(
      '[data-testid="managed-session-workspace-badge"]',
    )!;
    expect(remoteBadge.tagName).toBe('BUTTON');
    expect(remoteBadge.getAttribute('data-workspace-execution')).toBe(
      'remote-worker',
    );
    expect(remoteBadge.textContent).toBe('MacBook Pro');
    expect(
      headerLocation.querySelector('[data-slot="badge"]')?.textContent,
    ).toBe('Completed');

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogContext.Provider value={catalog}>
              <ManagedSessionsPage
                managedAgentProvider={provider}
                sessionId="sess-local"
                hostSessionOnly
                onSelectSession={vi.fn()}
              />
            </PersonalWorkerCatalogContext.Provider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flushMicrotasks();

    expect(
      host.querySelector('[data-testid="chat-header-workspace-remote-icon"]'),
    ).toBeNull();
    const localBadge = host.querySelector(
      '[data-testid="managed-session-workspace-badge"]',
    )!;
    expect(localBadge.getAttribute('data-workspace-execution')).toBe('local');
    expect(localBadge.textContent).toBe('This machine');
    expect(localBadge.className).toContain('hidden sm:inline-flex');

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogContext.Provider value={catalog}>
              <ManagedSessionsPage
                managedAgentProvider={provider}
                sessionId="sess-remote"
                onSelectSession={vi.fn()}
              />
            </PersonalWorkerCatalogContext.Provider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flushMicrotasks();

    expect(host.querySelector('[data-managed-workspace-binding]')).toBeNull();
    const standaloneWorkspace = host.querySelector(
      '[data-testid="chat-header-workspace"]',
    )!;
    expect(standaloneWorkspace.getAttribute('data-workspace-execution')).toBe(
      'remote-worker',
    );
    expect(
      host.querySelector('[data-testid="chat-header-workspace-remote-icon"]'),
    ).not.toBeNull();
    const standaloneBadge = host.querySelector(
      '[data-testid="managed-session-workspace-badge"]',
    )!;
    expect(standaloneBadge.getAttribute('data-workspace-execution')).toBe(
      'remote-worker',
    );
    expect(standaloneBadge.textContent).toBe('MacBook Pro');
    expect(standaloneBadge.getAttribute('aria-label')).toContain('MacBook Pro');
  });

  it('renders execution badges with data-slot="execution-badge" in WorkspaceSelector and SessionSortSheet, and syncs RemoteComputeNodesCard mutations (C2, S6)', async () => {
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <div>
              <WorkspaceSelector
                workspaces={[
                  {
                    id: 'pw_e3690eef6ced117d',
                    cwd: 'pw_e3690eef6ced117d',
                    label: 'fastjson2',
                    primary: false,
                    trusted: true,
                    remoteWorker: true,
                    executionBadge: 'MacBook Pro',
                    tooltip:
                      'fastjson2 · Remote worker: MacBook Pro · /Users/wenshao/git/fastjson2',
                  },
                  {
                    id: 'ws_local',
                    cwd: '/root/git/fastjson2',
                    label: 'fastjson2',
                    primary: true,
                    trusted: true,
                    executionBadge: 'This machine',
                    tooltip: 'fastjson2 · This machine (Local)',
                  },
                ]}
                selectedWorkspaceCwd="pw_e3690eef6ced117d"
                onSelectWorkspace={vi.fn()}
                scratchSupported={false}
                existingFolderSupported={false}
                onCreateScratch={vi.fn()}
                onOpenExistingFolder={vi.fn()}
                alwaysVisible
                open
              />
              <SessionSortMenu
                value="updatedAt"
                onChange={vi.fn()}
                groupValue="workspace"
                onGroupChange={vi.fn()}
                groupEnabled
                touchFriendly
                workspaceValue="all"
                onWorkspaceChange={vi.fn()}
                workspaces={[]}
                managedWorkspaces={[
                  {
                    workspaceId: 'pw_e3690eef6ced117d',
                    label: 'fastjson2',
                    remoteWorker: true,
                    executionLabel: 'MacBook Pro',
                    title:
                      'fastjson2 · Remote worker: MacBook Pro · /Users/wenshao/git/fastjson2',
                  },
                  {
                    workspaceId: 'ws_local_fastjson2',
                    label: 'fastjson2',
                    executionLabel: 'This machine',
                    title: 'fastjson2 · This machine (Local)',
                  },
                ]}
                detailed={false}
                onDetailedChange={vi.fn()}
              />
            </div>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    const triggerBadge = host.querySelector(
      '[data-testid="workspace-selector-trigger-badge"]',
    );
    expect(triggerBadge?.textContent).toBe('MacBook Pro');
    expect(triggerBadge?.getAttribute('data-slot')).toBe('execution-badge');

    const radioItems = Array.from(
      portal.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    );
    const remoteItem = radioItems.find(
      (el) => el.getAttribute('data-workspace-execution') === 'remote-worker',
    );
    const localItem = radioItems.find(
      (el) => el.getAttribute('data-workspace-execution') === 'local',
    );
    expect(remoteItem?.textContent).toContain('MacBook Pro');
    expect(remoteItem?.getAttribute('title')).toContain(
      '/Users/wenshao/git/fastjson2',
    );
    expect(localItem?.textContent).toContain('This machine');

    const sortMenuButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Display options"]',
    )!;
    await act(async () => {
      sortMenuButton.click();
    });
    const sortSheet = document.body.querySelector<HTMLElement>(
      '[data-web-shell-session-sort-sheet]',
    )!;
    await act(async () => {
      sortSheet
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-session-sort-workspace-trigger]',
        )
        ?.click();
    });
    const sheetRadios = Array.from(
      sortSheet.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitemradio"]',
      ),
    );
    expect(
      sheetRadios.find(
        (el) => el.getAttribute('data-workspace-execution') === 'remote-worker',
      )?.textContent,
    ).toContain('MacBook Pro');
    expect(
      sheetRadios.find(
        (el) => el.getAttribute('data-workspace-execution') === 'local',
      )?.textContent,
    ).toContain('This machine');

    // S6: draining a node inside RemoteComputeNodesCard notifies catalog refresh listeners.
    const macNode = makeWorkerNode();
    const drainedNode = makeWorkerNode({ draining: true });
    const cardRequest: WorkerGatewayRequester = async (path, init) => {
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [macNode] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      if (
        path === `/v1/personal-workers/nodes/${macNode.nodeId}/drain` &&
        init?.method === 'POST'
      ) {
        return jsonResponse({ node: drainedNode });
      }
      return jsonResponse({}, 404);
    };
    const refreshSpy = vi.fn();
    const unsub = subscribePersonalWorkerCatalogRefresh(refreshSpy);
    try {
      await act(async () => {
        root.render(
          <WebShellPortalRootContext.Provider value={portal}>
            <I18nProvider language="en">
              <RemoteComputeNodesCard request={cardRequest} />
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
      await flushMicrotasks();

      const drainBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="worker-toggle-drain"]',
      )!;
      await act(async () => {
        drainBtn.click();
      });
      await flushMicrotasks();
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }
  });

  it.each([true, false])(
    'forwards navigation canCreateWorkspace=%s into the sidebar snapshot',
    async (flag) => {
      const ws = makePersonalWorkspace();
      const base = makeProvider([ws]);
      const provider: ManagedAgentProvider = {
        ...base,
        workspaceBinding: {
          ...base.workspaceBinding,
          list: vi.fn(async () => ({
            data: [ws],
            supported: true,
            canCreateWorkspace: flag,
          })),
        },
      };
      const request: WorkerGatewayRequester = async (path) =>
        jsonResponse(
          path.includes('/nodes') ? { nodes: [] } : { workspaces: [ws] },
        );
      const onSnapshot = vi.fn();
      const nav = document.createElement('aside');
      document.body.append(nav);
      try {
        await act(async () => {
          root.render(
            <WebShellPortalRootContext.Provider value={portal}>
              <I18nProvider language="en">
                <PersonalWorkerCatalogProvider enabled request={request}>
                  <ManagedGatewayContext.Provider value={false}>
                    <ManagedSessionsPage
                      managedAgentProvider={provider}
                      navigationTarget={nav}
                      navigationActive
                      interactive
                      onSidebarSnapshotChange={onSnapshot}
                    />
                  </ManagedGatewayContext.Provider>
                </PersonalWorkerCatalogProvider>
              </I18nProvider>
            </WebShellPortalRootContext.Provider>,
          );
          await flushMicrotasks();
          await flushMicrotasks();
        });
        const last = onSnapshot.mock.lastCall?.[0] as
          | ManagedSidebarSnapshot
          | undefined;
        expect(last?.canCreateWorkspace).toBe(flag);
      } finally {
        nav.remove();
      }
    },
  );
});
