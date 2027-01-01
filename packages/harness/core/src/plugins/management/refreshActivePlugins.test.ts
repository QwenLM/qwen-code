/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { CoreEvent, coreEvents, type Config } from '@qwen-code/core';
import { refreshActivePlugins } from './refreshActivePlugins.js';

vi.mock('../refresh.js', () => ({ clearAllPluginCaches: vi.fn() }));

describe('refreshActivePlugins', () => {
  it.each(['added', 'removed'])(
    'refreshes memory when rule plugins are %s',
    async (change) => {
      const rulePlugin = { name: 'rules', rulesPath: '/plugins/rules' };
      const refresh = vi.fn(async () => {});
      const config = {
        ...configWithReload(async () => ({
          enabled: change === 'added' ? [rulePlugin] : [],
          errors: [],
        })),
        getEnabledPlugins: () => (change === 'removed' ? [rulePlugin] : []),
        getMemoryContextManager: () => ({ refresh }),
      } as unknown as Config;
      await refreshActivePlugins({ config, reason: 'reload-command' });
      expect(refresh).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    'reloads agent resources from refreshed plugins (registry present: %s)',
    async (hasRegistry) => {
      let pluginAgents = ['old-agent'];
      let visibleAgents = ['old-agent'];
      const reloadAgents = async () => {
        visibleAgents = [...pluginAgents];
      };
      const config = {
        getEnabledPlugins: () => [],
        reloadPlugins: async () => {
          pluginAgents = ['new-agent'];
          return { enabled: [], errors: [] };
        },
        getSessionMcpManager: () => undefined,
        getHookSystem: () => undefined,
        getAgentRegistry: () =>
          hasRegistry ? { reload: reloadAgents } : undefined,
        reloadAgents: hasRegistry
          ? async () => {
              throw new Error('Existing registry must own the reload');
            }
          : reloadAgents,
      } as unknown as Config;

      await refreshActivePlugins({ config, reason: 'sync-install' });

      expect(visibleAgents).toEqual(['new-agent']);
    },
  );
});

function configWithReload(
  reload: () => Promise<{ enabled: unknown[]; errors: unknown[] }>,
): Config {
  return {
    getEnabledPlugins: () => [],
    reloadPlugins: reload,
    getSessionMcpManager: () => undefined,
    getHookSystem: () => undefined,
    getAgentRegistry: () => undefined,
    reloadAgents: async () => {},
    reloadSkills: async () => {},
  } as unknown as Config;
}

type PluginStub = {
  name: string;
  path: string;
  source: string;
  mcpServers: Record<string, unknown>;
};

function pluginConfig(
  oldPlugins: PluginStub[],
  reloadedPlugins: PluginStub[],
  mcp: { startPlugins: ReturnType<typeof vi.fn>; stopPlugin: ReturnType<typeof vi.fn> },
): Config {
  return {
    getEnabledPlugins: () =>
      oldPlugins.map((p) => ({ ...p, manifest: { name: p.name } })),
    reloadPlugins: async () => ({
      enabled: reloadedPlugins.map((p) => ({
        ...p,
        manifest: { name: p.name },
      })),
      errors: [],
    }),
    getSessionMcpManager: () => mcp,
    getHookSystem: () => undefined,
    getAgentRegistry: () => undefined,
    reloadAgents: async () => {},
    reloadSkills: async () => {},
  } as unknown as Config;
}

describe('refreshActivePlugins MCP 刷新', () => {
  it('does not wait for plugin MCP connections', async () => {
    const startPlugins = vi.fn(() => new Promise<void>(() => {}));
    const stopPlugin = vi.fn(async () => {});
    const plugin: PluginStub = {
      name: 'slow',
      path: '/plugins/slow',
      source: 'market',
      mcpServers: { slow: { command: 'npx' } },
    };

    await expect(
      refreshActivePlugins({
        config: pluginConfig([], [plugin], { startPlugins, stopPlugin }),
        reason: 'sync-install',
      }),
    ).resolves.toBeDefined();

    expect(startPlugins).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'slow' }),
    ]);
  });

  it('moves only overlapping MCP names back to the user plugin on a targeted project refresh', async () => {
    const personal = { command: 'personal' };
    const user = { name: 'demo', source: 'user', path: '/user', mcpServers: { personal } };
    const project = { name: 'demo', source: 'project', path: '/project', mcpServers: { echo: { command: 'project' } } };
    const restored = { ...user, mcpServers: { personal, echo: { command: 'user' } } };
    const startPlugins = vi.fn(async () => {});
    const stopPlugin = vi.fn(async () => {});
    const config = pluginConfig([project], [restored], { startPlugins, stopPlugin });
    config.getEnabledMcpPlugins = vi.fn()
      .mockReturnValueOnce([project, user].map((p) => ({ ...p, manifest: { name: p.name } })))
      .mockReturnValueOnce([{ ...restored, manifest: { name: restored.name } }]);

    await refreshActivePlugins({ config, reason: 'sync-install', pluginIds: ['demo@project'] });

    expect(stopPlugin).toHaveBeenCalledTimes(2);
    expect(startPlugins).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: 'demo@user', mcpServers: restored.mcpServers }),
    ]);
    expect(stopPlugin.mock.invocationCallOrder[1]).toBeLessThan(startPlugins.mock.invocationCallOrder[0]!);
  });

  it('does not restart a plugin whose MCP config is unchanged but reordered', async () => {
    const startPlugins = vi.fn(async () => {});
    const stopPlugin = vi.fn(async () => {});
    const oldPlugin: PluginStub = {
      name: 'stable',
      path: '/plugins/stable',
      source: 'market',
      mcpServers: {
        alpha: { command: 'node', args: ['a.js'] },
        beta: { command: 'node', args: ['b.js'] },
      },
    };
    const reloaded: PluginStub = {
      ...oldPlugin,
      mcpServers: {
        beta: { command: 'node', args: ['b.js'] },
        alpha: { command: 'node', args: ['a.js'] },
      },
    };

    await refreshActivePlugins({
      config: pluginConfig([oldPlugin], [reloaded], {
        startPlugins,
        stopPlugin,
      }),
      reason: 'reload-command',
    });

    expect(startPlugins).not.toHaveBeenCalled();
    expect(stopPlugin).not.toHaveBeenCalled();
  });
});

describe('refreshActivePlugins 去重作用域', () => {
  it('同一 Config 的并发刷新共享一次执行', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reload = vi.fn(async () => {
      await gate;
      return { enabled: [], errors: [] };
    });
    const config = configWithReload(reload);

    const both = Promise.all([
      refreshActivePlugins({ config, reason: 'reload-command' }),
      refreshActivePlugins({ config, reason: 'reload-command' }),
    ]);
    release();
    const [first, second] = await both;

    expect(reload).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('不同 Config 的并发刷新各自执行，互不吞结果', async () => {
    // 回归模块级单槽去重：会话 B 曾直接拿到会话 A 的 promise——B 的 Config 一次都没
    // 重载，回包却是成功 + A 的插件清单。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reloadA = vi.fn(async () => {
      await gate;
      return { enabled: [{ name: 'a' }], errors: [] };
    });
    const reloadB = vi.fn(async () => {
      await gate;
      return { enabled: [{ name: 'b' }], errors: [] };
    });
    const configA = configWithReload(reloadA);
    const configB = configWithReload(reloadB);

    const both = Promise.all([
      refreshActivePlugins({ config: configA, reason: 'reload-command' }),
      refreshActivePlugins({ config: configB, reason: 'reload-command' }),
    ]);
    release();
    const [resultA, resultB] = await both;

    expect(reloadA).toHaveBeenCalledTimes(1);
    expect(reloadB).toHaveBeenCalledTimes(1);
    expect(resultA.enabled.map((p) => p.name)).toEqual(['a']);
    expect(resultB.enabled.map((p) => p.name)).toEqual(['b']);
  });

  it('在途刷新结算后同 Config 可再次刷新', async () => {
    const reload = vi.fn(async () => ({ enabled: [], errors: [] }));
    const config = configWithReload(reload);
    await refreshActivePlugins({ config, reason: 'sync-install' });
    await refreshActivePlugins({ config, reason: 'sync-install' });
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

it('reports plugin refresh failure to the owning session without swallowing it', async () => {
  const error = new Error('read failed');
  const config = configWithReload(async () => {
    throw error;
  });
  config.getSessionId = () => 'failed-refresh-session';
  const listener = vi.fn();
  const unsubscribe = coreEvents.onSessionEvent(
    CoreEvent.HookDiagnosticsChanged,
    'failed-refresh-session',
    listener,
  );
  try {
    await expect(
      refreshActivePlugins({ config, reason: 'reload-command' }),
    ).rejects.toBe(error);
    expect(listener).toHaveBeenCalledWith({
      sessionId: 'failed-refresh-session',
      failed: true,
    });
  } finally {
    unsubscribe();
  }
});
