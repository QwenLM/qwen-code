// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { I18nProvider, getTranslator } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { WorkspaceMenu } from '../sidebar/WorkspaceMenu';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import { LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_EN } from './local-workspace-managed-import-messages';
import * as importMessagesStub from './local-workspace-managed-import-messages.transcript-stub';
import {
  deterministicWorkspaceImportKey,
  readStoredManagedImportLinks,
  subscribeManagedWorkspaceRefresh,
} from './local-workspace-managed-import-state';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import {
  useLocalWorkspaceManagedImport,
  type LocalWorkspaceManagedImportController,
} from './useLocalWorkspaceManagedImport';
import { LocalWorkspaceManagedImportDialog } from './LocalWorkspaceManagedImportDialog';

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

function makeLocalWorkspace(
  overrides: Partial<DaemonWorkspaceCapability> & { cwd: string },
): DaemonWorkspaceCapability {
  return {
    id: `ws-${overrides.cwd}`,
    displayName: overrides.cwd.split('/').pop() || 'repo',
    trusted: true,
    ...overrides,
  } as DaemonWorkspaceCapability;
}

function makeManagedWorkspace(
  workspaceId: string,
  displayName: string,
): ManagedAgentWorkspace {
  return {
    workspaceId,
    displayName,
    state: 'active',
    canCreateSession: true,
    defaultCwdRelative: '.',
    canSelectDirectory: true,
  };
}

function ImportHarness({
  provider,
  repo,
  initialOpen = false,
  onSelectManagedWorkspace,
  onController,
}: {
  provider: ManagedAgentProvider;
  repo: DaemonWorkspaceCapability;
  initialOpen?: boolean;
  onSelectManagedWorkspace: (id: string) => void;
  onController?: (controller: LocalWorkspaceManagedImportController) => void;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [managedWorkspaces] = useState<readonly ManagedAgentWorkspace[]>([]);
  const localWorkspaces = [repo];
  const controller = useLocalWorkspaceManagedImport({
    managedAgentProvider: provider,
    managedWorkspaces,
    managedCatalogLoaded: true,
    localWorkspaces,
    onSelectManagedWorkspace,
  });
  onController?.(controller);
  return (
    <I18nProvider language="en">
      <LocalWorkspaceManagedImportDialog
        open={open}
        onOpenChange={setOpen}
        controller={controller}
        managedWorkspaces={managedWorkspaces}
      />
    </I18nProvider>
  );
}

describe('LocalWorkspaceManagedImport', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('imports a trusted local workspace once via localDirectoryImport and opens directly on repeat clicks', async () => {
    const createdWs = makeManagedWorkspace('mws-repo-a', 'repo-a');
    const createWorkspace = vi.fn(async () => createdWs);
    const list = vi.fn(async () => ({
      data: [],
      supported: true,
      canImportLocalDirectory: true,
    }));
    const listNodes = vi.fn(async () => ({
      supported: true,
      data: [{ nodeId: 'node-1', displayName: 'Local Node' }],
    }));
    const provider = {
      storageKey: 'test-managed-local-1',
      workspaceBinding: {
        agentId: 'qwen-code',
        list,
        get: vi.fn(async () => createdWs),
        createWorkspace,
        createEmpty: vi.fn(),
        registration: { listNodes },
      },
    } as unknown as ManagedAgentProvider;

    const repoA = makeLocalWorkspace({
      cwd: '/work/repo-a',
      displayName: 'Repo A',
    });
    const untrusted = makeLocalWorkspace({
      cwd: '/work/untrusted',
      trusted: false,
    });
    const onSelectManagedWorkspace = vi.fn();
    const refreshListener = vi.fn();
    const unsub = subscribeManagedWorkspaceRefresh(
      provider.storageKey,
      refreshListener,
    );

    const { result, rerender } = renderHook(
      ({ managedWorkspaces }: { managedWorkspaces: ManagedAgentWorkspace[] }) =>
        useLocalWorkspaceManagedImport({
          managedAgentProvider: provider,
          managedWorkspaces,
          managedCatalogLoaded: true,
          localWorkspaces: [repoA, untrusted],
          onSelectManagedWorkspace,
        }),
      { initialProps: { managedWorkspaces: [] as ManagedAgentWorkspace[] } },
    );

    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(listNodes).not.toHaveBeenCalled();
    expect(result.current.importableWorkspaces).toEqual([repoA]);
    expect(result.current.getActionState(repoA.cwd)).toBe('import');
    expect(result.current.getActionState(untrusted.cwd)).toBeUndefined();

    let firstResult;
    await act(async () => {
      firstResult = await result.current.openOrImportWorkspace(repoA);
    });
    expect(firstResult).toEqual({
      status: 'imported',
      workspaceId: 'mws-repo-a',
    });
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(createWorkspace).toHaveBeenCalledWith(
      { displayName: 'repo-a', localPath: '/work/repo-a' },
      expect.objectContaining({
        idempotencyKey: deterministicWorkspaceImportKey(
          '/work/repo-a',
          'local',
        ),
      }),
    );
    expect(refreshListener).toHaveBeenCalledTimes(1);
    expect(onSelectManagedWorkspace).toHaveBeenCalledWith('mws-repo-a');
    // Immediately shows 'open' even before ManagedWorkspaceNavigation finishes async catalog refresh
    expect(result.current.getActionState(repoA.cwd)).toBe('open');

    // Catalog now includes the imported workspace: state remains 'open'
    rerender({ managedWorkspaces: [createdWs] });
    expect(result.current.getActionState(repoA.cwd)).toBe('open');

    // Second click jumps directly without calling createWorkspace again
    let secondResult;
    await act(async () => {
      secondResult = await result.current.openOrImportWorkspace(repoA);
    });
    expect(secondResult).toEqual({
      status: 'reused',
      workspaceId: 'mws-repo-a',
    });
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(onSelectManagedWorkspace).toHaveBeenCalledTimes(2);
    unsub();
  });

  it('expires the session import fallback once the Managed catalog refreshes without the workspace', async () => {
    const createdWs = makeManagedWorkspace('mws-gone', 'gone');
    const provider = {
      storageKey: 'test-managed-local-gone',
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [],
          supported: true,
          canImportLocalDirectory: true,
        })),
        get: vi.fn(async () => createdWs),
        createWorkspace: vi.fn(async () => createdWs),
        createEmpty: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    const repo = makeLocalWorkspace({ cwd: '/work/gone' });
    const { result, rerender } = renderHook(
      ({ managedWorkspaces }: { managedWorkspaces: ManagedAgentWorkspace[] }) =>
        useLocalWorkspaceManagedImport({
          managedAgentProvider: provider,
          managedWorkspaces,
          managedCatalogLoaded: true,
          localWorkspaces: [repo],
          onSelectManagedWorkspace: vi.fn(),
        }),
      { initialProps: { managedWorkspaces: [] as ManagedAgentWorkspace[] } },
    );
    await waitFor(() => expect(result.current.enabled).toBe(true));
    await act(async () => {
      await result.current.openOrImportWorkspace(repo);
    });
    expect(result.current.getActionState(repo.cwd)).toBe('open');

    rerender({ managedWorkspaces: [makeManagedWorkspace('other', 'other')] });
    expect(result.current.getActionState(repo.cwd)).toBe('import');
  });

  it('uses check-directory + register + poll when an active registration runtime node admits the path', async () => {
    const registeredWs = makeManagedWorkspace('mws-reg-1', 'service-x');
    const checkDirectory = vi.fn(async () => ({
      nodeId: 'node-1',
      canonicalPath: '/srv/projects/service-x',
    }));
    const registerCreate = vi.fn(async () => ({
      type: 'workspace_create' as const,
      operationId: 'op-1',
      status: 'running' as const,
    }));
    const registerQuery = vi.fn(async () => ({
      type: 'workspace_create' as const,
      operationId: 'op-1',
      status: 'completed' as const,
      workspaceId: 'mws-reg-1',
    }));
    const get = vi.fn(async () => registeredWs);
    const provider = {
      storageKey: 'test-managed-reg-1',
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [],
          supported: true,
          canImportLocalDirectory: false,
        })),
        get,
        createEmpty: vi.fn(),
        registration: {
          listNodes: vi.fn(async () => ({
            supported: true,
            data: [{ nodeId: 'node-1', displayName: 'Local Node' }],
          })),
          checkDirectory,
          create: registerCreate,
          query: registerQuery,
        },
      },
    } as unknown as ManagedAgentProvider;

    const ws = makeLocalWorkspace({ cwd: '/work/alias-service' });
    const onSelectManagedWorkspace = vi.fn();

    const { result } = renderHook(() =>
      useLocalWorkspaceManagedImport({
        managedAgentProvider: provider,
        managedWorkspaces: [],
        managedCatalogLoaded: true,
        localWorkspaces: [ws],
        onSelectManagedWorkspace,
      }),
    );

    await waitFor(() => expect(result.current.enabled).toBe(true));

    await act(async () => {
      const outcome = await result.current.openOrImportWorkspace(ws);
      expect(outcome).toEqual({
        status: 'imported',
        workspaceId: 'mws-reg-1',
      });
    });

    expect(checkDirectory).toHaveBeenCalledWith(
      { nodeId: 'node-1', path: '/work/alias-service' },
      expect.any(Object),
    );
    expect(registerCreate).toHaveBeenCalledWith(
      {
        nodeId: 'node-1',
        path: '/srv/projects/service-x',
        displayName: 'service-x',
      },
      expect.objectContaining({
        idempotencyKey: deterministicWorkspaceImportKey(
          '/srv/projects/service-x',
          'register',
          'node-1',
        ),
      }),
    );
    expect(registerQuery).toHaveBeenCalledWith('op-1', expect.any(Object));
    expect(get).toHaveBeenCalledWith('mws-reg-1', expect.any(Object));
    expect(onSelectManagedWorkspace).toHaveBeenCalledWith('mws-reg-1');
  });

  it('degrades safely when provider capability probes return undefined', async () => {
    const provider = {
      storageKey: 'test-managed-undefined-1',
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn(),
        get: vi.fn(),
        createEmpty: vi.fn(),
        createWorkspace: vi.fn(),
        registration: {
          listNodes: vi.fn(),
        },
      },
    } as unknown as ManagedAgentProvider;
    const ws = makeLocalWorkspace({ cwd: '/work/repo-undefined' });

    const { result } = renderHook(() =>
      useLocalWorkspaceManagedImport({
        managedAgentProvider: provider,
        managedWorkspaces: [],
        managedCatalogLoaded: true,
        localWorkspaces: [ws],
        onSelectManagedWorkspace: vi.fn(),
      }),
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.enabled).toBe(false));
    expect(result.current.getActionState(ws.cwd)).toBeUndefined();
  });

  it('renders localized zh-CN import action in WorkspaceMenu', async () => {
    const repoA = makeLocalWorkspace({
      cwd: '/work/repo-a',
      displayName: 'Repo A',
    });
    const openInManaged = vi.fn();

    render(
      <I18nProvider language="zh-CN">
        <WorkspaceMenu
          workspace={repoA}
          actions={{ openInManaged, openInManagedState: 'import' }}
        />
      </I18nProvider>,
    );
    const trigger = screen.getByRole('button');
    act(() => {
      trigger.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const menuItem = await screen.findByTestId('workspace-menu-managed-import');
    expect(menuItem.textContent).toContain('导入为托管工作区');
    fireEvent.click(menuItem);
    expect(openInManaged).toHaveBeenCalledTimes(1);
  });

  it('handles batch workspace import and local asset executable confirmation guard in dialog', async () => {
    const repoA = makeLocalWorkspace({
      cwd: '/work/repo-a',
      displayName: 'Repo A',
    });
    const repoB = makeLocalWorkspace({
      cwd: '/work/repo-b',
      displayName: 'Repo B',
    });

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/managed/local-assets/sync')) {
          expect(init?.method).toBe('POST');
          const body = JSON.parse(String(init?.body)) as {
            confirmExecutable: boolean;
            mcpServers: Array<{ name: string; digest: string }>;
          };
          expect(body.confirmExecutable).toBe(true);
          expect(body.mcpServers).toEqual([
            { name: 'docs', digest: 'a'.repeat(64) },
          ]);
          return new Response(
            JSON.stringify({
              skills: { synced: ['review'], unchanged: [], conflicts: [] },
              mcpServers: {
                synced: [{ name: 'docs', serverId: 'docs', revision: 1 }],
                unchanged: [],
              },
              hooks: { synced: [], unchanged: [] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            v: 1,
            workspaceId: 'mws-1',
            skillTarget: 'worker-home',
            skills: [
              {
                name: 'review',
                dirName: 'review',
                description: 'Code review skill',
                digest: 'b'.repeat(64),
                risk: 'instruction',
                compatible: true,
                syncStatus: 'not_synced',
              },
            ],
            mcpServers: [
              {
                name: 'docs',
                serverId: 'docs',
                transport: 'stdio',
                summary: 'npx @example/docs',
                envKeys: ['TOKEN'],
                headerKeys: [],
                digest: 'a'.repeat(64),
                risk: 'executable',
                requiresConfirmation: true,
                compatible: true,
                syncStatus: 'not_synced',
              },
            ],
            hooks: [],
            workerRestartNote: 'Applies to newly started workers.',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const importWorkspaces = vi.fn(async () => ({
      imported: 2,
      reused: 0,
      failed: 0,
    }));
    const controller = {
      enabled: true,
      clientId: 'client-1',
      importableWorkspaces: [repoA, repoB],
      getActionState: () => 'import' as const,
      getImportedWorkspaceId: () => undefined,
      getError: () => undefined,
      openOrImportWorkspace: vi.fn(async () => ({
        status: 'imported' as const,
        workspaceId: 'mws-1',
      })),
      importWorkspaces,
    };

    render(
      <I18nProvider language="en">
        <LocalWorkspaceManagedImportDialog
          open={true}
          onOpenChange={vi.fn()}
          controller={controller}
          managedWorkspaces={[
            makeManagedWorkspace('mws-1', 'Repo A'),
            makeManagedWorkspace('mws-2', 'Repo B'),
          ]}
          selectedManagedWorkspaceId="mws-1"
          daemonBaseUrl="http://127.0.0.1:4170"
          daemonToken="tok-1"
        />
      </I18nProvider>,
    );

    // Batch workspace selection & submit
    fireEvent.click(screen.getByText('Select all unimported'));
    fireEvent.click(screen.getByTestId('managed-import-batch-submit'));
    await waitFor(() =>
      expect(importWorkspaces).toHaveBeenCalledWith([repoA, repoB]),
    );

    // Switch to Local Assets tab
    const assetsTab = screen.getByTestId('managed-import-tab-assets');
    fireEvent.mouseDown(assetsTab, { button: 0, ctrlKey: false });
    fireEvent.pointerDown(assetsTab, { button: 0, ctrlKey: false });
    fireEvent.click(assetsTab);

    await waitFor(() => expect(screen.getByText('docs')).toBeTruthy());

    // Changing the target Managed workspace dropdown must stick instead of snapping back to selectedManagedWorkspaceId
    const wsSelect = screen.getByLabelText(
      'Target Managed workspace',
    ) as HTMLSelectElement;
    fireEvent.change(wsSelect, { target: { value: 'mws-2' } });
    expect(wsSelect.value).toBe('mws-2');
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes('workspaceId=mws-2'),
        ),
      ).toBe(true),
    );

    // Selecting an executable MCP server requires confirmation checkbox before enabling Sync
    fireEvent.click(screen.getByText('review'));
    fireEvent.click(screen.getByText('docs'));
    const syncBtn = screen.getByTestId(
      'managed-assets-sync-submit',
    ) as HTMLButtonElement;
    expect(syncBtn.disabled).toBe(true);

    const confirmBox = screen
      .getByTestId('managed-assets-confirm-executable')
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(confirmBox);
    expect(syncBtn.disabled).toBe(false);

    fireEvent.click(syncBtn);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes('/managed/local-assets/sync'),
        ),
      ).toBe(true),
    );
  });

  it('offers restoring a removed workspace before local import and finishes the import flow on Restore', async () => {
    const removedSummary = { workspaceId: 'mws-old', displayName: 'Old Repo' };
    const restoredWs = makeManagedWorkspace('mws-old', 'Old Repo');
    const createWorkspace = vi.fn(async () =>
      makeManagedWorkspace('mws-new', 'New'),
    );
    const listRemovedWorkspaces = vi
      .fn()
      .mockResolvedValue({ data: [removedSummary] });
    const restoreWorkspace = vi.fn(async () => restoredWs);
    const provider = {
      storageKey: 'test-managed-restore-exact',
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [],
          supported: true,
          canImportLocalDirectory: true,
          canRestoreWorkspace: true,
        })),
        get: vi.fn(async () => restoredWs),
        createWorkspace,
        listRemovedWorkspaces,
        restoreWorkspace,
        createEmpty: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    const repo = makeLocalWorkspace({
      cwd: '/work/repo-removed',
      displayName: 'Repo Removed',
    });
    const onSelectManagedWorkspace = vi.fn();
    let latest: LocalWorkspaceManagedImportController | undefined;

    render(
      <ImportHarness
        provider={provider}
        repo={repo}
        initialOpen
        onSelectManagedWorkspace={onSelectManagedWorkspace}
        onController={(controller) => {
          latest = controller;
        }}
      />,
    );
    await waitFor(() => expect(latest?.enabled).toBe(true));
    fireEvent.click(
      (
        await screen.findAllByRole<HTMLButtonElement>('button', {
          name: 'Import',
        })
      )[0]!,
    );

    const restoreButton = await screen.findByRole('button', {
      name: 'Restore workspace',
    });
    expect(screen.getByRole('dialog').textContent).toContain(
      'Old Repo · mws-old',
    );
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(restoreWorkspace).not.toHaveBeenCalled();

    fireEvent.click(restoreButton);
    await waitFor(() =>
      expect(onSelectManagedWorkspace).toHaveBeenCalledWith('mws-old'),
    );
    expect(restoreWorkspace).toHaveBeenCalledWith(
      { workspaceId: 'mws-old', localPath: '/work/repo-removed' },
      expect.objectContaining({ clientId: expect.any(String) }),
    );
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(
      readStoredManagedImportLinks(provider.storageKey)['/work/repo-removed']
        ?.workspaceId,
    ).toBe('mws-old');
    await waitFor(() => expect(latest!.getActionState(repo.cwd)).toBe('open'));
    expect(latest!.getError(repo.cwd)).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('cancelling the restore prompt neither creates nor restores and allows importing again', async () => {
    const oldSummary = { workspaceId: 'mws-cancel-old', displayName: 'Old' };
    const createdWs = makeManagedWorkspace('mws-fresh', 'repo-cancel');
    const createWorkspace = vi.fn(async () => createdWs);
    const listRemovedWorkspaces = vi
      .fn()
      .mockResolvedValueOnce({ data: [oldSummary] })
      .mockResolvedValueOnce({
        data: [{ workspaceId: 'other-removed', displayName: 'Other' }],
      })
      .mockResolvedValue({ data: [] });
    const restoreWorkspace = vi.fn();
    const provider = {
      storageKey: 'test-managed-restore-cancel',
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [],
          supported: true,
          canImportLocalDirectory: true,
          canRestoreWorkspace: true,
        })),
        get: vi.fn(async () => createdWs),
        createWorkspace,
        listRemovedWorkspaces,
        restoreWorkspace,
        createEmpty: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    const repo = makeLocalWorkspace({
      cwd: '/work/repo-cancel',
      displayName: 'repo-cancel',
    });
    const onSelectManagedWorkspace = vi.fn();
    let latest: LocalWorkspaceManagedImportController | undefined;

    render(
      <ImportHarness
        provider={provider}
        repo={repo}
        onSelectManagedWorkspace={onSelectManagedWorkspace}
        onController={(controller) => {
          latest = controller;
        }}
      />,
    );
    await waitFor(() => expect(latest?.enabled).toBe(true));
    await act(async () => {
      await latest!.openOrImportWorkspace(repo);
    });

    await screen.findByRole('button', { name: 'Restore workspace' });
    expect(latest!.getActionState(repo.cwd)).toBe('importing');
    const other = makeLocalWorkspace({ cwd: '/work/other' });
    await act(async () => {
      expect(await latest!.openOrImportWorkspace(repo)).toMatchObject({
        status: 'failed',
      });
      expect(listRemovedWorkspaces).toHaveBeenCalledTimes(1);
      expect(await latest!.openOrImportWorkspace(other)).toMatchObject({
        status: 'failed',
      });
    });
    const prompt = screen.getByRole('dialog');
    expect(prompt.textContent).toContain('mws-cancel-old');
    expect(prompt.textContent).not.toContain('other-removed');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(restoreWorkspace).not.toHaveBeenCalled();
    expect(onSelectManagedWorkspace).not.toHaveBeenCalled();
    expect(latest!.getError(repo.cwd)).toBeUndefined();
    expect(latest!.getActionState(repo.cwd)).toBe('import');

    // User can immediately import again once not removed anymore (sidebar path).
    await act(async () => {
      const outcome = await latest!.openOrImportWorkspace(repo);
      expect(outcome).toEqual({
        status: 'imported',
        workspaceId: 'mws-fresh',
      });
    });
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(onSelectManagedWorkspace).toHaveBeenCalledWith('mws-fresh');
    expect(restoreWorkspace).not.toHaveBeenCalled();
    await act(async () => {
      expect(await latest!.openOrImportWorkspace(other)).toMatchObject({
        status: 'imported',
      });
    });
  });

  it('retries createWorkspace after storage-removed restore instead of linking the child path to the parent workspace', async () => {
    const parent = { workspaceId: 'mws-parent', displayName: 'Parent Dir' };
    const restoredParent = makeManagedWorkspace('mws-parent', 'Parent Dir');
    const createdChild = makeManagedWorkspace('mws-child', 'child');
    const createWorkspace = vi
      .fn()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          409,
          'workspace_storage_removed',
          'Parent storage was removed',
          undefined,
          undefined,
          'mws-parent',
        ),
      )
      .mockResolvedValueOnce(createdChild);
    const listRemovedWorkspaces = vi
      .fn()
      .mockImplementation(async (req: { localPath?: string }) =>
        req.localPath ? { data: [] } : { data: [parent] },
      );
    const restoreWorkspace = vi.fn(async () => restoredParent);
    const provider = {
      storageKey: 'test-managed-restore-storage-409',
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [],
          supported: true,
          canImportLocalDirectory: true,
          canRestoreWorkspace: true,
        })),
        get: vi.fn(async () => restoredParent),
        createWorkspace,
        listRemovedWorkspaces,
        restoreWorkspace,
        createEmpty: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    const repo = makeLocalWorkspace({
      cwd: '/work/parent/child',
      displayName: 'child',
    });
    const onSelectManagedWorkspace = vi.fn();
    let latest: LocalWorkspaceManagedImportController | undefined;

    render(
      <ImportHarness
        provider={provider}
        repo={repo}
        onSelectManagedWorkspace={onSelectManagedWorkspace}
        onController={(controller) => {
          latest = controller;
        }}
      />,
    );
    await waitFor(() => expect(latest?.enabled).toBe(true));
    await act(async () => {
      const outcome = await latest!.openOrImportWorkspace(repo);
      expect(outcome).toEqual({ status: 'restore-pending' });
    });
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    const restoreButton = await screen.findByRole('button', {
      name: 'Restore workspace',
    });
    expect(screen.getByRole('dialog').textContent).toContain(
      'Parent Dir · mws-parent',
    );
    fireEvent.click(restoreButton);
    await waitFor(() =>
      expect(onSelectManagedWorkspace).toHaveBeenCalledWith('mws-child'),
    );
    expect(restoreWorkspace).toHaveBeenCalledWith(
      { workspaceId: 'mws-parent' },
      expect.anything(),
    );
    expect(createWorkspace).toHaveBeenCalledTimes(2);
    expect(createWorkspace).toHaveBeenLastCalledWith(
      { displayName: expect.any(String), localPath: '/work/parent/child' },
      expect.objectContaining({ clientId: expect.any(String) }),
    );
    expect(
      readStoredManagedImportLinks(provider.storageKey)['/work/parent/child']
        ?.workspaceId,
    ).toBe('mws-child');
    await waitFor(() => expect(latest!.getActionState(repo.cwd)).toBe('open'));
    expect(latest!.getError(repo.cwd)).toBeUndefined();
  });

  it('skips restore prompts when canRestoreWorkspace capability is false', async () => {
    const createdWs = makeManagedWorkspace('mws-fresh-cap', 'repo-nocap');
    const createWorkspace = vi.fn(async () => createdWs);
    const listRemovedWorkspaces = vi.fn().mockResolvedValue({
      data: [{ workspaceId: 'mws-hidden', displayName: 'Old' }],
    });
    const restoreWorkspace = vi.fn();
    const provider = {
      storageKey: 'test-managed-restore-cap-off',
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [],
          supported: true,
          canImportLocalDirectory: true,
          canRestoreWorkspace: false,
        })),
        get: vi.fn(async () => createdWs),
        createWorkspace,
        listRemovedWorkspaces,
        restoreWorkspace,
        createEmpty: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    const repo = makeLocalWorkspace({
      cwd: '/work/repo-nocap',
      displayName: 'repo-nocap',
    });
    let latest: LocalWorkspaceManagedImportController | undefined;

    render(
      <ImportHarness
        provider={provider}
        repo={repo}
        onSelectManagedWorkspace={vi.fn()}
        onController={(controller) => {
          latest = controller;
        }}
      />,
    );
    await waitFor(() => expect(latest?.enabled).toBe(true));
    await act(async () => {
      const outcome = await latest!.openOrImportWorkspace(repo);
      expect(outcome).toEqual({
        status: 'imported',
        workspaceId: 'mws-fresh-cap',
      });
    });
    expect(listRemovedWorkspaces).not.toHaveBeenCalled();
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(latest!.restorePrompt).toBeUndefined();
  });

  it('refreshes the restored parent even if the child import retry fails', async () => {
    const parent = { workspaceId: 'mws-parent2', displayName: 'Parent Dir' };
    const restoredParent = makeManagedWorkspace('mws-parent2', 'Parent Dir');
    const conflict = () =>
      new JavaManagedAgentHttpError(
        409,
        'workspace_storage_removed',
        'Parent storage still removed',
        undefined,
        undefined,
        'mws-parent2',
      );
    let rejectRetry!: (error: Error) => void;
    const createWorkspace = vi
      .fn()
      .mockRejectedValueOnce(conflict())
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentWorkspace>(
            (_, reject) => (rejectRetry = reject),
          ),
      );
    const listRemovedWorkspaces = vi
      .fn()
      .mockImplementation(async (req: { localPath?: string }) =>
        req.localPath ? { data: [] } : { data: [parent] },
      );
    const restoreWorkspace = vi.fn(async () => restoredParent);
    const provider = {
      storageKey: 'test-managed-restore-retry-fail',
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [],
          supported: true,
          canImportLocalDirectory: true,
          canRestoreWorkspace: true,
        })),
        get: vi.fn(async () => restoredParent),
        createWorkspace,
        listRemovedWorkspaces,
        restoreWorkspace,
        createEmpty: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    const repo = makeLocalWorkspace({
      cwd: '/work/parent2/child',
      displayName: 'child2',
    });
    const refresh = vi.fn();
    const onSelectManagedWorkspace = vi.fn();
    const unsubscribe = subscribeManagedWorkspaceRefresh(
      provider.storageKey,
      refresh,
    );
    let latest: LocalWorkspaceManagedImportController | undefined;

    render(
      <ImportHarness
        provider={provider}
        repo={repo}
        onSelectManagedWorkspace={onSelectManagedWorkspace}
        onController={(controller) => {
          latest = controller;
        }}
      />,
    );
    await waitFor(() => expect(latest?.enabled).toBe(true));
    await act(async () => {
      await latest!.openOrImportWorkspace(repo);
    });
    const restoreButton = await screen.findByRole('button', {
      name: 'Restore workspace',
    });
    try {
      fireEvent.click(restoreButton);
      await waitFor(() => expect(createWorkspace).toHaveBeenCalledTimes(2));
      expect(restoreWorkspace).toHaveBeenCalledWith(
        { workspaceId: parent.workspaceId },
        expect.anything(),
      );
      expect(refresh).toHaveBeenCalledExactlyOnceWith(parent.workspaceId);
      expect(latest!.getActionState(repo.cwd)).toBe('importing');
      await act(async () => rejectRetry(new Error('Child import timed out')));
      expect(latest!.getError(repo.cwd)).toBe('Child import timed out');
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(onSelectManagedWorkspace).not.toHaveBeenCalled();
      expect(
        readStoredManagedImportLinks(provider.storageKey)[repo.cwd],
      ).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it.each(['removed lookup', 'child import'] as const)(
    'ignores a late %s result after switching providers',
    async (stage) => {
      const parent = makeManagedWorkspace('old-parent', 'Old parent');
      const oldChild = makeManagedWorkspace('old-child', 'Old child');
      const newChild = makeManagedWorkspace('new-child', 'New child');
      let release!: () => void;
      let finishNewImport!: () => void;
      const oldCreate = vi
        .fn()
        .mockRejectedValueOnce(
          new JavaManagedAgentHttpError(
            409,
            'workspace_storage_removed',
            'removed',
            undefined,
            undefined,
            parent.workspaceId,
          ),
        )
        .mockImplementationOnce(
          () =>
            new Promise<ManagedAgentWorkspace>((resolve) => {
              release = () => resolve(oldChild);
            }),
        );
      const oldLookup = vi.fn(async ({ localPath }: { localPath?: string }) => {
        if (!localPath) return { data: [parent] };
        if (stage === 'child import') return { data: [] };
        return new Promise<{ data: ManagedAgentWorkspace[] }>((resolve) => {
          release = () => resolve({ data: [parent] });
        });
      });
      const oldProvider = {
        storageKey: 'old-scope',
        workspaceBinding: {
          list: vi.fn(async () => ({
            data: [],
            supported: true,
            canImportLocalDirectory: true,
            canRestoreWorkspace: true,
          })),
          createWorkspace: oldCreate,
          listRemovedWorkspaces: oldLookup,
          restoreWorkspace: vi.fn(async () => parent),
        },
      } as unknown as ManagedAgentProvider;
      const newProvider = {
        storageKey: 'new-scope',
        workspaceBinding: {
          ...oldProvider.workspaceBinding,
          createWorkspace: vi.fn(
            () =>
              new Promise<ManagedAgentWorkspace>((resolve) => {
                finishNewImport = () => resolve(newChild);
              }),
          ),
          listRemovedWorkspaces: vi.fn(async () => ({ data: [] })),
        },
      } as ManagedAgentProvider;
      const repo = makeLocalWorkspace({ cwd: '/work/repo' });
      const onSelectManagedWorkspace = vi.fn();
      let latest: LocalWorkspaceManagedImportController | undefined;
      const view = (provider: ManagedAgentProvider) => (
        <ImportHarness
          provider={provider}
          repo={repo}
          onSelectManagedWorkspace={onSelectManagedWorkspace}
          onController={(controller) => {
            latest = controller;
          }}
        />
      );
      const { rerender } = render(view(oldProvider));
      await waitFor(() => expect(latest?.enabled).toBe(true));
      act(() => {
        void latest!.openOrImportWorkspace(repo);
      });
      if (stage === 'child import') {
        fireEvent.click(
          await screen.findByRole('button', { name: 'Restore workspace' }),
        );
        await waitFor(() => expect(oldCreate).toHaveBeenCalledTimes(2));
      } else {
        expect(oldLookup).toHaveBeenCalledTimes(1);
      }

      rerender(view(newProvider));
      await waitFor(() =>
        expect(latest!.getActionState(repo.cwd)).toBe('import'),
      );
      await act(async () => {
        void latest!.openOrImportWorkspace(repo);
      });
      expect(
        newProvider.workspaceBinding?.createWorkspace,
      ).toHaveBeenCalledTimes(1);
      await act(async () => release());
      expect(latest!.restorePrompt).toBeUndefined();
      expect(onSelectManagedWorkspace).not.toHaveBeenCalled();
      expect(latest!.getActionState(repo.cwd)).toBe('importing');
      await act(async () => finishNewImport());
      expect(onSelectManagedWorkspace).toHaveBeenCalledExactlyOnceWith(
        newChild.workspaceId,
      );
    },
  );

  it('provides all managed-import message keys across all 5 locales and keeps transcript stubs empty', () => {
    expect(
      importMessagesStub.LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_EN,
    ).toEqual({});
    expect(
      importMessagesStub.LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_ZH,
    ).toEqual({});
    expect(
      importMessagesStub.LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_ZH_TW,
    ).toEqual({});
    expect(
      importMessagesStub.LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_RU,
    ).toEqual({});
    expect(
      importMessagesStub.LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_AR,
    ).toEqual({});
    expect(
      importMessagesStub.LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_JA,
    ).toEqual({});

    const keys = Object.keys(LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(20);
    const vars = {
      count: 3,
      name: 'demo',
      error: 'boom',
      imported: 2,
      reused: 1,
      failed: 0,
      synced: 2,
      unchanged: 1,
      conflicts: 0,
    };
    for (const key of keys) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
