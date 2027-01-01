// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  PersonalWorkerCatalogContext,
  type PersonalWorkerCatalogValue,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import { WorkerGatewayClientError } from './compute-nodes/worker-gateway-client';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

vi.mock('../MessageList', () => ({
  MessageList: () => <div data-testid="mock-message-list" />,
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef(() => <div data-testid="mock-chat-editor" />),
  };
});

const WORKER_WS_ID = 'pw_0123456789abcdef';
const WORKER_WS_ID_2 = 'pw_fedcba9876543210';

function makeWorkerCatalog(
  overrides: Partial<PersonalWorkerCatalogValue> = {},
): PersonalWorkerCatalogValue {
  return {
    active: true,
    supported: true,
    loading: false,
    error: null,
    nodes: [],
    workspaces: [],
    hasPersonalWorkerContext: true,
    getWorkspaceMeta: () => undefined,
    client: null,
    refresh: () => {},
    notifyWorkspaceBound: () => {},
    ...overrides,
  };
}

function makeProvider({
  sessions,
  workspaces,
  overrides = {},
}: {
  sessions: ManagedAgentSessionSummary[];
  workspaces: ManagedAgentWorkspace[];
  overrides?: Partial<ManagedAgentProvider>;
}): ManagedAgentProvider {
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const workspacesById = new Map(workspaces.map((w) => [w.workspaceId, w]));
  return {
    storageKey: 'conversation-changes-test',
    canCancel: false,
    workspaceBinding: {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        data: workspaces,
        defaultWorkspace: workspaces[0],
        supported: true,
      }),
      get: vi
        .fn()
        .mockImplementation(async (id: string) => workspacesById.get(id)),
      createEmpty: vi.fn(),
    },
    listSessions: vi.fn().mockResolvedValue({ sessions }),
    getSession: vi
      .fn()
      .mockImplementation(async (id: string) => byId.get(id) ?? sessions[0]),
    getTranscript: vi
      .fn()
      .mockImplementation(async (id: string) =>
        makeManagedSessionTranscript(id),
      ),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    ...overrides,
  };
}

describe('ManagedSessionsPage conversation Changes action', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;

  beforeEach(() => {
    stubMatchMedia(true);
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };

  async function renderPage({
    provider,
    sessionId,
    workspaceId,
    workerCatalog,
  }: {
    provider: ManagedAgentProvider;
    sessionId?: string;
    workspaceId?: string;
    workerCatalog?: PersonalWorkerCatalogValue;
  }) {
    const inner = (
      <ManagedGatewayContext.Provider value={true}>
        <ManagedSessionsPage
          sessionId={sessionId}
          workspaceId={workspaceId}
          managedAgentProvider={provider}
          onSelectSession={vi.fn()}
        />
      </ManagedGatewayContext.Provider>
    );
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            {workerCatalog ? (
              <PersonalWorkerCatalogContext.Provider value={workerCatalog}>
                {inner}
              </PersonalWorkerCatalogContext.Provider>
            ) : (
              inner
            )}
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await flush();
    });
  }

  it('opens the existing read-only workspace Git diff from the conversation header for a local Managed session and restores focus on Escape', async () => {
    const session = makeManagedSessionSummary('s-local', {
      title: 'Local task',
      workspace: { workspaceId: 'ws-alpha', cwdRelative: '.' },
    });
    const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
    const readWorkspaceGit = vi.fn().mockImplementation(async (req) => {
      if (req.operation === 'status') {
        return {
          operation: 'status',
          data: {
            v: 2,
            branch: 'main',
            detached: false,
            hasHead: true,
            hasUpstream: false,
            ahead: 0,
            behind: 0,
            stashCount: 0,
            operation: null,
            computedAt: 1,
            staged: 0,
            unstaged: 1,
            untracked: 0,
            conflicted: 0,
          },
        };
      }
      if (req.operation === 'diff') {
        return {
          operation: 'diff',
          data: {
            available: true,
            filesCount: 1,
            linesAdded: 3,
            linesRemoved: 1,
            hiddenCount: 0,
            files: [
              {
                path: 'src/app.ts',
                added: 3,
                removed: 1,
                isBinary: false,
                isUntracked: false,
                isDeleted: false,
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected op ${req.operation}`);
    });
    const provider = makeProvider({
      sessions: [session],
      workspaces: [
        {
          workspaceId: 'ws-alpha',
          displayName: 'Project Alpha',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
      ],
      overrides: {
        gitDiscovery: { capabilities, readWorkspaceGit },
      },
    });

    await renderPage({ provider, sessionId: 's-local' });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-changes-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('Changes');
    expect(trigger?.getAttribute('title')).toContain('Project Alpha');

    await act(async () => {
      trigger!.focus();
      trigger!.click();
      await flush();
    });

    const dialog = portal.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Project Alpha');
    expect(dialog?.textContent).toContain('main');
    expect(dialog?.textContent).toContain('src/app.ts');
    expect(readWorkspaceGit).toHaveBeenCalledWith(
      { sessionId: 's-local', operation: 'status' },
      expect.any(AbortSignal),
    );
    expect(readWorkspaceGit).toHaveBeenCalledWith(
      { sessionId: 's-local', operation: 'diff' },
      expect.any(AbortSignal),
    );

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(portal.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('shows a clear non-repository state when the local Managed workspace is outside Git', async () => {
    const session = makeManagedSessionSummary('s-nonrepo', {
      title: 'Plain folder task',
      workspace: { workspaceId: 'ws-plain', cwdRelative: '.' },
    });
    const readWorkspaceGit = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(
          409,
          'workspace_git_not_repository',
          'Not a git repo',
        ),
      );
    const provider = makeProvider({
      sessions: [session],
      workspaces: [
        {
          workspaceId: 'ws-plain',
          displayName: 'Scratch Folder',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
      ],
      overrides: {
        gitDiscovery: {
          capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
          readWorkspaceGit,
        },
      },
    });

    await renderPage({ provider, sessionId: 's-nonrepo' });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-changes-trigger"]',
    );
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.click();
      await flush();
    });

    const dialog = portal.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Scratch Folder');
    expect(dialog?.textContent).toContain(
      'This workspace is not a git repository.',
    );
    // 409 not-repository keeps the Changes entry reachable rather than revoking discovery.
    expect(
      container.querySelector('[data-testid="managed-changes-trigger"]'),
    ).not.toBeNull();
  });

  it('hides the Changes button when Managed Git is unsupported or denied', async () => {
    const session = makeManagedSessionSummary('s-denied', {
      title: 'Denied task',
      workspace: { workspaceId: 'ws-denied', cwdRelative: '.' },
    });
    const provider = makeProvider({
      sessions: [session],
      workspaces: [
        {
          workspaceId: 'ws-denied',
          displayName: 'Locked Repo',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
      ],
      overrides: {
        gitDiscovery: {
          capabilities: vi
            .fn()
            .mockRejectedValue(
              new JavaManagedAgentHttpError(403, 'forbidden', 'Denied'),
            ),
          readWorkspaceGit: vi.fn(),
        },
      },
    });

    await renderPage({ provider, sessionId: 's-denied' });
    expect(
      container.querySelector('[data-testid="managed-changes-trigger"]'),
    ).toBeNull();
  });

  it('opens the Personal Worker read-only diff from the conversation without Managed Git discovery probes, and follows workspace switches', async () => {
    const workerSessionA = makeManagedSessionSummary('s-worker-a', {
      title: 'Worker A task',
      workspace: { workspaceId: WORKER_WS_ID, cwdRelative: '.' },
    });
    const workerSessionB = makeManagedSessionSummary('s-worker-b', {
      title: 'Worker B task',
      workspace: { workspaceId: WORKER_WS_ID_2, cwdRelative: '.' },
    });
    const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
    const readWorkerGit = vi.fn().mockImplementation(async (wsId: string) => {
      if (wsId === WORKER_WS_ID) {
        return {
          branch: 'feat/alpha',
          changed: 1,
          diff: 'diff --git a/alpha.ts b/alpha.ts\n+export const alpha = 1;',
        };
      }
      return {
        branch: 'feat/beta',
        changed: 2,
        diff: 'diff --git a/beta.ts b/beta.ts\n+export const beta = 2;',
      };
    });
    const workerCatalog = makeWorkerCatalog({
      workspaces: [
        {
          workspaceId: WORKER_WS_ID,
          nodeId: 'node-1',
          canonicalRoot: '/remote/alpha',
          virtualMountRoot: '/personal/alpha',
          aliasPath: '/remote/alpha',
          displayName: 'Remote Alpha',
          isolationClass: 'session',
          markerId: 'marker-a',
        },
        {
          workspaceId: WORKER_WS_ID_2,
          nodeId: 'node-1',
          canonicalRoot: '/remote/beta',
          virtualMountRoot: '/personal/beta',
          aliasPath: '/remote/beta',
          displayName: 'Remote Beta',
          isolationClass: 'session',
          markerId: 'marker-b',
        },
      ],
      getWorkspaceMeta: (id) =>
        id === WORKER_WS_ID
          ? {
              workspaceId: WORKER_WS_ID,
              nodeId: 'node-1',
              nodeDisplayName: 'Mac Mini',
              nodeState: 'ONLINE',
              canonicalRoot: '/remote/alpha',
            }
          : id === WORKER_WS_ID_2
            ? {
                workspaceId: WORKER_WS_ID_2,
                nodeId: 'node-1',
                nodeDisplayName: 'Mac Mini',
                nodeState: 'ONLINE',
                canonicalRoot: '/remote/beta',
              }
            : undefined,
      readWorkspaceGit: readWorkerGit,
    });
    const provider = makeProvider({
      sessions: [workerSessionA, workerSessionB],
      workspaces: [
        {
          workspaceId: WORKER_WS_ID,
          displayName: 'Remote Alpha',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
        {
          workspaceId: WORKER_WS_ID_2,
          displayName: 'Remote Beta',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
      ],
      overrides: {
        gitDiscovery: { capabilities, readWorkspaceGit: vi.fn() },
      },
    });

    await renderPage({
      provider,
      sessionId: 's-worker-a',
      workerCatalog,
    });
    expect(capabilities).not.toHaveBeenCalled();

    const triggerA = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-changes-trigger"]',
    );
    expect(triggerA).not.toBeNull();
    await act(async () => {
      triggerA!.click();
      await flush();
    });

    const dialogA = portal.querySelector('[role="dialog"]');
    expect(dialogA?.textContent).toContain('Remote Alpha');
    expect(dialogA?.textContent).toContain('/remote/alpha');
    expect(dialogA?.textContent).toContain('feat/alpha');
    expect(dialogA?.textContent).toContain('+export const alpha = 1;');

    // Switching to another session closes the stale diff dialog immediately.
    await renderPage({
      provider,
      sessionId: 's-worker-b',
      workerCatalog,
    });
    expect(portal.querySelector('[role="dialog"]')).toBeNull();

    const triggerB = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-changes-trigger"]',
    );
    expect(triggerB).not.toBeNull();
    await act(async () => {
      triggerB!.click();
      await flush();
    });

    const dialogB = portal.querySelector('[role="dialog"]');
    expect(dialogB?.textContent).toContain('Remote Beta');
    expect(dialogB?.textContent).toContain('/remote/beta');
    expect(dialogB?.textContent).toContain('feat/beta');
    expect(dialogB?.textContent).toContain('+export const beta = 2;');
    expect(dialogB?.textContent).not.toContain('alpha');
  });

  it.each([
    {
      name: 'offline node',
      nodeState: 'OFFLINE' as const,
      markerId: 'marker-a',
      expectedText: 'Offline · Git is not available for this workspace',
    },
    {
      name: 'legacy binding',
      nodeState: 'ONLINE' as const,
      markerId: null,
      expectedText: 'Upgrade the Worker, then use Add workspace',
    },
  ])(
    'shows clear unavailable guidance for Personal Worker ($name) without sending a diff request',
    async ({ nodeState, markerId, expectedText }) => {
      const session = makeManagedSessionSummary('s-worker-unavail', {
        title: 'Worker task',
        workspace: { workspaceId: WORKER_WS_ID, cwdRelative: '.' },
      });
      const readWorkerGit = vi.fn();
      const workerCatalog = makeWorkerCatalog({
        workspaces: [
          {
            workspaceId: WORKER_WS_ID,
            nodeId: 'node-1',
            canonicalRoot: '/remote/offline',
            virtualMountRoot: '/personal/offline',
            aliasPath: '/remote/offline',
            displayName: 'Remote Offline',
            isolationClass: 'session',
            markerId,
          },
        ],
        getWorkspaceMeta: (id) =>
          id === WORKER_WS_ID
            ? {
                workspaceId: WORKER_WS_ID,
                nodeId: 'node-1',
                nodeDisplayName: 'Mac Mini',
                nodeState,
                canonicalRoot: '/remote/offline',
              }
            : undefined,
        readWorkspaceGit: readWorkerGit,
      });
      const provider = makeProvider({
        sessions: [session],
        workspaces: [
          {
            workspaceId: WORKER_WS_ID,
            displayName: 'Remote Offline',
            state: 'active',
            defaultCwdRelative: '.',
            canCreateSession: true,
          },
        ],
      });

      await renderPage({
        provider,
        sessionId: 's-worker-unavail',
        workerCatalog,
      });

      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="managed-changes-trigger"]',
      );
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.click();
        await flush();
      });

      expect(readWorkerGit).not.toHaveBeenCalled();
      expect(portal.querySelector('[role="dialog"]')?.textContent).toContain(
        expectedText,
      );
    },
  );

  it('supports retry and non-repository error reporting in the Personal Worker conversation diff dialog', async () => {
    const session = makeManagedSessionSummary('s-worker-err', {
      title: 'Worker retry task',
      workspace: { workspaceId: WORKER_WS_ID, cwdRelative: '.' },
    });
    let diffAttempts = 0;
    const readWorkerGit = vi
      .fn()
      .mockImplementation(async (_wsId: string, operation: string) => {
        if (operation === 'status') {
          return { branch: 'main', changed: 0 };
        }
        diffAttempts += 1;
        if (diffAttempts === 1) {
          throw new Error('transient timeout');
        }
        throw new WorkerGatewayClientError(
          409,
          'workspace_git_not_repository',
          'Not a git repo',
        );
      });
    const workerCatalog = makeWorkerCatalog({
      workspaces: [
        {
          workspaceId: WORKER_WS_ID,
          nodeId: 'node-1',
          canonicalRoot: '/remote/plain',
          virtualMountRoot: '/personal/plain',
          aliasPath: '/remote/plain',
          displayName: 'Remote Plain',
          isolationClass: 'session',
          markerId: 'marker-a',
        },
      ],
      getWorkspaceMeta: (id) =>
        id === WORKER_WS_ID
          ? {
              workspaceId: WORKER_WS_ID,
              nodeId: 'node-1',
              nodeDisplayName: 'Mac Mini',
              nodeState: 'ONLINE',
              canonicalRoot: '/remote/plain',
            }
          : undefined,
      readWorkspaceGit: readWorkerGit,
    });
    const provider = makeProvider({
      sessions: [session],
      workspaces: [
        {
          workspaceId: WORKER_WS_ID,
          displayName: 'Remote Plain',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
      ],
    });

    await renderPage({ provider, sessionId: 's-worker-err', workerCatalog });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="managed-changes-trigger"]',
        )!
        .click();
      await flush();
    });
    expect(portal.querySelector('[role="dialog"]')?.textContent).toContain(
      'Failed to load changes',
    );
    const retryButton = Array.from(
      portal.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent === 'Try again')!;
    await act(async () => {
      retryButton.click();
      await flush();
    });
    expect(diffAttempts).toBe(2);
    expect(portal.querySelector('[role="dialog"]')?.textContent).toContain(
      'This workspace is not a git repository.',
    );
  });

  it('tracks the selected workspace before a session is created and switches cleanly between local Managed and Personal Worker workspaces', async () => {
    const readManagedGit = vi.fn().mockImplementation(async (req) => {
      if (req.operation === 'status') {
        return {
          operation: 'status',
          data: {
            v: 2,
            branch: 'local-branch',
            detached: false,
            hasHead: true,
            hasUpstream: false,
            ahead: 0,
            behind: 0,
            stashCount: 0,
            operation: null,
            computedAt: 1,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
          },
        };
      }
      return {
        operation: 'diff',
        data: {
          available: true,
          filesCount: 0,
          linesAdded: 0,
          linesRemoved: 0,
          hiddenCount: 0,
          files: [],
        },
      };
    });
    const readWorkerGit = vi.fn().mockResolvedValue({
      branch: 'worker-branch',
      changed: 1,
      diff: '+worker change',
    });
    const workerCatalog = makeWorkerCatalog({
      workspaces: [
        {
          workspaceId: WORKER_WS_ID,
          nodeId: 'node-1',
          canonicalRoot: '/remote/proj',
          virtualMountRoot: '/personal/proj',
          aliasPath: '/remote/proj',
          displayName: 'Worker Project',
          isolationClass: 'session',
          markerId: 'marker-1',
        },
      ],
      getWorkspaceMeta: (id) =>
        id === WORKER_WS_ID
          ? {
              workspaceId: WORKER_WS_ID,
              nodeId: 'node-1',
              nodeDisplayName: 'Remote Box',
              nodeState: 'ONLINE',
              canonicalRoot: '/remote/proj',
            }
          : undefined,
      readWorkspaceGit: readWorkerGit,
    });
    const provider = makeProvider({
      sessions: [],
      workspaces: [
        {
          workspaceId: 'ws-local',
          displayName: 'Local Project',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
        {
          workspaceId: WORKER_WS_ID,
          displayName: 'Worker Project',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
      ],
      overrides: {
        gitDiscovery: {
          capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
          readWorkspaceGit: readManagedGit,
        },
      },
    });

    await renderPage({
      provider,
      sessionId: undefined,
      workspaceId: 'ws-local',
      workerCatalog,
    });
    const localTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-changes-trigger"]',
    );
    expect(localTrigger).not.toBeNull();
    await act(async () => {
      localTrigger!.click();
      await flush();
    });
    expect(portal.querySelector('[role="dialog"]')?.textContent).toContain(
      'Local Project',
    );
    expect(portal.querySelector('[role="dialog"]')?.textContent).toContain(
      'local-branch',
    );

    // Switch to Personal Worker workspace -> old dialog closes, new target opens Worker diff.
    await renderPage({
      provider,
      sessionId: undefined,
      workspaceId: WORKER_WS_ID,
      workerCatalog,
    });
    expect(portal.querySelector('[role="dialog"]')).toBeNull();

    const workerTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-changes-trigger"]',
    );
    expect(workerTrigger).not.toBeNull();
    await act(async () => {
      workerTrigger!.click();
      await flush();
    });
    const workerDialog = portal.querySelector('[role="dialog"]');
    expect(workerDialog?.textContent).toContain('Worker Project');
    expect(workerDialog?.textContent).toContain('worker-branch');
    expect(workerDialog?.textContent).toContain('+worker change');
  });

  it('exposes Changes inside the Managed right panel add menu alongside other tools', async () => {
    const session = makeManagedSessionSummary('s-panel', {
      title: 'Panel task',
      workspace: { workspaceId: 'ws-panel', cwdRelative: '.' },
    });
    const readWorkspaceGit = vi.fn().mockResolvedValue({
      operation: 'status',
      data: {
        v: 2,
        branch: 'panel-branch',
        detached: false,
        hasHead: false,
        hasUpstream: false,
        ahead: 0,
        behind: 0,
        stashCount: 0,
        operation: null,
        computedAt: 1,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
      },
    });
    const provider = makeProvider({
      sessions: [session],
      workspaces: [
        {
          workspaceId: 'ws-panel',
          displayName: 'Panel Repo',
          state: 'active',
          defaultCwdRelative: '.',
          canCreateSession: true,
        },
      ],
      overrides: {
        gitDiscovery: {
          capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
          readWorkspaceGit,
        },
      },
    });

    await renderPage({ provider, sessionId: 's-panel' });

    const toggleRightPanel = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    )!;
    await act(async () => {
      toggleRightPanel.click();
      await flush();
    });

    // When no tab is open yet, the right panel empty-state actions expose Changes alongside Trajectory.
    const emptyChangesButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (b) =>
        b.textContent?.includes('Changes') &&
        b.textContent.includes('read-only'),
    );
    expect(emptyChangesButton).toBeTruthy();

    // Open a tab so the right panel header shows the Add panel menu, then open Changes from it.
    const trajectoryButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Trajectory'));
    expect(trajectoryButton).toBeTruthy();
    await act(async () => {
      trajectoryButton!.click();
      await flush();
    });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add panel"]',
    );
    expect(addButton).not.toBeNull();

    await act(async () => {
      addButton!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await flush();
    });

    const changesItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.trim() === 'Changes');
    expect(changesItem).toBeTruthy();

    await act(async () => {
      changesItem!.click();
      await flush();
    });

    const dialog = portal.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Panel Repo');
    expect(dialog?.textContent).toContain('panel-branch');
  });
});
