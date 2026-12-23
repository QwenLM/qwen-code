/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  applyWorkspaceRuntimeChange as applyRuntimeChange,
  type WorkspaceRuntimeChangeOptions,
  type WorkspaceRuntimeConfigOwner,
} from './workspace-runtime-change.js';

function applyWorkspaceRuntimeChange(
  params: Record<string, unknown>,
  sessions: readonly WorkspaceRuntimeConfigOwner[],
  getLiveMcpConfigs?: WorkspaceRuntimeChangeOptions['getLiveMcpConfigs'],
): Promise<Record<string, unknown>> {
  return applyRuntimeChange(params, sessions, {
    trustedParent: true,
    getLiveMcpConfigs,
  });
}

function owner(config: Config) {
  return { getConfig: () => config };
}

function ownerWithDirectories(
  directories: string[],
  initialDirectory = '/primary',
) {
  const actions: string[] = [];
  const current = [...directories];
  return {
    actions,
    current,
    owner: {
      getConfig: () =>
        ({
          getWorkspaceContext: () => ({
            getDirectories: () => [...current],
            isInitialDirectory: (directory: string) =>
              directory === initialDirectory,
            addDirectory: (directory: string) => {
              if (!current.includes(directory)) current.push(directory);
              actions.push(`add:${directory}`);
            },
            removeDirectory: (directory: string) => {
              const index = current.indexOf(directory);
              if (index < 0) return false;
              current.splice(index, 1);
              actions.push(`remove:${directory}`);
              return true;
            },
          }),
          shouldLoadMemoryFromIncludeDirectories: () => true,
          refreshHierarchicalMemory: async () => {
            actions.push('refresh-memory');
          },
          getLlmClient: () => ({
            addDirectoryContext: async () => {
              actions.push('refresh-model');
            },
          }),
        }) as unknown as Config,
    },
  };
}

function ownerWithMcp(options: { excluded?: string[]; configured?: boolean }) {
  let excluded = options.excluded ?? [];
  const calls = {
    discover: vi.fn(async () => undefined),
    disable: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    approve: vi.fn(() => undefined),
    retainRuntimeConfig: vi.fn(),
    setTools: vi.fn(async () => undefined),
  };
  const config = {
    getMcpServers: () =>
      options.configured === false ? {} : { serverA: { command: 'server-a' } },
    getExcludedMcpServers: () => excluded,
    isMcpServerDisabled: (name: string) => excluded.includes(name),
    setExcludedMcpServers: (next: string[]) => {
      excluded = [...next];
    },
    approveMcpServerForSession: calls.approve,
    getToolRegistry: () => ({
      getMcpClientManager: () => ({
        retainRuntimeMcpServerConfig: calls.retainRuntimeConfig,
      }),
      discoverToolsForServer: calls.discover,
      disableMcpServer: calls.disable,
      disconnectServer: calls.disconnect,
    }),
    getLlmClient: () => ({
      isInitialized: () => true,
      setTools: calls.setTools,
    }),
  } as unknown as Config;
  return { owner: owner(config), calls, excluded: () => excluded };
}

describe('workspace runtime changes on sibling ACP shards', () => {
  it('refuses untrusted direct internal runtime changes before changing state', async () => {
    const fixture = ownerWithMcp({});
    await expect(
      applyRuntimeChange(
        { kind: 'mcpManage', serverName: 'serverA', action: 'approve' },
        [fixture.owner],
        { trustedParent: false },
      ),
    ).rejects.toThrow(/require a trusted daemon parent/);
    expect(fixture.calls.approve).not.toHaveBeenCalled();
    expect(fixture.calls.discover).not.toHaveBeenCalled();

    await expect(
      applyRuntimeChange(
        { kind: 'directories', action: 'remove', cwd: '/primary', path: '/x' },
        [],
        { trustedParent: false },
      ),
    ).rejects.toThrow(/require a trusted daemon parent/);
  });

  it('uses the original live MCP config enumerator when no session is active', async () => {
    const bootstrap = ownerWithMcp({});
    await applyWorkspaceRuntimeChange(
      { kind: 'mcpManage', serverName: 'serverA', action: 'disable' },
      [],
      () => [bootstrap.owner.getConfig()],
    );
    expect(bootstrap.excluded()).toEqual(['serverA']);
    expect(bootstrap.calls.disable).toHaveBeenCalledWith('serverA');
  });

  it('removes only the named directory, preserving initial roots and other-scope directories', async () => {
    const fixture = ownerWithDirectories([
      '/primary',
      '/revoked',
      '/user-scope',
    ]);
    const initial = ownerWithDirectories(['/session-cwd'], '/session-cwd');
    // A session that /cd'd into the revoked path: without this owner the two
    // `not.toContain` assertions below hold by construction and the
    // initial-directory guard could be deleted with the suite still green.
    const rooted = ownerWithDirectories(['/revoked', '/other'], '/revoked');

    const result = await applyWorkspaceRuntimeChange(
      {
        kind: 'directories',
        revision: 4,
        action: 'remove',
        cwd: '/primary',
        path: '/revoked',
      },
      [fixture.owner, initial.owner, rooted.owner],
    );

    expect(fixture.current.sort()).toEqual(['/primary', '/user-scope']);
    expect(initial.current).toEqual(['/session-cwd']);
    expect(rooted.current).toEqual(['/revoked', '/other']);
    expect(fixture.actions).toContain('remove:/revoked');
    expect(fixture.actions).not.toContain('remove:/user-scope');
    expect(initial.actions).not.toContain('remove:/session-cwd');
    expect(rooted.actions).not.toContain('remove:/revoked');
    expect((result as { warnings?: string[] }).warnings).toContain(
      'A session keeps /revoked as its working directory',
    );
    expect(fixture.actions).toContain('refresh-memory');
    expect(fixture.actions).toContain('refresh-model');
    expect(result).toMatchObject({ revision: 4, acknowledged: true });
  });

  it('adds one canonical directory without replacing other existing roots', async () => {
    const fixture = ownerWithDirectories(['/primary', '/user-scope']);
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-dir-'));
    const realOutside = await fs.realpath(outside);
    try {
      await applyWorkspaceRuntimeChange(
        {
          kind: 'directories',
          action: 'add',
          cwd: '/primary',
          path: outside,
        },
        [fixture.owner],
      );
      expect(fixture.current.sort()).toEqual(
        ['/primary', '/user-scope', realOutside].sort(),
      );
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects a malformed directory mutation fail-closed', async () => {
    await expect(
      applyWorkspaceRuntimeChange(
        { kind: 'directories', action: 'add', cwd: '/primary', path: 42 },
        [],
      ),
    ).rejects.toThrow(/requires action, cwd, and path/);
  });

  it.each([
    {
      action: 'disable',
      operation: 'disable' as const,
      excludedBefore: [] as string[],
      excludedAfter: ['serverA'],
    },
    {
      action: 'enable',
      operation: 'discover' as const,
      excludedBefore: ['serverA', 'other'],
      excludedAfter: ['other'],
    },
    {
      action: 'clear-auth',
      operation: 'disconnect' as const,
      excludedBefore: [] as string[],
      excludedAfter: [] as string[],
    },
    {
      action: 'authenticate',
      operation: 'discover' as const,
      excludedBefore: [] as string[],
      excludedAfter: [] as string[],
    },
  ])(
    'applies MCP $action only to live tool state and reconciles with $operation',
    async ({ action, operation, excludedBefore, excludedAfter }) => {
      const first = ownerWithMcp({ excluded: excludedBefore });
      const unrelated = ownerWithMcp({
        excluded: excludedBefore,
        configured: false,
      });

      await applyWorkspaceRuntimeChange(
        { kind: 'mcpManage', serverName: 'serverA', action },
        [first.owner, unrelated.owner],
      );

      expect(first.excluded()).toEqual(excludedAfter);
      expect(unrelated.excluded()).toEqual(excludedBefore);
      expect(first.calls[operation]).toHaveBeenCalledWith('serverA');
    },
  );

  it('retains runtime config for all sessions before waiting for discovery', async () => {
    const first = ownerWithMcp({ excluded: ['serverA'] });
    const second = ownerWithMcp({ excluded: ['serverA'] });
    let finishDiscovery!: () => void;
    first.calls.discover.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishDiscovery = () => resolve(undefined);
        }),
    );
    const enable = applyWorkspaceRuntimeChange(
      { kind: 'mcpManage', serverName: 'serverA', action: 'enable' },
      [first.owner, second.owner],
    );
    await vi.waitFor(() => expect(first.calls.discover).toHaveBeenCalled());
    const retained = [...second.calls.retainRuntimeConfig.mock.calls];
    finishDiscovery();
    await enable;

    expect(retained).toEqual([['serverA']]);
    expect(second.calls.discover).toHaveBeenCalledWith('serverA');
  });

  it('approves an MCP server only in memory and refreshes its tools', async () => {
    const fixture = ownerWithMcp({});
    await applyWorkspaceRuntimeChange(
      { kind: 'mcpManage', serverName: 'serverA', action: 'approve' },
      [fixture.owner],
    );
    expect(fixture.calls.approve).toHaveBeenCalledWith('serverA');
    expect(fixture.calls.discover).toHaveBeenCalledWith('serverA');
    expect(fixture.calls.setTools).toHaveBeenCalledTimes(1);
    expect(fixture.calls.disconnect).not.toHaveBeenCalled();
  });

  it('aggregates a rejecting MCP reconcile instead of acknowledging an unapplied revocation', async () => {
    const fixture = ownerWithMcp({});
    fixture.calls.disable.mockRejectedValueOnce(new Error('registry refused'));
    await expect(
      applyWorkspaceRuntimeChange(
        { kind: 'mcpManage', serverName: 'serverA', action: 'disable' },
        [fixture.owner],
      ),
    ).rejects.toBeInstanceOf(AggregateError);
  });

  it('degrades a non-fatal context refresh failure to warnings and still acknowledges', async () => {
    const current = ['/primary', '/revoked'];
    const config = {
      getWorkspaceContext: () => ({
        getDirectories: () => [...current],
        isInitialDirectory: (directory: string) => directory === '/primary',
        addDirectory: () => {},
        removeDirectory: (directory: string) => {
          const index = current.indexOf(directory);
          if (index < 0) return false;
          current.splice(index, 1);
          return true;
        },
      }),
      shouldLoadMemoryFromIncludeDirectories: () => true,
      refreshHierarchicalMemory: async () => {
        throw new Error('memory reload failed');
      },
      getLlmClient: () => ({ addDirectoryContext: async () => {} }),
    } as unknown as Config;
    const result = await applyWorkspaceRuntimeChange(
      {
        kind: 'directories',
        action: 'remove',
        cwd: '/primary',
        path: '/revoked',
      },
      [owner(config)],
    );
    expect(result).toMatchObject({ acknowledged: true });
    expect((result as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /Memory refresh failed: memory reload failed/,
    );
  });

  it('refuses a directories change when the caller omits the trust option entirely', async () => {
    const fixture = ownerWithDirectories(['/primary', '/revoked']);
    await expect(
      applyRuntimeChange(
        {
          kind: 'directories',
          action: 'remove',
          cwd: '/primary',
          path: '/revoked',
        },
        [fixture.owner],
      ),
    ).rejects.toThrow(/require a trusted daemon parent/);
    expect(fixture.current).toEqual(['/primary', '/revoked']);
  });

  it('applies a directory removal to the shard agent config even with no live session', async () => {
    const agent = ownerWithDirectories(['/primary', '/revoked']);
    const result = await applyRuntimeChange(
      {
        kind: 'directories',
        action: 'remove',
        cwd: '/primary',
        path: '/revoked',
      },
      [],
      { trustedParent: true, workspaceConfig: agent.owner.getConfig() },
    );
    // WorkspaceContext is per-Config and this one backs the shard's
    // McpTransportPool and roots/list, so a zero-session shard must not
    // acknowledge a no-op while still advertising the revoked directory.
    expect(agent.current).toEqual(['/primary']);
    expect(result).toMatchObject({ acknowledged: true });
  });

  it('warns when a session keeps the removed directory as its initial root', async () => {
    const agent = ownerWithDirectories(['/primary']);
    const rooted = ownerWithDirectories(['/revoked'], '/revoked');
    const result = await applyRuntimeChange(
      {
        kind: 'directories',
        action: 'remove',
        cwd: '/primary',
        path: '/revoked',
      },
      [rooted.owner],
      { trustedParent: true, workspaceConfig: agent.owner.getConfig() },
    );
    expect((result as { warnings?: string[] }).warnings).toContain(
      'A session keeps /revoked as its working directory',
    );
  });
});
