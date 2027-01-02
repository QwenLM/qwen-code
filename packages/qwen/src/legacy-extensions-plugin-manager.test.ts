/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  InstalledPluginsState,
  PluginManagerHost,
  PluginManagerSettingsStore,
} from '@qwen-code/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QwenPluginManager,
  createQwenPluginManager,
} from './legacy-extensions-plugin-manager.js';

function createHost(cwd: string): PluginManagerHost {
  const settings: PluginManagerSettingsStore = {
    getEnabledPlugins: () => ({}),
    getExtraKnownMarketplaces: () => ({}),
    getMergedSettings: () => ({}),
    getScopedEnabledPlugins: () => ({}),
    getScopedExtraKnownMarketplaces: () => ({}),
    patchScopedEnabledPlugins: () => true,
  };
  return { settings, cwd };
}

describe('QwenPluginManager (~/.qwen/extensions bridge)', () => {
  let root: string;
  let extensionsDir: string;
  let workspace: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qwen-legacy-ext-bridge-'));
    extensionsDir = join(root, '.qwen', 'extensions');
    workspace = join(root, 'repo');
    mkdirSync(extensionsDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('loads 0.x extensions with skills, commands, inline mcpServers, and contained context files', async () => {
    const extDir = join(extensionsDir, 'demo-ext');
    mkdirSync(join(extDir, 'skills', 'helper'), { recursive: true });
    mkdirSync(join(extDir, 'commands'), { recursive: true });
    writeFileSync(join(extDir, 'skills', 'helper', 'SKILL.md'), '# Helper\n');
    writeFileSync(join(extDir, 'commands', 'ping.md'), 'Ping\n');
    writeFileSync(join(extDir, 'GUIDE.md'), '# Context\n');
    writeFileSync(
      join(extDir, 'qwen-extension.json'),
      JSON.stringify({
        name: 'demo-ext',
        version: '1.2.3',
        description: 'Legacy extension',
        contextFileName: ['GUIDE.md', '../escape.md'],
        mcpServers: {
          demo: {
            command: 'node',
            args: ['${extensionPath}/server.js'],
          },
        },
      }),
    );

    const manager = new QwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const result = await (
      manager as unknown as {
        loadAdditionalPlugins: (
          state: InstalledPluginsState,
          options: {
            disabledIds: ReadonlySet<string>;
            purpose: 'session' | 'management';
            blockedMarketplaces: ReadonlySet<string>;
          },
        ) => Promise<{
          plugins: Array<{
            name: string;
            skillsPath?: string;
            commandsPath?: string;
            rulesPaths?: string[];
            mcpServers?: Record<string, { args?: string[] }>;
            manifest: { version?: string; description?: string };
          }>;
          errors: unknown[];
        }>;
      }
    ).loadAdditionalPlugins(
      { version: 2, plugins: {} },
      {
        disabledIds: new Set(),
        purpose: 'session',
        blockedMarketplaces: new Set(),
      },
    );

    expect(result.errors).toEqual([]);
    expect(result.plugins).toHaveLength(1);
    const [plugin] = result.plugins;
    expect(plugin!.name).toBe('demo-ext');
    expect(plugin!.manifest.version).toBe('1.2.3');
    expect(plugin!.manifest.description).toBe('Legacy extension');
    expect(plugin!.skillsPath).toBe(join(extDir, 'skills'));
    expect(plugin!.commandsPath).toBe(join(extDir, 'commands'));
    expect(plugin!.rulesPaths).toEqual([join(extDir, 'GUIDE.md')]);
    expect(plugin!.mcpServers?.['demo']?.args).toEqual([`${extDir}/server.js`]);
  });

  it('respects extension-enablement.json workspace disable overrides and skips native plugin collisions', async () => {
    const disabledDir = join(extensionsDir, 'disabled-ext');
    const nativeCollisionDir = join(extensionsDir, 'native-ext');
    mkdirSync(disabledDir, { recursive: true });
    mkdirSync(nativeCollisionDir, { recursive: true });
    writeFileSync(
      join(disabledDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'disabled-ext', version: '0.1.0' }),
    );
    writeFileSync(
      join(nativeCollisionDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'native-ext', version: '0.1.0' }),
    );
    writeFileSync(
      join(extensionsDir, 'extension-enablement.json'),
      JSON.stringify({
        'disabled-ext': { overrides: [`!${workspace}/*`] },
      }),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const state: InstalledPluginsState = {
      version: 2,
      plugins: {
        'native-ext@official': [],
      },
    };
    const result = await (
      manager as unknown as {
        loadAdditionalPlugins: (
          s: InstalledPluginsState,
          o: {
            disabledIds: ReadonlySet<string>;
            purpose: 'session' | 'management';
            blockedMarketplaces: ReadonlySet<string>;
          },
        ) => Promise<{ plugins: unknown[]; errors: unknown[] }>;
      }
    ).loadAdditionalPlugins(state, {
      disabledIds: new Set(),
      purpose: 'session',
      blockedMarketplaces: new Set(),
    });

    expect(result.plugins).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('returns empty cleanly when the extensions directory does not exist', async () => {
    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir: join(root, 'missing-extensions'),
    });
    const result = await (
      manager as unknown as {
        loadAdditionalPlugins: (
          s: InstalledPluginsState,
          o: {
            disabledIds: ReadonlySet<string>;
            purpose: 'session' | 'management';
            blockedMarketplaces: ReadonlySet<string>;
          },
        ) => Promise<{ plugins: unknown[]; errors: unknown[] }>;
      }
    ).loadAdditionalPlugins(
      { version: 2, plugins: {} },
      {
        disabledIds: new Set(),
        purpose: 'session',
        blockedMarketplaces: new Set(),
      },
    );
    expect(result.plugins).toEqual([]);
    expect(result.errors).toEqual([]);
  });
});
