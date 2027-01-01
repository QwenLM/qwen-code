/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { LoadedPlugin } from '../types.js';
import { getLoadedPluginId } from './pluginDependencies.js';
import { toMcpPluginOwner } from './pluginMcpOwner.js';

function plugin(overrides: Partial<LoadedPlugin> = {}): LoadedPlugin {
  return {
    name: 'demo',
    source: 'market',
    path: '/plugins/demo',
    manifest: { name: 'demo', version: '0.1.7' },
    mcpServers: { first: { url: 'https://mcp.example.com/mcp' } },
    ...overrides,
  } as LoadedPlugin;
}

describe('toMcpPluginOwner', () => {
  it('projects the loader identity, version, and the declared servers', () => {
    const loaded = plugin();

    expect(toMcpPluginOwner(loaded)).toEqual({
      name: 'demo',
      path: '/plugins/demo',
      mcpServers: { first: { url: 'https://mcp.example.com/mcp' } },
      id: getLoadedPluginId(loaded),
      version: '0.1.7',
    });
  });

  it('omits the version when the manifest has none', () => {
    const loaded = plugin({
      manifest: { name: 'demo' } as LoadedPlugin['manifest'],
    });

    expect(toMcpPluginOwner(loaded)).not.toHaveProperty('version');
  });

  it('keeps a plugin without MCP servers valid for an owner', () => {
    const loaded = plugin({ mcpServers: undefined });

    expect(toMcpPluginOwner(loaded).mcpServers).toBeUndefined();
  });
});
