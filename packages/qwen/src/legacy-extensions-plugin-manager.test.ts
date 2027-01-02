/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadAllPluginCommands,
  substituteArguments,
  type AdditionalPluginLoadOptions,
  type AdditionalPluginLoadResult,
  type InstalledPluginsState,
  type LoadedPlugin,
  type PluginManagerHost,
  type PluginManagerSettingsStore,
} from '@qwen-code/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQwenFramework } from './framework-factory.js';
import {
  QwenPluginManager,
  createQwenPluginManager,
} from './legacy-extensions-plugin-manager.js';

function createHost(
  cwd: string,
  overrides?: Partial<PluginManagerSettingsStore>,
): PluginManagerHost {
  const settings: PluginManagerSettingsStore = {
    getEnabledPlugins: () => [],
    getDisabledPlugins: () => [],
    getPluginsSettings: () => ({}),
    setPluginEnabled: () => false,
    getMergedSettings: () => ({}),
    getScopedEnabledPlugins: () => ({}),
    getScopedExtraKnownMarketplaces: () => ({}),
    patchScopedEnabledPlugins: () => false,
    ...overrides,
  };
  return { settings, cwd };
}

function loadAdditional(
  manager: ReturnType<typeof createQwenPluginManager>,
  state: InstalledPluginsState,
  options: Partial<AdditionalPluginLoadOptions> = {},
): Promise<AdditionalPluginLoadResult> {
  return (
    manager as unknown as {
      loadAdditionalPlugins: (
        s: InstalledPluginsState,
        o: AdditionalPluginLoadOptions,
      ) => Promise<AdditionalPluginLoadResult>;
    }
  ).loadAdditionalPlugins(state, {
    disabledIds: new Set(),
    purpose: 'session',
    blockedMarketplaces: new Set(),
    ...options,
  });
}

function selectDisableAll(
  manager: ReturnType<typeof createQwenPluginManager>,
  plugins: readonly LoadedPlugin[],
  state: InstalledPluginsState = { version: 2, plugins: {} },
): { pluginIds: string[]; skippedLocked: number } {
  return (
    manager as unknown as {
      getDisableAllCandidates: (
        p: readonly LoadedPlugin[],
        s: InstalledPluginsState,
      ) => { pluginIds: string[]; skippedLocked: number };
    }
  ).getDisableAllCandidates(plugins, state);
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
    vi.unstubAllEnvs();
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
    writeFileSync(join(extDir, '..DOT.md'), '# Leading dotdot file\n');
    // Materialize the traversal target so the containment guard is truly exercised.
    writeFileSync(join(extensionsDir, 'escape.md'), '# Outside\n');
    writeFileSync(
      join(extDir, 'qwen-extension.json'),
      JSON.stringify({
        name: 'demo-ext',
        version: '1.2.3',
        description: 'Legacy extension',
        contextFileName: ['GUIDE.md', '..DOT.md', '../escape.md'],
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
    const result = await loadAdditional(manager, { version: 2, plugins: {} });

    expect(result.errors).toEqual([]);
    expect(result.plugins).toHaveLength(1);
    const [plugin] = result.plugins;
    expect(plugin!.name).toBe('demo-ext');
    expect(plugin!.manifest.version).toBe('1.2.3');
    expect(plugin!.manifest.description).toBe('Legacy extension');
    expect(plugin!.skillsPath).toBe(join(extDir, 'skills'));
    expect(plugin!.commandsPath).toBe(join(extDir, 'commands'));
    expect(plugin!.rulesPaths).toEqual([
      join(extDir, 'GUIDE.md'),
      join(extDir, '..DOT.md'),
    ]);
    expect(plugin!.mcpServers?.['demo']?.args).toEqual([`${extDir}/server.js`]);
  });

  it('defaults context files to QWEN.md and AGENTS.md when omitted or empty, and warns on non-.md context files', async () => {
    const extDir = join(extensionsDir, 'agents-context-ext');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, 'AGENTS.md'), '# Agents\n');
    writeFileSync(
      join(extDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'agents-context-ext', contextFileName: [] }),
    );

    const txtExtDir = join(extensionsDir, 'txt-context-ext');
    mkdirSync(txtExtDir, { recursive: true });
    writeFileSync(join(txtExtDir, 'context.txt'), 'plain text\n');
    writeFileSync(
      join(txtExtDir, 'qwen-extension.json'),
      JSON.stringify({
        name: 'txt-context-ext',
        contextFileName: 'context.txt',
      }),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const result = await loadAdditional(manager, { version: 2, plugins: {} });

    const agentsExt = result.plugins.find(
      (p) => p.name === 'agents-context-ext',
    );
    expect(agentsExt?.rulesPaths).toEqual([join(extDir, 'AGENTS.md')]);

    const txtExt = result.plugins.find((p) => p.name === 'txt-context-ext');
    expect(txtExt?.rulesPaths).toBeUndefined();
    expect(txtExt?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'component-load-failed',
          component: 'rules',
          path: join(txtExtDir, 'context.txt'),
        }),
      ]),
    );
  });

  it('matches canonical realpath workspace overrides and treats ? literally without backtracking', async () => {
    const realWorkspace = join(root, 'real-repo');
    const linkWorkspace = join(root, 'link-repo');
    const whatXWorkspace = join(root, 'whatX');
    mkdirSync(realWorkspace, { recursive: true });
    mkdirSync(whatXWorkspace, { recursive: true });
    symlinkSync(realWorkspace, linkWorkspace, 'dir');

    const extDir = join(extensionsDir, 'demo-ext');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      join(extDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'demo-ext', version: '0.1.0' }),
    );

    const canonicalReal = realpathSync.native(realWorkspace);
    writeFileSync(
      join(extensionsDir, 'extension-enablement.json'),
      JSON.stringify({
        'demo-ext': {
          overrides: [
            `!${canonicalReal}/*`,
            `!${join(root, 'what?')}/*`,
            '!/*a*a*a*a*a*a*a*b/*',
          ],
        },
      }),
    );

    const symlinkResult = await loadAdditional(
      createQwenPluginManager(createHost(linkWorkspace), { extensionsDir }),
      { version: 2, plugins: {} },
    );
    expect(symlinkResult.plugins).toEqual([]);
    expect(symlinkResult.errors).toEqual([]);

    const managementResult = await loadAdditional(
      createQwenPluginManager(createHost(linkWorkspace), { extensionsDir }),
      { version: 2, plugins: {} },
      { purpose: 'management' },
    );
    expect(managementResult.plugins).toHaveLength(1);
    expect(managementResult.plugins[0]!.enabled).toBe(false);

    // `?` in override must match literally, not `whatX`.
    const questionResult = await loadAdditional(
      createQwenPluginManager(createHost(whatXWorkspace), { extensionsDir }),
      { version: 2, plugins: {} },
    );
    expect(questionResult.plugins).toHaveLength(1);

    // Multi-`*` pattern must finish quickly without catastrophic backtracking.
    const longWorkspace = join(root, 'a'.repeat(50));
    mkdirSync(longWorkspace, { recursive: true });
    const start = Date.now();
    const fastResult = await loadAdditional(
      createQwenPluginManager(createHost(longWorkspace), { extensionsDir }),
      { version: 2, plugins: {} },
    );
    expect(Date.now() - start).toBeLessThan(200);
    expect(fastResult.plugins).toHaveLength(1);
  });

  it('loads inline hooks, bare hooks/hooks.json, manifest resource paths, and applies skillStates default-off filtering', async () => {
    const extDir = join(extensionsDir, 'hook-ext');
    mkdirSync(join(extDir, 'skills', 'enabled-skill'), { recursive: true });
    mkdirSync(join(extDir, 'skills', 'disabled-skill'), { recursive: true });
    mkdirSync(join(extDir, 'custom-agents'), { recursive: true });
    writeFileSync(
      join(extDir, 'skills', 'enabled-skill', 'SKILL.md'),
      '---\nname: enabled-skill\n---\n# Enabled\n',
    );
    writeFileSync(
      join(extDir, 'skills', 'disabled-skill', 'SKILL.md'),
      '---\nname: disabled-skill\n---\n# Disabled\n',
    );
    writeFileSync(join(extDir, 'custom-agents', 'helper.md'), '# Agent\n');
    writeFileSync(
      join(extDir, 'qwen-extension.json'),
      JSON.stringify({
        name: 'hook-ext',
        version: '1.0.0',
        agents: 'custom-agents',
        skillStates: { 'disabled-skill': false },
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                { type: 'command', command: '${extensionPath}/guard.sh' },
              ],
            },
          ],
        },
      }),
    );

    const bareExtDir = join(extensionsDir, 'bare-hooks-ext');
    mkdirSync(join(bareExtDir, 'hooks'), { recursive: true });
    writeFileSync(
      join(bareExtDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        PreToolUse: [
          {
            matcher: 'Edit',
            hooks: [{ type: 'command', command: '${extensionPath}/check.sh' }],
          },
        ],
      }),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const result = await loadAdditional(manager, { version: 2, plugins: {} });

    expect(result.errors).toEqual([]);
    const hookExt = result.plugins.find((p) => p.name === 'hook-ext');
    expect(hookExt?.hooksConfig?.PreToolUse).toEqual([
      {
        matcher: 'Bash',
        hooks: [{ type: 'command', command: `${extDir}/guard.sh` }],
      },
    ]);
    expect(hookExt?.skillsPath).toBeUndefined();
    expect(hookExt?.skillsPaths).toEqual([
      join(extDir, 'skills', 'enabled-skill'),
    ]);
    expect(hookExt?.agentsPaths).toEqual([join(extDir, 'custom-agents')]);

    const bareExt = result.plugins.find((p) => p.name === 'bare-hooks-ext');
    expect(bareExt?.hooksConfig?.PreToolUse).toEqual([
      {
        matcher: 'Edit',
        hooks: [{ type: 'command', command: `${bareExtDir}/check.sh` }],
      },
    ]);
    expect(bareExt?.warnings).toBeUndefined();
  });

  it('resolves linked 0.x extensions via .qwen-extension-install.json and reports broken link targets', async () => {
    const realDir = join(root, 'linked-source-ext');
    mkdirSync(join(realDir, 'skills', 'x'), { recursive: true });
    writeFileSync(join(realDir, 'skills', 'x', 'SKILL.md'), '# Linked skill\n');
    writeFileSync(
      join(realDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'my-ext', version: '1.2.3' }),
    );

    const linkedSidecarDir = join(extensionsDir, 'linked');
    mkdirSync(linkedSidecarDir, { recursive: true });
    writeFileSync(
      join(linkedSidecarDir, '.qwen-extension-install.json'),
      JSON.stringify({ type: 'link', source: realDir }),
    );

    const brokenSidecarDir = join(extensionsDir, 'broken-link');
    mkdirSync(brokenSidecarDir, { recursive: true });
    writeFileSync(
      join(brokenSidecarDir, '.qwen-extension-install.json'),
      JSON.stringify({ type: 'link', source: join(root, 'missing-target') }),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const result = await loadAdditional(manager, { version: 2, plugins: {} });

    expect(result.plugins).toHaveLength(1);
    expect(result.plugins[0]!.name).toBe('my-ext');
    expect(result.plugins[0]!.skillsPath).toBe(join(realDir, 'skills'));
    expect(result.plugins[0]!.manifest.version).toBe('1.2.3');
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'generic-error',
          plugin: 'broken-link',
        }),
      ]),
    );
  });

  it('translates legacy {{args}} and !{...} command syntax for kernel plugin command execution', async () => {
    const extDir = join(extensionsDir, 'cmd-ext');
    mkdirSync(join(extDir, 'commands', 'fs'), { recursive: true });
    writeFileSync(
      join(extDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'cmd-ext', version: '1.0.0' }),
    );
    writeFileSync(
      join(extDir, 'commands', 'fs', 'grep-code.md'),
      [
        '---',
        'description: Search repository',
        '---',
        'Please summarize the findings for the pattern `{{args}}`.',
        '',
        'Search Results:',
        '!{grep -r {{args}} .}',
        "Fields: !{jq '{a: .b}' {{args}}}",
        'Backtick: !{echo `date`}',
      ].join('\n'),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const result = await loadAdditional(manager, { version: 2, plugins: {} });
    expect(result.errors).toEqual([]);
    expect(result.plugins).toHaveLength(1);

    const commands = loadAllPluginCommands(result.plugins);
    expect(commands).toHaveLength(1);
    expect(commands[0]!.name).toBe('cmd-ext:fs:grep-code');
    expect(commands[0]!.description).toBe('Search repository');

    const resolved = substituteArguments(commands[0]!.content, 'foo', true);
    expect(resolved).toContain('`foo`');
    expect(resolved).toContain('!`grep -r foo .`');
    expect(resolved).toContain("!`jq '{a: .b}' foo`");
    expect(resolved).toContain('```!\necho `date`\n```');
    expect(resolved).not.toContain('{{args}}');
    expect(resolved).not.toContain('!{');
    expect(resolved).not.toContain('ARGUMENTS:');
  });

  it('discovers convention-only extensions (workflows/) and honors manifest name different from directory name', async () => {
    const workflowsOnlyDir = join(extensionsDir, 'workflow-only');
    mkdirSync(join(workflowsOnlyDir, 'workflows'), { recursive: true });
    writeFileSync(
      join(workflowsOnlyDir, 'workflows', 'deploy.md'),
      '# Deploy\n',
    );

    const renamedDir = join(extensionsDir, 'dir-name');
    mkdirSync(renamedDir, { recursive: true });
    writeFileSync(
      join(renamedDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'manifest-name', version: '1.0.0' }),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const result = await loadAdditional(manager, { version: 2, plugins: {} });
    expect(result.errors).toEqual([]);
    expect(result.plugins.map((p) => p.name).sort()).toEqual([
      'manifest-name',
      'workflow-only',
    ]);
    const wf = result.plugins.find((p) => p.name === 'workflow-only');
    expect(wf?.workflowsPath).toBe(join(workflowsOnlyDir, 'workflows'));
  });

  it('clears pendingRemoval/needsReload in buildRuntimeItems and excludes legacy extensions from disableAll', async () => {
    const extDir = join(extensionsDir, 'runtime-ext');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      join(extDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'runtime-ext', version: '0.5.0' }),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const loaded = await loadAdditional(manager, { version: 2, plugins: {} });
    expect(loaded.plugins).toHaveLength(1);

    const runtimeItems = manager.buildRuntimeItems({
      runtimePlugins: loaded.plugins,
      pluginErrors: [],
      installedState: { version: 2, plugins: {} },
      cwd: workspace,
    });
    const item = runtimeItems.find(
      (entry) => entry.id === 'plugin-runtime-ext',
    );
    expect(item?.type).toBe('plugin');
    if (item?.type === 'plugin') {
      expect(item.pendingRemoval).toBe(false);
      expect(item.needsReload).toBe(false);
      expect(item.canToggle).toBe(false);
      expect(item.installScope).toBe('user');
    }

    const disableAll = selectDisableAll(manager, loaded.plugins);
    expect(disableAll.pluginIds).toEqual([]);
  });

  it('validates inline mcpServers, honors extension-preferences.json disabledMcpServers, and preserves $-patterns in paths', async () => {
    const dollarRoot = join(root, 'a$$b');
    const dollarExtDir = join(dollarRoot, 'extensions');
    const extDir = join(dollarExtDir, 'mcp-ext');
    mkdirSync(extDir, { recursive: true });
    // UTF-8 BOM prefixed manifest
    writeFileSync(
      join(extDir, 'qwen-extension.json'),
      `\uFEFF${JSON.stringify({
        name: 'mcp-ext',
        version: '2.0.0',
        mcpServers: {
          kept: { command: 'node', args: ['${extensionPath}/run.js'] },
          disabledOne: { command: 'node', args: ['disabled.js'] },
          badArgs: { command: 'node', args: 'not-an-array' },
        },
      })}`,
    );
    writeFileSync(
      join(dollarExtDir, 'extension-preferences.json'),
      JSON.stringify({
        disabledMcpServers: { 'mcp-ext': ['disabledOne'] },
      }),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir: dollarExtDir,
    });
    const result = await loadAdditional(manager, { version: 2, plugins: {} });
    expect(result.errors).toEqual([]);
    expect(result.plugins).toHaveLength(1);
    const [plugin] = result.plugins;
    expect(plugin!.manifest.version).toBe('2.0.0');
    expect(Object.keys(plugin!.mcpServers ?? {})).toEqual(['kept']);
    expect(plugin!.mcpServers?.['kept']?.args).toEqual([`${extDir}/run.js`]);
    expect(plugin!.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'mcp-config-invalid',
          serverName: 'badArgs',
        }),
      ]),
    );
  });

  it('scopes native-plugin collision guard to active non-managed installations and respects disabledIds', async () => {
    const activeCollisionDir = join(extensionsDir, 'active-native');
    const otherProjectDir = join(extensionsDir, 'other-project-ext');
    const managedOnlyDir = join(extensionsDir, 'managed-only-ext');
    const settingsDisabledDir = join(extensionsDir, 'settings-disabled');
    for (const [dir, name] of [
      [activeCollisionDir, 'active-native'],
      [otherProjectDir, 'other-project-ext'],
      [managedOnlyDir, 'managed-only-ext'],
      [settingsDisabledDir, 'settings-disabled'],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'qwen-extension.json'),
        JSON.stringify({ name, version: '0.1.0' }),
      );
    }

    const state: InstalledPluginsState = {
      version: 2,
      plugins: {
        'active-native@official': [
          {
            scope: 'user',
            installPath: '/plugins/active-native',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            lastUpdated: '2026-01-01T00:00:00.000Z',
          },
        ],
        'other-project-ext@official': [
          {
            scope: 'project',
            projectPath: join(root, 'unrelated-repo'),
            installPath: '/plugins/other-project-ext',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            lastUpdated: '2026-01-01T00:00:00.000Z',
          },
        ],
        'managed-only-ext@official': [
          {
            scope: 'managed',
            installPath: '/plugins/managed-only-ext',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            lastUpdated: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    };

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const result = await loadAdditional(manager, state, {
      disabledIds: new Set(['settings-disabled@qwen-extensions']),
    });

    expect(result.errors).toEqual([]);
    expect(result.plugins.map((p) => p.name).sort()).toEqual([
      'managed-only-ext',
      'other-project-ext',
    ]);
  });

  it('reports malformed qwen-extension.json and fails closed on corrupt extension-enablement.json', async () => {
    const brokenManifestDir = join(extensionsDir, 'broken-manifest');
    mkdirSync(brokenManifestDir, { recursive: true });
    writeFileSync(join(brokenManifestDir, 'qwen-extension.json'), '{bad json');

    const goodDir = join(extensionsDir, 'good-ext');
    mkdirSync(goodDir, { recursive: true });
    writeFileSync(
      join(goodDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'good-ext', version: '0.1.0' }),
    );

    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir,
    });
    const parseErrResult = await loadAdditional(manager, {
      version: 2,
      plugins: {},
    });
    expect(parseErrResult.plugins.map((p) => p.name)).toEqual(['good-ext']);
    expect(parseErrResult.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'manifest-parse-error',
          plugin: 'broken-manifest',
        }),
      ]),
    );

    // Corrupt extension-enablement.json must fail closed for all legacy extensions.
    writeFileSync(
      join(extensionsDir, 'extension-enablement.json'),
      '{not-valid-json',
    );
    const corruptEnablementResult = await loadAdditional(manager, {
      version: 2,
      plugins: {},
    });
    expect(corruptEnablementResult.plugins).toEqual([]);
    expect(corruptEnablementResult.errors).toHaveLength(1);
  });

  it('returns empty cleanly when the extensions directory does not exist', async () => {
    const manager = createQwenPluginManager(createHost(workspace), {
      extensionsDir: join(root, 'missing-extensions'),
    });
    const result = await loadAdditional(manager, { version: 2, plugins: {} });
    expect(result.plugins).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it.each([
    'tui',
    'acp',
    'sdk',
    'headless',
    'daemon',
    'remoteWorker',
    'command',
  ] as const)(
    'wires QwenPluginManager via createQwenFramework in %s mode',
    async (mode) => {
      vi.stubEnv('QWEN_HOME', join(root, '.qwen'));
      const framework = await createQwenFramework(
        new AbortController().signal,
        {} as Parameters<typeof createQwenFramework>[1],
        mode,
        { workspaceRoot: workspace, argv: {} } as Parameters<
          typeof createQwenFramework
        >[3],
      );
      const host = createHost(workspace);
      expect(framework.createPluginManager(host)).toBeInstanceOf(
        QwenPluginManager,
      );
      expect(framework.pluginManagerFactory(host)).toBeInstanceOf(
        QwenPluginManager,
      );
    },
    30_000,
  );
});
