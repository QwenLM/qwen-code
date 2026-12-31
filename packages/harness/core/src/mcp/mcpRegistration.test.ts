/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The registration factory is the single production point for settings-backed
 * and dynamic MCP registrations. Raw (prewarm) and normalized+tagged (session)
 * readings of one server must produce identical key / rootsDir / config, or the
 * pool treats them as different connections and resets park state.
 */

import { describe, expect, it } from 'vitest';
import { createMcpRegistration, createPluginMcpRegistrations } from './mcpRegistration.js';
import { pluginMcpRegistrations } from './pluginMcpRegistrations.js';
import { toMcpPluginOwner } from '../plugins/management/pluginMcpOwner.js';
import { applyPluginConfigsToPlugins } from '../plugins/configuration/pluginConfigSubstitution.js';
import type { LoadedPlugin } from '../plugins/types.js';
import { ENV_PLUGIN_ROOT } from '../config/brand.js';
import type { MCPServerConfig } from './mcpServerConfig.js';

const cwd = '/proj';

describe('createMcpRegistration canonical unity', () => {
  it('raw user reading and normalized+tagged session reading agree', () => {
    const raw = { command: 'node', args: ['s.js'], type: 'stdio' } as unknown as MCPServerConfig;
    const session = { command: 'node', args: ['s.js'], scope: 'user' } as MCPServerConfig;
    const prewarm = createMcpRegistration('srv', raw, {
      cwd,
      defaultScope: 'user',
    });
    const fromSession = createMcpRegistration('srv', session, { cwd });
    expect(prewarm.key).toEqual(fromSession.key);
    expect(prewarm.rootsDir).toBe(fromSession.rootsDir);
    // Config keeps the caller's scope spelling; only type is canonicalized.
    expect(prewarm.config).toEqual({ command: 'node', args: ['s.js'] });
    expect(fromSession.config).toEqual({
      command: 'node',
      args: ['s.js'],
      scope: 'user',
    });
  });

  it('type aliases normalize to the same connection', () => {
    const alias = createMcpRegistration(
      'srv',
      { url: 'http://x', type: 'streamable-http' } as unknown as MCPServerConfig,
      { cwd, defaultScope: 'user' },
    );
    const canonical = createMcpRegistration(
      'srv',
      { url: 'http://x', type: 'http' } as MCPServerConfig,
      { cwd, defaultScope: 'user' },
    );
    expect(alias.config).toEqual(canonical.config);
  });

  it('flag injections with identical config share a key regardless of scope tag', () => {
    const a = createMcpRegistration(
      'srv',
      { command: 'node', scope: 'flag' } as MCPServerConfig,
      { cwd, configPath: '/proj/.mcp.json' },
    );
    const b = createMcpRegistration(
      'srv',
      { command: 'node' } as MCPServerConfig,
      { cwd, configPath: '/proj/.mcp.json', defaultScope: 'flag' },
    );
    expect(a.key).toEqual(b.key);
  });

  it('user and project readings of one name stay distinct servers', () => {
    const user = createMcpRegistration(
      'srv',
      { command: 'node' } as MCPServerConfig,
      { cwd, defaultScope: 'user' },
    );
    const project = createMcpRegistration(
      'srv',
      { command: 'node' } as MCPServerConfig,
      { cwd, defaultScope: 'project' },
    );
    expect(user.key).not.toEqual(project.key);
  });

  it('project/local registrations share a key only when effective configs match', () => {
    const fromDaemon = createMcpRegistration(
      'srv',
      { command: 'node', scope: 'project' } as MCPServerConfig,
      { cwd },
    );
    const fromSessionSame = createMcpRegistration(
      'srv',
      { command: 'node', scope: 'project' } as MCPServerConfig,
      { cwd },
    );
    const fromSessionOther = createMcpRegistration(
      'srv',
      { command: 'other-node', scope: 'local' } as MCPServerConfig,
      { cwd },
    );
    expect(fromDaemon.key).toEqual(fromSessionSame.key);
    expect(fromDaemon.key).not.toEqual(fromSessionOther.key);
  });
});

describe('plugin registration convergence (prewarm vs session)', () => {
  function makePlugin(): LoadedPlugin {
    return {
      name: 'office-excel',
      source: 'qoder-marketplace',
      path: '/plugins/office-excel/0.1.2',
      enabled: true,
      manifest: { version: '0.1.2' },
      mcpServers: {
        'office-excel': {
          command: 'node',
          args: ['s.cjs'],
          env: { ROOT: `\${${ENV_PLUGIN_ROOT}}` },
          qoder_url: `\${${ENV_PLUGIN_ROOT}}/mcp`,
        },
      },
    } as unknown as LoadedPlugin;
  }
  const stringFields = ['qoder_url'];

  it('prewarm and session resolve one plugin to one pool key', () => {
    // Session path: substitution applied by the session runtime, then projected.
    const sessionPlugin = makePlugin();
    applyPluginConfigsToPlugins([sessionPlugin], undefined, stringFields);
    const sessionRegs = pluginMcpRegistrations(
      toMcpPluginOwner(sessionPlugin),
      sessionPlugin.path,
    );
    // Prewarm path: single factory with the SAME substitution parameters.
    const prewarmRegs = createPluginMcpRegistrations(makePlugin(), {
      stringFields,
      defaultRootsDir: '/plugins/office-excel/0.1.2',
    });
    expect(prewarmRegs.map((r) => r.key)).toEqual(sessionRegs.map((r) => r.key));
    expect(prewarmRegs.map((r) => r.config)).toEqual(
      sessionRegs.map((r) => r.config),
    );
  });

  it('different substitution parameters yield different keys (isolation preserved)', () => {
    const withEnv = createPluginMcpRegistrations(makePlugin(), {
      stringFields,
      defaultRootsDir: '/plugins/office-excel/0.1.2',
    });
    const withoutEnv = createPluginMcpRegistrations(makePlugin(), {
      stringFields: [],
      defaultRootsDir: '/plugins/office-excel/0.1.2',
    });
    expect(withEnv[0]!.key).not.toEqual(withoutEnv[0]!.key);
  });

  it('version bump changes the plugin pool key', () => {
    const a = createPluginMcpRegistrations(makePlugin(), {
      stringFields,
      defaultRootsDir: '/plugins/office-excel/0.1.2',
    });
    const bumped = makePlugin();
    bumped.manifest.version = '0.1.3';
    bumped.path = '/plugins/office-excel/0.1.3';
    const b = createPluginMcpRegistrations(bumped, {
      stringFields,
      defaultRootsDir: bumped.path,
    });
    expect(a[0]!.key).not.toEqual(b[0]!.key);
  });
});