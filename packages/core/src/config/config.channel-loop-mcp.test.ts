/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { type Extension } from '../extension/extensionManager.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { deriveConfig } from './config.js';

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
      const config = makeFakeConfig({ excludedMcpServers: patterns });

      expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
      config.addRuntimeMcpServer(
        'channel_loop',
        { type: 'sdk' },
        { firstParty: true },
      );
      expect(config.isMcpServerDisabled('channel_loop')).toBe(disabled);
    },
  );

  it('reports channel_loop unavailable only when explicitly excluded', () => {
    const config = makeFakeConfig({ excludedMcpServers: ['*'] });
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

  it('keeps a settings-configured channel_loop and third-party servers excluded by a wildcard', () => {
    const config = makeFakeConfig({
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
      const config = makeFakeConfig({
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

  it('does not exempt a subagent override of channel_loop from wildcard exclusion', () => {
    const base = makeFakeConfig({ excludedMcpServers: ['*'] });
    base.addRuntimeMcpServer(
      'channel_loop',
      { type: 'sdk' },
      { firstParty: true },
    );
    const customConfig = { type: 'sdk' } as const;
    const subagent = deriveConfig(base, {
      getMcpServers: () => ({ channel_loop: customConfig }),
    });

    expect(base.isMcpServerDisabled('channel_loop')).toBe(false);
    expect(subagent.isMcpServerDisabled('channel_loop')).toBe(true);
  });

  it.each([false, true])(
    'keeps wildcards effective in safe mode (topTier=%s)',
    (topTier) => {
      const config = makeFakeConfig({
        safeMode: true,
        topTierMcpServers: topTier
          ? { channel_loop: { command: 'cmd' } }
          : undefined,
        excludedMcpServers: ['*'],
      });
      config.addRuntimeMcpServer(
        'channel_loop',
        { type: 'sdk' },
        { firstParty: true },
      );

      expect(config.isFirstPartyRuntimeMcpServer('channel_loop')).toBe(
        !topTier,
      );
      expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
    },
  );

  it('clears first-party wildcard exemption when overwritten without firstParty', () => {
    const config = makeFakeConfig({ excludedMcpServers: ['*'] });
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

  it('does not apply wildcard exclusion or pending approval to a first-party SDK overlay', () => {
    const config = makeFakeConfig({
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
});
