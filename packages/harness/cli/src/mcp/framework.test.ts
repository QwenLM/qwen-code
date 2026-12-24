/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  McpSettingsGate,
  pluginMcpRegistrations,
  type LoadedPlugin,
  type McpManager,
} from '@qwen-code/core';
import {
  createTestMergedSettings,
  type LoadedSettings,
} from '../config/settings.js';
import { UserPoolSync } from '../thread-manager/mcp/admin/poolSync.js';
import {
  collectDaemonUserMcpRegistrations,
  collectUserMcpRegistrations,
  collectUserPluginMcpRegistrations,
  userMcpServerKey,
} from './framework.js';

const pluginLoad = vi.hoisted(() => ({
  plugins: [] as unknown[],
  error: undefined as Error | undefined,
}));
vi.mock('@qwen-code/core/plugin-management', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/core/plugin-management')
  >()),
  createCorePluginManager: () => ({
    getMcpConfigStringFields: () => [] as readonly string[],
    loadUserPlugins: async () => {
      if (pluginLoad.error) throw pluginLoad.error;
      return { plugins: pluginLoad.plugins, errors: [] };
    },
  }),
}));

function userSettings(
  mcpServers: Record<string, unknown> = {},
  pluginConfigs?: Record<string, unknown>,
  mcp?: { allowed?: string[]; excluded?: string[] },
): LoadedSettings {
  return {
    user: { settings: { mcpServers } },
    isUserSettingsLoadRejected: () => false,
    merged: {
      mcpServers,
      ...(mcp ? { mcp: createTestMergedSettings({ mcp }).mcp } : {}),
      ...(pluginConfigs ? { pluginConfigs } : {}),
    },
  } as unknown as LoadedSettings;
}

function plugin(
  name: string,
  mcpServers: Record<string, unknown> | undefined,
  enabled = true,
): LoadedPlugin {
  return {
    name,
    path: `/plugins/${name}`,
    source: 'market',
    repository: 'market',
    enabled,
    manifest: { name, version: '0.1.7' },
    ...(mcpServers ? { mcpServers } : {}),
  } as unknown as LoadedPlugin;
}

describe('collectUserMcpRegistrations', () => {
  it('keeps enabled user servers warm and skips disabled ones', () => {
    const settings = {
      merged: {},
      user: {
        settings: {
          mcpServers: {
            github: { url: 'https://example.com/github' },
            off: { command: 'node', disabled: true },
            explicit: { command: 'node', disabled: false },
          },
        },
      },
    } as unknown as LoadedSettings;

    const registrations = collectUserMcpRegistrations(settings);

    expect(registrations.map((r) => r.key)).toEqual([
      userMcpServerKey('github'),
      userMcpServerKey('explicit'),
    ]);
    expect(registrations.map((r) => r.key.name)).toEqual([
      'github',
      'explicit',
    ]);
  });
});

describe('process MCP prewarm selection', () => {
  const servers = {
    github: { command: 'git-server' },
    docs: { command: 'docs-server' },
    off: { command: 'disabled-server', disabled: true },
  };

  it.each([
    { allowed: ['GITHUB'], excluded: [], expected: [] },
    { allowed: [], excluded: ['DOCS'], expected: ['github', 'docs'] },
    { allowed: ['docs', 'github'], excluded: ['github'], expected: ['docs'] },
  ])('matches the session gate for %j', ({ allowed, excluded, expected }) => {
    const settings = userSettings(servers, undefined, { allowed, excluded });
    const gate = new McpSettingsGate();
    const admitted = Object.entries(servers)
      .filter(
        ([serverName, config]) =>
          !('disabled' in config && config.disabled) &&
          gate.evaluate({
            config,
            serverName,
            allowList: allowed,
            excludeList: excluded,
          }).allowed,
      )
      .map(([name]) => name);
    expect(admitted).toEqual(expected);
    expect(
      collectUserMcpRegistrations(settings).map((r) => r.key.name),
    ).toEqual(admitted);
  });

  it('uses explicit names in place of both settings lists without enabling disabled entries', () => {
    const settings = userSettings(servers, undefined, {
      allowed: ['docs'],
      excluded: ['github'],
    });
    const regs = collectUserMcpRegistrations(settings, {
      allowedMcpServerNames: ['github', 'off'],
    });
    expect(regs.map((r) => r.key.name)).toEqual(['github']);
  });

  it('skips a user server disabled by the merged settings', () => {
    const settings = userSettings(servers);
    settings.merged.mcpServers = {
      ...servers,
      docs: { ...servers.docs, disabled: true },
    };
    expect(
      collectUserMcpRegistrations(settings).map((r) => r.key.name),
    ).toEqual(['github']);
  });

  it('skips the user file in strict mode even with an explicit name', () => {
    expect(
      collectUserMcpRegistrations(userSettings(servers), {
        strictMcpConfig: true,
        allowedMcpServerNames: ['github'],
      }),
    ).toEqual([]);
  });

  it('does not load user plugins in strict mode unless explicitly permitted', async () => {
    pluginLoad.error = new Error('strict mode must skip plugin discovery');
    const settings = userSettings(servers);
    try {
      await expect(
        collectDaemonUserMcpRegistrations(settings, {
          selection: { strictMcpConfig: true },
        }),
      ).resolves.toEqual([]);
    } finally {
      pluginLoad.error = undefined;
    }
    pluginLoad.plugins = [
      plugin('sample', {
        docs: { command: 'docs' },
        other: { command: 'other' },
      }),
    ];
    const regs = await collectDaemonUserMcpRegistrations(settings, {
      selection: {
        strictMcpConfig: true,
        allowPluginMcp: true,
        allowedMcpServerNames: ['docs'],
      },
    });
    expect(regs?.map((r) => r.key.name)).toEqual(['docs']);
    expect(regs?.[0].key.source).toMatch(/^plugin:/);
  });

  it('keeps process flags on daemon sync and reload, filtering before connecting', async () => {
    pluginLoad.plugins = [plugin('sample', { other: { command: 'other' } })];
    const settings = userSettings(servers);
    const reloadUserMcpServers = vi
      .fn<McpManager['reloadUserMcpServers']>()
      .mockResolvedValue([]);
    const pool = new UserPoolSync({
      getMcpManager: () => ({ reloadUserMcpServers }) as unknown as McpManager,
      readUserSettings: () => settings,
      startupServers: () => [],
      waitMs: 1000,
      mcpSelection: { allowedMcpServerNames: ['github'] },
    });
    await pool.sync();
    await pool.reload();
    expect(reloadUserMcpServers).toHaveBeenCalledTimes(2);
    for (const call of reloadUserMcpServers.mock.calls) {
      expect(call[0]).toEqual([
        expect.objectContaining({ key: userMcpServerKey('github') }),
      ]);
    }
  });

  it('applies changed settings to user and plugin servers on reload', async () => {
    pluginLoad.plugins = [plugin('sample', { other: { command: 'other' } })];
    let settings = userSettings(servers, undefined, { excluded: ['other'] });
    const pool = new UserPoolSync({
      getMcpManager: () =>
        ({ reloadUserMcpServers: async () => [] }) as unknown as McpManager,
      readUserSettings: () => settings,
      startupServers: () => [],
      waitMs: 1000,
    });
    await pool.sync();
    expect(pool.registrations().map((r) => r.key.name)).toEqual([
      'github',
      'docs',
    ]);
    settings = userSettings(servers, undefined, { allowed: ['other'] });
    await pool.reload();
    expect(pool.registrations().map((r) => r.key.name)).toEqual(['other']);
  });
});

describe('collectUserPluginMcpRegistrations', () => {
  it('registers enabled user plugins the way a session starts them', async () => {
    pluginLoad.error = undefined;
    pluginLoad.plugins = [
      plugin('linear', { linear: { url: 'https://mcp.linear.app/mcp' } }),
      plugin('off', { off: { command: 'node' } }, false),
      plugin('skills-only', undefined),
    ];

    const registrations =
      await collectUserPluginMcpRegistrations(userSettings());

    expect(registrations).toEqual([
      {
        key: {
          source: expect.stringMatching(/^plugin:linear@market~[0-9a-f]{8}$/),
          name: 'linear',
        },
        config: {
          url: 'https://mcp.linear.app/mcp',
          plugin: {
            name: 'linear',
            path: '/plugins/linear',
            id: 'linear@market',
            version: '0.1.7',
          },
        },
        rootsDir: '/plugins/linear',
      },
    ]);
    // The same key a session registers for this plugin.
    expect(registrations[0].key).toEqual(
      pluginMcpRegistrations(
        {
          id: 'linear@market',
          name: 'linear',
          path: '/plugins/linear',
          version: '0.1.7',
          mcpServers: { linear: { url: 'https://mcp.linear.app/mcp' } },
        },
        '/elsewhere',
      )[0].key,
    );
  });
});

describe('collectDaemonUserMcpRegistrations', () => {
  it('combines user settings servers with user plugin servers', async () => {
    pluginLoad.error = undefined;
    pluginLoad.plugins = [plugin('linear', { linear: { url: 'https://x' } })];

    const registrations = await collectDaemonUserMcpRegistrations(
      userSettings({ github: { url: 'https://github' } }),
    );

    expect(registrations?.map((r) => r.key)).toEqual([
      userMcpServerKey('github'),
      {
        source: expect.stringMatching(/^plugin:linear@market~/),
        name: 'linear',
      },
    ]);
  });

  it('is undefined when plugins cannot be loaded, so a sync can be skipped', async () => {
    pluginLoad.error = new Error('installed_plugins.json is corrupt');

    await expect(
      collectDaemonUserMcpRegistrations(userSettings({ github: { url: 'x' } })),
    ).resolves.toBeUndefined();
  });
});
