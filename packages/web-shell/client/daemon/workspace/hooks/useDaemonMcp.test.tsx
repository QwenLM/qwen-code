/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonWorkspaceMcpServerStatus,
  DaemonWorkspaceMcpStatus,
} from '@qwen-code/sdk/daemon';

const { actions, client, resource, workspaceClient } = vi.hoisted(() => {
  const workspace = {
    runtimeMcp: vi.fn(),
    ensureRuntime: vi.fn(),
    runtimeStatus: vi.fn(),
    mcpConfig: vi.fn(),
    reloadRuntimeMcp: vi.fn(),
    runtimeMcpTools: vi.fn(),
    runtimeMcpResources: vi.fn(),
    manageRuntimeMcpServer: vi.fn(),
    setMcpServer: vi.fn(),
    removeMcpServer: vi.fn(),
    setMcpServerEnabled: vi.fn(),
  };
  return {
    actions: {
      loadMcpStatus: vi.fn(),
      ensureRuntime: vi.fn(),
      loadMcpConfig: vi.fn(),
      initializeMcp: vi.fn(),
      reloadMcp: vi.fn(),
      loadMcpTools: vi.fn(),
      loadMcpResources: vi.fn(),
      restartMcpServer: vi.fn(),
      manageMcpServer: vi.fn(),
      addRuntimeMcpServer: vi.fn(),
      removeRuntimeMcpServer: vi.fn(),
      setMcpServer: vi.fn(),
      removeMcpServer: vi.fn(),
      setMcpServerEnabled: vi.fn(),
    },
    client: {
      workspaceByCwd: vi.fn(() => workspace),
      setUserMcpServerEnabled: vi.fn(),
    },
    resource: {
      data: undefined as DaemonWorkspaceMcpStatus | undefined,
      loading: false,
      error: undefined,
      reload: vi.fn(),
    },
    workspaceClient: workspace,
  };
});

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({
    actions,
    client,
    workspaceCwd: '/workspace',
  }),
}));
vi.mock('../../session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));
vi.mock('./useDaemonResource.js', () => ({
  useDaemonResource: vi.fn(() => resource),
}));
vi.mock('./useWorkspaceEventReload.js', () => ({
  useWorkspaceEventReload: () => undefined,
}));

const { useDaemonMcp } = await import('./useDaemonMcp.js');
const { useDaemonResource } = await import('./useDaemonResource.js');

const remoteServer: DaemonWorkspaceMcpServerStatus = {
  kind: 'mcp_server',
  name: 'docs',
  status: 'error',
  mcpStatus: 'disconnected',
  transport: 'sse',
  disabled: false,
};

function workspaceStatus(server = remoteServer): DaemonWorkspaceMcpStatus {
  return {
    v: 1,
    workspaceCwd: '/workspace',
    initialized: true,
    source: 'live',
    servers: [server],
  };
}

describe('useDaemonMcp', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    resource.data = undefined;
    vi.clearAllMocks();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('keeps action identities stable across renders', async () => {
    let current: ReturnType<typeof useDaemonMcp> | undefined;
    function TestComponent() {
      current = useDaemonMcp({ autoLoad: false });
      return null;
    }
    await act(async () => root.render((<TestComponent />) as ReactNode));
    const first = current;
    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(current?.initialize).toBe(first?.initialize);
    expect(current?.reloadConfig).toBe(first?.reloadConfig);
    expect(current?.reload).toBe(first?.reload);
    expect(current?.loadTools).toBe(first?.loadTools);
  });

  it('shows configured status and explicitly reconnects it in a different workspace', async () => {
    const status = {
      ...workspaceStatus({
        ...remoteServer,
        status: 'ok',
        mcpStatus: 'connected',
        transportState: 'live',
        configuredEndpointStatus: {
          status: 'error',
          mcpStatus: 'disconnected',
        },
      }),
      workspaceCwd: '/secondary',
      supportsConfiguredRestart: true,
    };
    workspaceClient.runtimeMcp.mockResolvedValue(status);
    let current: ReturnType<typeof useDaemonMcp> | undefined;
    function TestComponent() {
      current = useDaemonMcp({ workspaceCwd: '/secondary' });
      return null;
    }
    await act(async () => root.render(<TestComponent />));
    const [load] = vi.mocked(useDaemonResource).mock.lastCall!;
    const projected = (await load()) as DaemonWorkspaceMcpStatus;
    expect(projected.servers[0]).toMatchObject({
      ...remoteServer,
      transportState: undefined,
    });
    await current!.restartServer(projected.servers[0]!);
    expect(actions.restartMcpServer).toHaveBeenCalledExactlyOnceWith(
      'docs',
      'configured',
      { workspaceCwd: '/secondary', client },
    );
    expect(status.servers[0]?.mcpStatus).toBe('connected');
  });

  it.each([
    { workspaceCwd: '/secondary', supported: true, entryIndex: 'configured' },
    { workspaceCwd: undefined, supported: true, entryIndex: 'configured' },
    { workspaceCwd: '/secondary', supported: false, entryIndex: undefined },
    { workspaceCwd: undefined, supported: false, entryIndex: undefined },
  ])(
    'reconnects from $workspaceCwd with scoped restart support $supported',
    async ({ workspaceCwd, supported, entryIndex }) => {
      const cwd = workspaceCwd ?? '/workspace';
      workspaceClient.runtimeMcp.mockResolvedValueOnce({
        ...workspaceStatus(),
        workspaceCwd: cwd,
        ...(supported
          ? { supportsConfiguredRestart: true }
          : { configuredRestartSupportedByOwner: true }),
      });
      let current: ReturnType<typeof useDaemonMcp> | undefined;
      function TestComponent() {
        current = useDaemonMcp({ autoLoad: false, workspaceCwd });
        return null;
      }
      await act(async () => root.render(<TestComponent />));
      await current!.restartServer(remoteServer);
      await current!.restartServer({
        ...remoteServer,
        name: 'local',
        transport: 'stdio',
      });
      expect(workspaceClient.runtimeMcp).toHaveBeenCalledOnce();
      expect(client.workspaceByCwd).toHaveBeenCalledWith(cwd);
      const target = { workspaceCwd: cwd, client };
      expect(actions.restartMcpServer.mock.calls).toEqual([
        ['docs', entryIndex, target],
        ['local', undefined, target],
      ]);
    },
  );

  it('keeps a legacy name-only restart away from a live same-name pool entry', async () => {
    workspaceClient.runtimeMcp.mockResolvedValueOnce(
      workspaceStatus({
        ...remoteServer,
        entrySummary: [{ entryIndex: 1, refs: 1, status: 'connected' }],
      }),
    );
    let current: ReturnType<typeof useDaemonMcp> | undefined;
    function TestComponent() {
      current = useDaemonMcp({ autoLoad: false });
      return null;
    }
    await act(async () => root.render(<TestComponent />));

    await expect(current!.restartServer(remoteServer)).rejects.toThrow(
      'cannot select the configured connection',
    );
    expect(actions.restartMcpServer).not.toHaveBeenCalled();
  });

  it('reads the live owner after a cached status and preserves the name-only API', async () => {
    workspaceClient.runtimeMcp
      .mockResolvedValueOnce({ ...workspaceStatus(), source: 'cache' })
      .mockResolvedValueOnce({
        ...workspaceStatus(),
        supportsConfiguredRestart: true,
      });
    let current: ReturnType<typeof useDaemonMcp> | undefined;
    function TestComponent() {
      current = useDaemonMcp({ autoLoad: false });
      return null;
    }
    await act(async () => root.render(<TestComponent />));

    await current!.restartServer('docs', 'sse');
    await current!.restartServer('docs');
    expect(workspaceClient.ensureRuntime).toHaveBeenCalledOnce();
    expect(workspaceClient.runtimeMcp).toHaveBeenCalledTimes(2);
    const target = { workspaceCwd: '/workspace', client };
    expect(actions.restartMcpServer.mock.calls).toEqual([
      ['docs', 'configured', target],
      ['docs', undefined, target],
    ]);
  });

  it('does not reconnect a row whose configured endpoint changed', async () => {
    workspaceClient.runtimeMcp.mockResolvedValueOnce({
      ...workspaceStatus({
        ...remoteServer,
        config: { url: 'https://replacement.example/mcp' },
      }),
      supportsConfiguredRestart: true,
    });
    let current: ReturnType<typeof useDaemonMcp> | undefined;
    function TestComponent() {
      current = useDaemonMcp({ autoLoad: false });
      return null;
    }
    await act(async () => root.render(<TestComponent />));

    await expect(
      current!.restartServer({
        ...remoteServer,
        config: { url: 'https://previous.example/mcp' },
      }),
    ).rejects.toThrow('Refresh the list before reconnecting');
    expect(actions.restartMcpServer).not.toHaveBeenCalled();
  });

  it('uses own properties when selecting a config scope', async () => {
    workspaceClient.mcpConfig.mockResolvedValue({
      user: { constructor: { command: 'user-server' } },
      workspace: {},
    });
    client.setUserMcpServerEnabled.mockResolvedValue({ changed: true });
    let current: ReturnType<typeof useDaemonMcp> | undefined;
    function TestComponent() {
      current = useDaemonMcp({
        autoLoad: false,
        workspaceCwd: '/workspace',
      });
      return null;
    }
    await act(async () => root.render((<TestComponent />) as ReactNode));
    await current?.manageServer('constructor', 'disable');

    expect(client.setUserMcpServerEnabled).toHaveBeenCalledWith(
      'constructor',
      false,
    );
    expect(workspaceClient.setMcpServerEnabled).not.toHaveBeenCalled();
  });
});
