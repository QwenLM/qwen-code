/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type ConfigParameters, type MCPServerConfig } from './config.js';
import { type Extension } from '../extension/extensionManager.js';
import { makeFakeConfig } from '../test-utils/config.js';

const extensionFixture = (name: string): Extension => ({
  id: 'a'.repeat(64),
  name,
  version: '1.0.0',
  isActive: true,
  path: `/extensions/${name}`,
  config: { name, version: '1.0.0' },
  contextFiles: [],
  skills: [],
});

const makeConfig = (overrides: Partial<ConfigParameters> = {}) =>
  makeFakeConfig(overrides);

const liveMcpConfig = (mcpServers?: Record<string, MCPServerConfig>) => {
  const config = makeConfig(mcpServers ? { mcpServers } : {});
  (config as unknown as { initialized: boolean }).initialized = true;
  return config;
};

describe('Config — channel_loop MCP exclusion & first-party runtime', () => {
  it.each([
    { patterns: ['*'], disabled: false },
    { patterns: ['channel_*'], disabled: false },
    { patterns: ['channel_loo?'], disabled: false },
    { patterns: ['channel_loop'], disabled: true },
    { patterns: ['*', 'channel_loop'], disabled: true },
  ])(
    'checks channel_loop exclusion with $patterns',
    ({ patterns, disabled }) => {
      const config = makeConfig({ excludedMcpServers: patterns });

      expect(config.isMcpServerDisabled('channel_loop')).toBe(disabled);
    },
  );

  it.each(['ext-server', 'channel_loop'])(
    'looks up extension MCP servers once when checking whether %s is disabled',
    (name) => {
      const config = makeConfig();
      const getActiveExtensions = vi.spyOn(config, 'getActiveExtensions');
      expect(config.isMcpServerDisabled(name)).toBe(false);
      expect(getActiveExtensions).toHaveBeenCalledOnce();
    },
  );

  it('reports channel_loop unavailable only when explicitly excluded', () => {
    const config = makeConfig({ excludedMcpServers: ['*'] });
    config.addRuntimeMcpServer(
      'channel_loop',
      { type: 'sdk' },
      { firstParty: true },
    );

    expect(
      config.getMcpServerUnavailableReason('channel_loop'),
    ).toBeUndefined();
    config.setExcludedMcpServers(['channel_loop']);
    expect(config.getMcpServerUnavailableReason('channel_loop')).toBe(
      'excluded',
    );
  });

  it('only exempts an explicitly bound first-party SDK runtime from wildcards', () => {
    for (const pattern of ['*', 'channel_*']) {
      const config = makeConfig({ excludedMcpServers: [pattern] });
      config.addRuntimeMcpServer(
        'channel_loop',
        { type: 'sdk' },
        { firstParty: true },
      );
      expect(config.isMcpServerDisabled('channel_loop')).toBe(false);
      expect(
        config.getMcpServerUnavailableReason('channel_loop'),
      ).toBeUndefined();
    }
    const exact = makeConfig({ excludedMcpServers: ['channel_loop'] });
    exact.addRuntimeMcpServer(
      'channel_loop',
      { type: 'sdk' },
      { firstParty: true },
    );
    expect(exact.isMcpServerDisabled('channel_loop')).toBe(true);
  });

  it('keeps a settings-configured channel_loop and third-party servers excluded by a wildcard', () => {
    const config = makeConfig({
      mcpServers: {
        channel_loop: { command: 'cmd' },
        'third-party': { command: 'cmd' },
      },
      excludedMcpServers: ['*'],
    });

    expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
    expect(config.getMcpServerUnavailableReason('channel_loop')).toBe(
      'excluded',
    );
    expect(config.isMcpServerDisabled('third-party')).toBe(true);
  });

  it.each([
    {
      name: 'top-tier configuration',
      overrides: { topTierMcpServers: { channel_loop: { command: 'cmd' } } },
      addRuntime: undefined,
    },
    {
      name: 'active extension configuration',
      overrides: {},
      addRuntime: undefined,
      activeExtension: true,
    },
    {
      name: 'non-first-party SDK runtime',
      overrides: {},
      addRuntime: { config: { type: 'sdk' as const } },
    },
    {
      name: 'non-SDK runtime marked first-party',
      overrides: {},
      addRuntime: {
        config: { command: 'cmd' },
        options: { firstParty: true },
      },
    },
    {
      name: 'safe-mode top-tier configuration',
      overrides: {
        safeMode: true,
        topTierMcpServers: { channel_loop: { command: 'cmd' } },
      },
      addRuntime: undefined,
    },
  ])(
    'does not exempt $name from wildcard exclusion',
    ({ overrides, addRuntime, activeExtension }) => {
      const config = makeConfig({
        ...overrides,
        excludedMcpServers: ['*'],
      });
      if (activeExtension) {
        vi.spyOn(config, 'getActiveExtensions').mockReturnValue([
          extensionFixture('channel-loop'),
        ]);
        config.getActiveExtensions()[0]!.config.mcpServers = {
          channel_loop: { command: 'cmd' },
        };
        expect(config.getMcpServers()).toHaveProperty('channel_loop');
        expect(
          config.getSettingsMcpServers()?.['channel_loop'],
        ).toBeUndefined();
      }
      if (addRuntime) {
        config.addRuntimeMcpServer(
          'channel_loop',
          addRuntime.config,
          addRuntime.options,
        );
      }
      expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
    },
  );

  it('does not grant first-party wildcard exemption in safe mode', () => {
    const config = makeConfig({
      safeMode: true,
      topTierMcpServers: { channel_loop: { command: 'cmd' } },
      excludedMcpServers: ['*'],
    });
    config.addRuntimeMcpServer(
      'channel_loop',
      { type: 'sdk' },
      { firstParty: true },
    );

    expect(config.isFirstPartyRuntimeMcpServer('channel_loop')).toBe(false);
    expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
  });

  it('clears first-party wildcard exemption when overwritten without firstParty', () => {
    const config = makeConfig({ excludedMcpServers: ['*'] });
    config.addRuntimeMcpServer(
      'channel_loop',
      { type: 'sdk' },
      { firstParty: true },
    );
    expect(config.isFirstPartyRuntimeMcpServer('channel_loop')).toBe(true);
    expect(config.isMcpServerDisabled('channel_loop')).toBe(false);

    config.addRuntimeMcpServer('channel_loop', { type: 'sdk' });

    expect(config.isFirstPartyRuntimeMcpServer('channel_loop')).toBe(false);
    expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
  });

  it('keeps channel_loop hidden and rejects the overlay under a shell sandbox', () => {
    const config = makeConfig({
      targetDir: process.cwd(),
      cwd: process.cwd(),
      shellExecutionSandbox: {
        workspace: process.cwd(),
        installation: path.resolve('/installation'),
        state: path.resolve('/sandbox-state'),
        filesystem: 'workspace-write',
        network: 'closed',
      },
    });
    expect(config.getMcpServers()).not.toHaveProperty('channel_loop');
    expect(() =>
      config.addRuntimeMcpServer(
        'channel_loop',
        { type: 'sdk' },
        { firstParty: true },
      ),
    ).toThrow(/sandbox does not support MCP/);
  });

  it('does not apply wildcard exclusion or pending approval to a first-party SDK overlay', () => {
    const config = makeConfig({
      excludedMcpServers: ['*'],
      mcpServers: { channel_loop: { command: 'cmd' } },
      pendingMcpServers: ['channel_loop'],
    });
    config.addRuntimeMcpServer(
      'channel_loop',
      { type: 'sdk' },
      { firstParty: true },
    );

    expect(config.isMcpServerDisabled('channel_loop')).toBe(false);
    expect(config.isMcpServerPendingApproval('channel_loop')).toBe(false);
    expect(config.getMcpGating()).toMatchObject({
      excluded: ['*'],
      pending: ['channel_loop'],
    });
    config.removeRuntimeMcpServer('channel_loop');
    expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
    expect(config.isMcpServerPendingApproval('channel_loop')).toBe(true);
  });

  it.each([
    { server: { command: 'cmd' }, disabled: true },
    { server: { type: 'sdk' } as const, disabled: false },
  ])(
    'rechecks runtime channel_loop transport $server after wildcard exclusion',
    ({ server, disabled }) => {
      const config = liveMcpConfig();
      config.addRuntimeMcpServer(
        'channel_loop',
        server,
        'type' in server && server.type === 'sdk'
          ? { firstParty: true }
          : undefined,
      );
      expect(config.isMcpServerDisabled('channel_loop')).toBe(false);

      config.setExcludedMcpServers(['*']);

      expect(config.isMcpServerDisabled('channel_loop')).toBe(disabled);
      expect(config.getMcpServerUnavailableReason('channel_loop')).toBe(
        disabled ? 'excluded' : undefined,
      );
    },
  );
});
