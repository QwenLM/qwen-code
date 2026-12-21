/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import {
  LoadedSettings,
  SettingScope,
  type Settings,
  type SettingsFile,
} from '../../config/settings.js';
import { applyMcpServerAction } from './dialog-data.js';
import {
  enableMcpServer,
  planMcpServerEnable,
} from '../../config/mcp-server-enable.js';
import type { McpServerInfo } from './dialogs-mcp.js';

vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture(
  systemExcluded: string[],
  userExcluded: string[],
  options: { flags?: string[]; workspace?: string[]; trusted?: boolean } = {},
) {
  const directory = mkdtempSync(path.join(tmpdir(), 'qwen-mcp-enable-policy-'));
  directories.push(directory);
  const settingsFile = (name: string, excluded: string[]): SettingsFile => {
    const settings: Settings = { mcp: { excluded } };
    return {
      settings,
      originalSettings: structuredClone(settings),
      path: path.join(directory, `${name}.json`),
    };
  };
  const settings = new LoadedSettings(
    settingsFile('system', systemExcluded),
    settingsFile('defaults', []),
    settingsFile('user', userExcluded),
    settingsFile('workspace', options.workspace ?? []),
    options.trusted ?? true,
    new Set(),
  );
  const config = new Config({
    targetDir: directory,
    cwd: directory,
    debugMode: false,
    model: 'test-model',
    chatRecording: false,
    mcpServers: {
      docs: { command: 'unused' },
      sibling: { command: 'unused' },
    },
    excludedMcpServers: [
      ...new Set([
        ...systemExcluded,
        ...userExcluded,
        ...(options.trusted === false ? [] : (options.workspace ?? [])),
      ]),
    ],
    cliExcludedMcpServerNames: options.flags,
  });
  const server: McpServerInfo = {
    name: 'docs',
    status: MCPServerStatus.DISCONNECTED,
    source: 'user',
    toolCount: 0,
    invalidToolCount: 0,
    promptCount: 0,
    resourceCount: 0,
    isDisabled: true,
    hasOAuthTokens: false,
    requiresAuth: false,
  };
  return { config, settings, server };
}

describe('MCP enable exclusion policy', () => {
  it('does not lift a deny-all policy for unselected servers', async () => {
    const { config, settings, server } = fixture([], ['*']);
    await applyMcpServerAction(config, settings, server, 'toggle-disable');
    expect(config.isMcpServerDisabled('sibling')).toBe(true);
    expect(
      settings.forScope(SettingScope.User).settings.mcp?.excluded,
    ).toContain('*');
  });

  it('does not remove a System exclusion with the same spelling as a user exclusion', async () => {
    const { config, settings, server } = fixture(['docs'], ['docs']);
    const result = await applyMcpServerAction(
      config,
      settings,
      server,
      'toggle-disable',
    );
    expect(config.isMcpServerDisabled('docs')).toBe(true);
    expect(result.changed).toBe(false);
    expect(
      settings.forScope(SettingScope.System).settings.mcp?.excluded,
    ).toEqual(['docs']);
  });

  it('clears exact exclusions from both writable scopes and retains siblings', async () => {
    const { config, settings, server } = fixture([], ['docs', 'sibling'], {
      workspace: ['docs'],
    });
    const result = await applyMcpServerAction(
      config,
      settings,
      server,
      'toggle-disable',
    );
    expect(result.message).toBe("Enabled 'docs'.");
    expect(config.isMcpServerDisabled('docs')).toBe(false);
    expect(config.isMcpServerDisabled('sibling')).toBe(true);
    expect(settings.user.settings.mcp?.excluded).toEqual(['sibling']);
    expect(settings.workspace.settings.mcp?.excluded).toEqual([]);
  });

  it.each(['docs', 'doc*'])(
    'retains the startup exclusion %s when settings also exclude docs',
    async (flag) => {
      const { config, settings, server } = fixture([], ['docs'], {
        flags: [flag],
      });
      const result = await applyMcpServerAction(
        config,
        settings,
        server,
        'toggle-disable',
      );
      expect(result.changed).toBe(false);
      expect(result.message).toContain(`command line (${flag})`);
      expect(result.message).toContain(
        'Restart without the matching --disable-mcp-server flag.',
      );
      expect(config.isMcpServerDisabled('docs')).toBe(true);
      expect(settings.user.settings.mcp?.excluded).toEqual(['docs']);
    },
  );

  it('preserves startup exclusions across settings reloads and returned-array edits', () => {
    const flags = ['docs*'];
    const { config } = fixture([], [], { flags });
    flags.splice(0);
    config.getCliExcludedMcpServerNames().splice(0);
    config.setExcludedMcpServers(['sibling']);
    expect(config.isMcpServerDisabled('docs-future')).toBe(true);
    expect(config.isMcpServerDisabled('sibling')).toBe(true);
    config.setExcludedMcpServers([]);
    expect(config.getExcludedMcpServers()).toEqual(['docs*']);
  });

  it('preflights all live configs before changing either writable scope', () => {
    const { settings, config } = fixture([], ['docs']);
    const second = fixture([], ['docs'], { flags: ['docs'] }).config;
    expect(() =>
      enableMcpServer(settings, 'docs', [
        { config, settings },
        { config: second, settings },
      ]),
    ).toThrow('Cannot enable');
    expect(settings.user.settings.mcp?.excluded).toEqual(['docs']);
    expect(config.isMcpServerDisabled('docs')).toBe(true);
    expect(second.isMcpServerDisabled('docs')).toBe(true);
  });

  it('preserves a runtime-only exclusion without a settings source', () => {
    const { settings, config } = fixture([], ['docs']);
    config.setExcludedMcpServers(['docs', 'docs*']);
    expect(() =>
      enableMcpServer(settings, 'docs', [{ config, settings }]),
    ).toThrow('runtime (docs*)');
    expect(settings.user.settings.mcp?.excluded).toEqual(['docs']);
    expect(config.getExcludedMcpServers()).toEqual(['docs', 'docs*']);
  });

  it('does not inject one workspace policy into another live config', () => {
    const first = fixture([], ['docs'], { workspace: ['workspace-a-only'] });
    const second = fixture([], ['docs'], { workspace: ['workspace-b-only'] });
    second.settings.user.path = first.settings.user.path;
    enableMcpServer(first.settings, 'docs', [first, second]);
    expect(second.config.getExcludedMcpServers()).toEqual(['workspace-b-only']);
  });

  it('ignores a workspace policy that trust excludes from runtime settings', () => {
    const { settings, config } = fixture([], ['docs'], {
      workspace: ['*'],
      trusted: false,
    });
    enableMcpServer(settings, 'docs', [{ config, settings }]);
    expect(config.isMcpServerDisabled('docs')).toBe(false);
    expect(settings.workspace.settings.mcp?.excluded).toEqual(['*']);
  });

  it('preserves another workspace exact-name policy when a shared user entry is cleared', () => {
    const first = fixture([], ['docs']);
    const second = fixture([], ['docs'], { workspace: ['docs'] });
    second.settings.user.path = first.settings.user.path;
    enableMcpServer(first.settings, 'docs', [first, second]);
    expect(first.config.isMcpServerDisabled('docs')).toBe(false);
    expect(second.config.isMcpServerDisabled('docs')).toBe(true);
    expect(second.settings.workspace.settings.mcp?.excluded).toEqual(['docs']);
  });

  it('clears the selected extension preference even when a user server shadows its name', () => {
    const { settings, config } = fixture([], []);
    const setMcpServerDisabled = vi.fn();
    vi.spyOn(config, 'getExtensionManager').mockReturnValue({
      setMcpServerDisabled,
    } as never);
    enableMcpServer(settings, 'docs', [{ config, settings }], 'bundled-owner');
    expect(setMcpServerDisabled).toHaveBeenCalledWith(
      'bundled-owner',
      'docs',
      false,
    );
  });

  it('does not clear an extension preference before exclusion preflight succeeds', () => {
    const { settings, config } = fixture([], ['*']);
    const setMcpServerDisabled = vi.fn();
    vi.spyOn(config, 'getExtensionManager').mockReturnValue({
      setMcpServerDisabled,
    } as never);
    expect(() =>
      enableMcpServer(
        settings,
        'docs',
        [{ config, settings }],
        'bundled-owner',
      ),
    ).toThrow('Cannot enable');
    expect(setMcpServerDisabled).not.toHaveBeenCalled();
  });

  it('permits scoped progress when both writable scopes exclude the exact name', () => {
    const { settings } = fixture([], ['docs'], { workspace: ['docs'] });
    const plan = planMcpServerEnable(settings, 'docs', [SettingScope.User]);
    expect(plan.blocking).toEqual([]);
    expect(plan.updates).toEqual([{ scope: SettingScope.User, value: [] }]);
    expect(plan.remaining).toEqual([
      { scope: SettingScope.Workspace, pattern: 'docs' },
    ]);
  });

  it('does not mistake a wildcard-bearing server name for an exact policy', () => {
    const { settings } = fixture([], ['docs*']);
    expect(planMcpServerEnable(settings, 'docs*').blocking).toEqual([
      { scope: SettingScope.User, pattern: 'docs*' },
    ]);
  });
});
