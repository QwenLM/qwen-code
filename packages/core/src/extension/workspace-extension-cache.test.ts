/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { MCPServerConfig } from '../config/mcp-server-config.js';
import { Storage } from '../config/storage.js';
import type {
  WorkspaceAutoMemoryIndexSnapshot,
  WorkspaceSessionCache,
  WorkspaceSessionCacheKeyDimensions,
} from '../config/workspace-session-cache.js';
import type { HookConfig, HookDefinition } from '../hooks/types.js';
import { getAutoMemoryIndexPath, getAutoMemoryRoot } from '../memory/paths.js';
import { isPortableHook } from './agent-plugins-v1/hooks.js';
import { AGENT_PLUGIN_DRAFT_SCHEMA } from './agent-plugins-v1/manifest.js';
import { getSharedSkillWatcherCountForTesting } from '../skills/shared-skill-watcher.js';
import { SubagentError, SubagentErrorCode } from '../subagents/types.js';
import { ExtensionManager } from './extensionManager.js';
import {
  cloneExtensionForSnapshot,
  cloneMcpServersMap,
  type ExtensionManagerCacheSnapshot,
} from './workspace-extension-cache.js';

function createTempExtension(
  qwenHome: string,
  name: string,
  options: {
    version?: string;
    skillBody?: string;
    contextContent?: string;
    hookCommand?: string;
  } = {},
): string {
  const extDir = path.join(qwenHome, 'extensions', name);
  fs.mkdirSync(path.join(extDir, 'skills', `${name}-skill`), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(extDir, 'qwen-extension.json'),
    JSON.stringify({
      name,
      version: options.version ?? '1.0.0',
      contextFileName: 'QWEN.md',
      mcpServers: {
        demo: {
          command: 'node',
          args: ['server.js'],
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(extDir, 'skills', `${name}-skill`, 'SKILL.md'),
    `---\nname: ${name}-skill\ndescription: demo\n---\n${options.skillBody ?? 'v1'}\n`,
  );
  fs.writeFileSync(
    path.join(extDir, 'QWEN.md'),
    options.contextContent ?? 'context v1',
  );
  if (options.hookCommand) {
    fs.mkdirSync(path.join(extDir, 'hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [{ type: 'command', command: options.hookCommand }],
            },
          ],
        },
      }),
    );
  }
  return extDir;
}

describe('workspace extension cache & Config workspaceSessionCache integration', () => {
  let root: string;
  let qwenHome: string;
  let workspaceA: string;
  let workspaceB: string;
  let prevQwenHome: string | undefined;
  let prevRuntimeBaseDir: string;
  const activeConfigs: Config[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-ext-cache-'));
    qwenHome = path.join(root, 'qwen-home');
    workspaceA = path.join(root, 'ws-a');
    workspaceB = path.join(root, 'ws-b');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });
    prevQwenHome = process.env['QWEN_HOME'];
    prevRuntimeBaseDir = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(async () => {
    for (const cfg of activeConfigs.splice(0)) {
      await cfg.shutdown({ shutdownTelemetry: false }).catch(() => {});
    }
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    if (prevQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = prevQwenHome;
    }
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('hydrates a second ExtensionManager in the same workspace and invalidates on manifest, subresource, and mutation changes', async () => {
    const extDir = createTempExtension(qwenHome, 'alpha', {
      hookCommand: 'echo v1',
    });

    const mgr1 = new ExtensionManager({
      workspaceDir: workspaceA,
      isWorkspaceTrusted: true,
    });
    await mgr1.refreshCache();
    const snapshot = mgr1.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    // Same workspace hydrates cleanly without calling refreshCache.
    const mgr2 = new ExtensionManager({
      workspaceDir: workspaceA,
      isWorkspaceTrusted: true,
    });
    expect(mgr2.hydrateFromCacheSnapshot(snapshot!)).toBe(true);
    const loaded2 = mgr2.getLoadedExtensions();
    expect(loaded2).toHaveLength(1);
    expect(loaded2[0]!.name).toBe('alpha');
    expect(loaded2[0]!.skills?.[0]?.body.trim()).toBe('v1');
    expect(loaded2[0]!.contextFiles).toEqual([path.join(extDir, 'QWEN.md')]);

    // Different worktree cwd or untrusted workspace must NOT reuse snapshot.
    const mgrOtherCwd = new ExtensionManager({
      workspaceDir: workspaceB,
      isWorkspaceTrusted: true,
    });
    expect(mgrOtherCwd.hydrateFromCacheSnapshot(snapshot!)).toBe(false);

    const mgrUntrusted = new ExtensionManager({
      workspaceDir: workspaceA,
      isWorkspaceTrusted: false,
    });
    expect(mgrUntrusted.hydrateFromCacheSnapshot(snapshot!)).toBe(false);

    // Editing an extension SKILL.md invalidates the snapshot.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(
      path.join(extDir, 'skills', 'alpha-skill', 'SKILL.md'),
      '---\nname: alpha-skill\ndescription: demo\n---\nv2 updated\n',
    );
    const mgrAfterSkillEdit = new ExtensionManager({
      workspaceDir: workspaceA,
      isWorkspaceTrusted: true,
    });
    expect(mgrAfterSkillEdit.hydrateFromCacheSnapshot(snapshot!)).toBe(false);

    // Refresh & re-export, then edit hooks.json -> invalidates.
    await mgrAfterSkillEdit.refreshCache();
    const snapshot2 = mgrAfterSkillEdit.exportCacheSnapshot()!;
    expect(snapshot2).not.toBeNull();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(
      path.join(extDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: 'echo v2' }] }],
        },
      }),
    );
    const mgrAfterHookEdit = new ExtensionManager({
      workspaceDir: workspaceA,
      isWorkspaceTrusted: true,
    });
    expect(mgrAfterHookEdit.hydrateFromCacheSnapshot(snapshot2)).toBe(false);

    // Refresh & re-export, then edit manifest -> invalidates.
    await mgrAfterHookEdit.refreshCache();
    const snapshot3 = mgrAfterHookEdit.exportCacheSnapshot()!;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(
      path.join(extDir, 'qwen-extension.json'),
      JSON.stringify({
        name: 'alpha',
        version: '1.1.0',
        contextFileName: 'QWEN.md',
      }),
    );
    const mgrAfterManifestEdit = new ExtensionManager({
      workspaceDir: workspaceA,
      isWorkspaceTrusted: true,
    });
    expect(mgrAfterManifestEdit.hydrateFromCacheSnapshot(snapshot3)).toBe(
      false,
    );

    // Refresh & re-export, then trigger an in-process mutation -> epoch invalidates.
    await mgrAfterManifestEdit.refreshCache();
    const snapshot4 = mgrAfterManifestEdit.exportCacheSnapshot()!;
    mgrAfterManifestEdit.setExtensionScope('alpha', 'user');
    const mgrAfterMutation = new ExtensionManager({
      workspaceDir: workspaceA,
      isWorkspaceTrusted: true,
    });
    expect(mgrAfterMutation.hydrateFromCacheSnapshot(snapshot4)).toBe(false);
  });

  it('clones Extension snapshots with MCPServerConfig prototype and SubagentError preservation', () => {
    const mcp = new MCPServerConfig('node', ['index.js']);
    const refusal = new SubagentError(
      'blocked',
      SubagentErrorCode.INVALID_CONFIG,
      'demo-agent',
    );
    const original = {
      id: 'ext-1',
      name: 'demo',
      version: '1.0.0',
      isActive: true,
      path: '/tmp/ext',
      config: { name: 'demo', version: '1.0.0' },
      contextFiles: ['/tmp/ext/QWEN.md'],
      mcpServers: { demo: mcp },
      agentExecutorRefusals: new Map([['demo-agent', refusal]]),
      skills: [
        {
          name: 's1',
          description: 'd1',
          level: 'extension' as const,
          filePath: '/tmp/ext/skills/s1/SKILL.md',
          body: 'immutable body',
        },
      ],
    };

    const cloned = cloneExtensionForSnapshot(original);
    expect(cloned).not.toBe(original);
    expect(cloned.mcpServers?.['demo']).toBeInstanceOf(MCPServerConfig);
    expect(cloned.mcpServers?.['demo']).not.toBe(mcp);
    expect(cloned.agentExecutorRefusals?.get('demo-agent')).toBeInstanceOf(
      SubagentError,
    );
    expect(cloned.agentExecutorRefusals?.get('demo-agent')?.code).toBe(
      SubagentErrorCode.INVALID_CONFIG,
    );
    // Mutating the clone does not affect the original.
    cloned.isActive = false;
    cloned.contextFiles.push('/tmp/other');
    expect(original.isActive).toBe(true);
    expect(original.contextFiles).toEqual(['/tmp/ext/QWEN.md']);
  });

  it('reuses extensions and auto-memory index snapshots across Config.initialize calls and cleans watchers on abort', async () => {
    createTempExtension(qwenHome, 'beta');
    // Pre-populate project & user auto-memory indices with settled meta.json.
    const probeCfg = new Config({
      sessionId: 'probe-mem',
      targetDir: workspaceA,
      cwd: workspaceA,
      debugMode: false,
      model: 'qwen3-coder-plus',
      trustedFolder: true,
      chatRecording: false,
    });
    const owner = probeCfg.getProjectMemoryOwner();
    const projectMemoryRoot = getAutoMemoryRoot(workspaceA, owner);
    const projectIndexPath = getAutoMemoryIndexPath(workspaceA, owner);
    const stateDir = path.dirname(projectMemoryRoot);
    fs.mkdirSync(projectMemoryRoot, { recursive: true });
    fs.writeFileSync(projectIndexPath, '- [Fact](fact.md) — initial\n');
    const metaIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(stateDir, 'meta.json'),
      JSON.stringify({
        version: 1,
        createdAt: metaIso,
        updatedAt: metaIso,
        legacyMemoryImport: 'empty',
      }),
    );

    const extMap = new Map<string, ExtensionManagerCacheSnapshot>();
    const memMap = new Map<string, WorkspaceAutoMemoryIndexSnapshot>();
    const dimKey = (d: WorkspaceSessionCacheKeyDimensions) =>
      JSON.stringify([
        path.resolve(d.cwd),
        d.safeMode,
        d.bareMode,
        path.resolve(d.runtimeBaseDir),
        d.isTrustedFolder,
      ]);
    const sharedCache: WorkspaceSessionCache = {
      getExtensionSnapshot: (d) => extMap.get(dimKey(d)),
      setExtensionSnapshot: (d, s) => {
        extMap.set(dimKey(d), s);
      },
      getAutoMemoryIndexSnapshot: (k) => memMap.get(k),
      setAutoMemoryIndexSnapshot: (k, s) => {
        memMap.set(k, s);
      },
    };

    const refreshSpy = vi.spyOn(ExtensionManager.prototype, 'refreshCache');

    const initSession = async (sessionId: string, cwd = workspaceA) => {
      const cfg = new Config({
        sessionId,
        targetDir: cwd,
        cwd,
        debugMode: false,
        model: 'qwen3-coder-plus',
        trustedFolder: true,
        chatRecording: false,
        usageStatisticsEnabled: false,
      });
      await cfg.initialize({
        skipLlmInitialization: true,
        skipMcpDiscovery: true,
        disableBundledGeneratedUi: true,
        workspaceSessionCache: sharedCache,
      });
      activeConfigs.push(cfg);
      return cfg;
    };

    const cfg1 = await initSession('cfg-cache-1', workspaceA);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(cfg1.getExtensions().map((e) => e.name)).toEqual(['beta']);
    expect(cfg1.getAutoMemoryContext()).toContain('initial');
    expect(memMap.size).toBe(1);

    // Second session in same cwd hydrates extensions from cache (no 2nd refreshCache)
    // and hits the cached auto-memory index snapshot (no cache rewrite).
    const cfg2 = await initSession('cfg-cache-2', workspaceA);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(memMap.size).toBe(1);
    expect(cfg2.getExtensions().map((e) => e.name)).toEqual(['beta']);
    expect(cfg2.getAutoMemoryContext()).toContain('initial');

    // Editing project MEMORY.md invalidates the cached auto-memory snapshot.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(projectIndexPath, '- [Fact](fact.md) — updated\n');
    const cfg3 = await initSession('cfg-cache-3', workspaceA);
    expect(cfg3.getAutoMemoryContext()).toContain('updated');
    expect(memMap.size).toBe(1);

    // Different worktree cwd misses workspaceA's extension snapshot.
    await initSession('cfg-cache-b', workspaceB);
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    // Shutdown all sessions and verify zero leaked shared skill watchers.
    for (const cfg of activeConfigs.splice(0)) {
      await cfg.shutdown({ shutdownTelemetry: false });
    }
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);

    // Aborting mid-initialize after skill watchers started must clean up leases.
    const abortController = new AbortController();
    const cfgAbort = new Config({
      sessionId: 'cfg-abort',
      targetDir: workspaceA,
      cwd: workspaceA,
      debugMode: false,
      model: 'qwen3-coder-plus',
      trustedFolder: true,
      chatRecording: false,
      usageStatisticsEnabled: false,
    });
    vi.spyOn(cfgAbort, 'refreshHierarchicalMemory').mockImplementation(
      async () => {
        abortController.abort(new Error('cancelled'));
        abortController.signal.throwIfAborted();
      },
    );
    await expect(
      cfgAbort.initialize({
        skipLlmInitialization: true,
        skipMcpDiscovery: true,
        disableBundledGeneratedUi: true,
        workspaceSessionCache: sharedCache,
        signal: abortController.signal,
      }),
    ).rejects.toThrow('cancelled');
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);
  });
});

describe('workspace extension cache review regressions', () => {
  let root: string;
  let qwenHome: string;
  let workspace: string;
  let prevQwenHome: string | undefined;
  let prevRuntimeBaseDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-ext-review-'));
    qwenHome = path.join(root, 'qwen-home');
    workspace = path.join(root, 'ws');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    prevQwenHome = process.env['QWEN_HOME'];
    prevRuntimeBaseDir = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevQwenHome;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writePortablePlugin(name: string, arg: string): string {
    const pluginRoot = path.join(qwenHome, 'extensions', name);
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGIN_DRAFT_SCHEMA,
        name,
        version: '1.0.0',
      }),
    );
    fs.writeFileSync(path.join(pluginRoot, 'run.sh'), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: { SessionStart: [{ command: './run.sh', args: [arg] }] },
      }),
    );
    return pluginRoot;
  }

  function manager(): ExtensionManager {
    return new ExtensionManager({
      workspaceDir: workspace,
      isWorkspaceTrusted: true,
    });
  }

  function firstHook(loaded: ExtensionManager): HookConfig | undefined {
    const hooks = loaded.getLoadedExtensions()[0]?.hooks;
    if (!hooks) return undefined;
    const definitions = (hooks as Record<string, HookDefinition[]>)[
      'SessionStart'
    ];
    return definitions?.[0]?.hooks?.[0];
  }

  it('keeps the Agent Plugins 1.1 portable hook marker across a snapshot', async () => {
    writePortablePlugin('portable-demo', 'v1');
    const cold = manager();
    await cold.refreshCache();
    const sourceHook = firstHook(cold);
    expect(sourceHook).toBeDefined();
    expect(isPortableHook(sourceHook!)).toBe(true);

    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();
    const warm = manager();
    expect(warm.hydrateFromCacheSnapshot(snapshot!)).toBe(true);
    const warmHook = firstHook(warm);
    expect(warmHook).toBeDefined();
    // structuredClone drops symbol keys; losing this marker makes the runner
    // execute plugin-relative commands from the workspace cwd.
    expect(isPortableHook(warmHook!)).toBe(true);
    expect(warmHook).toMatchObject({ command: './run.sh', args: ['v1'] });
  });

  it.each([
    ['${PLUGIN_ROOT}', true],
    ['${PLUGIN_DATA}', true],
    ['$PLUGIN_ROOT', false],
    ['${extensionPath}', false],
  ] as const)(
    'checks the plugin-specific MCP placeholder %s',
    async (arg, cacheable) => {
      const pluginRoot = writePortablePlugin('portable-env', 'v1');
      fs.writeFileSync(
        path.join(pluginRoot, 'mcp.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
          mcpServers: { demo: { type: 'stdio', command: 'node', args: [arg] } },
        }),
      );
      const cold = manager();
      await cold.refreshCache();
      const server = cold.getLoadedExtensions()[0]?.config.mcpServers?.['demo'];
      expect(server?.args).toHaveLength(1);
      expect(cold.exportCacheSnapshot() !== null).toBe(cacheable);
    },
  );

  it('invalidates a snapshot when the plugin-root hooks.json is edited in place', async () => {
    const pluginRoot = writePortablePlugin('portable-edit', 'v1');
    const cold = manager();
    await cold.refreshCache();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: { SessionStart: [{ command: './run.sh', args: ['v2-edit'] }] },
      }),
    );
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
  });

  it('invalidates when a nested MCP release symlink retargets', async () => {
    const pluginRoot = writePortablePlugin('mcp-link', 'v1');
    const releases = path.join(pluginRoot, 'releases');
    fs.mkdirSync(path.join(releases, 'v1'), { recursive: true });
    fs.mkdirSync(path.join(releases, 'v2'), { recursive: true });
    fs.writeFileSync(path.join(releases, 'v1', 'run'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(releases, 'v2', 'run'), '#!/bin/sh\n');
    fs.symlinkSync('v1', path.join(releases, 'current'), 'dir');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: {
            type: 'stdio',
            command: './releases/current/run',
            cwd: './releases/current',
          },
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    fs.unlinkSync(path.join(releases, 'current'));
    fs.symlinkSync('v2', path.join(releases, 'current'), 'dir');
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
  });

  it('declines caching when a plugin MCP server cwd uses PLUGIN_DATA', async () => {
    const pluginRoot = writePortablePlugin('mcp-data-cwd', 'v1');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: {
            type: 'stdio',
            command: 'node',
            args: ['server.js'],
            cwd: '${PLUGIN_DATA}/work',
          },
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(cold.getLoadedExtensions()[0]?.mcpServers?.['demo']?.cwd).toContain(
      'work',
    );
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('rejects cached MCP resolution when a hard-linked launcher is reached through another symlink', async () => {
    const pluginRoot = writePortablePlugin('mcp-hardlink', 'v1');
    const releases = path.join(pluginRoot, 'releases');
    fs.mkdirSync(path.join(releases, 'v1'), { recursive: true });
    fs.mkdirSync(path.join(releases, 'v2'), { recursive: true });
    fs.writeFileSync(path.join(releases, 'v1', 'run'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    fs.linkSync(
      path.join(releases, 'v1', 'run'),
      path.join(releases, 'v2', 'run'),
    );
    fs.symlinkSync('v1', path.join(releases, 'current'), 'dir');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: { type: 'stdio', command: './releases/current/run' },
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    fs.unlinkSync(path.join(releases, 'current'));
    fs.symlinkSync('v2', path.join(releases, 'current'), 'dir');
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
  });

  it('declines export when an MCP symlink switches after normalization', async () => {
    const pluginRoot = writePortablePlugin('mcp-post-normalize', 'v1');
    const releases = path.join(pluginRoot, 'releases');
    fs.mkdirSync(path.join(releases, 'v1'), { recursive: true });
    fs.mkdirSync(path.join(releases, 'v2'), { recursive: true });
    fs.writeFileSync(path.join(releases, 'v1', 'run'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(releases, 'v2', 'run'), '#!/bin/sh\n');
    fs.symlinkSync('v1', path.join(releases, 'current'), 'dir');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: { type: 'stdio', command: './releases/current/run' },
        },
      }),
    );
    const originalMkdir = fs.promises.mkdir;
    let switched = false;
    vi.spyOn(fs.promises, 'mkdir').mockImplementation((async (
      target: unknown,
      options?: unknown,
    ) => {
      if (
        !switched &&
        String(target).includes(
          `${path.sep}plugin-data${path.sep}agent-plugins${path.sep}`,
        )
      ) {
        switched = true;
        fs.unlinkSync(path.join(releases, 'current'));
        fs.symlinkSync('v2', path.join(releases, 'current'), 'dir');
      }
      return (originalMkdir as (...args: unknown[]) => Promise<unknown>)(
        target,
        options,
      );
    }) as typeof fs.promises.mkdir);
    const cold = manager();
    await cold.refreshCache();
    expect(switched).toBe(true);
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('validates the private plugin data path for an immutable reader', async () => {
    const pluginRoot = writePortablePlugin('mcp-immutable-data', 'v1');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: { type: 'stdio', command: 'node', args: ['s.js'] },
        },
      }),
    );
    await manager().refreshCache();
    Storage.setRuntimeBaseDir(path.join(root, 'runtime'));
    vi.stubEnv('QWEN_CODE_IMMUTABLE_EXTENSION_STORE', '1');
    try {
      const cold = manager();
      await cold.refreshCache();
      const snapshot = cold.exportCacheSnapshot();
      expect(snapshot).not.toBeNull();
      expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(true);
      Storage.setRuntimeBaseDir(path.join(root, 'other-runtime'));
      expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects cached snapshots when the default-cwd plugin data root disappears or is retargeted', async () => {
    const pluginRoot = writePortablePlugin('mcp-default-data', 'v1');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: { type: 'stdio', command: 'node', args: ['s.js'] },
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    const dataRoot =
      cold.getLoadedExtensions()[0]?.mcpServers?.['demo']?.env?.['PLUGIN_DATA'];
    expect(dataRoot).toBeTruthy();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    fs.rmSync(dataRoot!, { recursive: true, force: true });
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);

    const fresh = manager();
    await fresh.refreshCache();
    const freshDataRoot =
      fresh.getLoadedExtensions()[0]?.mcpServers?.['demo']?.env?.[
        'PLUGIN_DATA'
      ];
    expect(freshDataRoot).toBeTruthy();
    const freshSnapshot = fresh.exportCacheSnapshot();
    expect(freshSnapshot).not.toBeNull();
    const oldRoot = `${freshDataRoot!}-v1`;
    fs.renameSync(freshDataRoot!, oldRoot);
    fs.symlinkSync(oldRoot, freshDataRoot!, 'dir');
    expect(manager().hydrateFromCacheSnapshot(freshSnapshot!)).toBe(false);
  });

  it('rejects a snapshot when a previously skipped hard-linked MCP server becomes loadable', async () => {
    const pluginRoot = writePortablePlugin('mcp-skipped-server', 'v1');
    const outside = path.join(root, 'outside-release');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'run'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    const releases = path.join(pluginRoot, 'releases');
    fs.mkdirSync(path.join(releases, 'v2'), { recursive: true });
    fs.symlinkSync(outside, path.join(releases, 'current'), 'dir');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: {
            type: 'stdio',
            command: './releases/current/run',
            args: null,
            env: null,
            cwd: null,
          },
        },
      }),
    );
    fs.linkSync(path.join(outside, 'run'), path.join(releases, 'v2', 'run'));
    const cold = manager();
    await cold.refreshCache();
    expect(cold.getLoadedExtensions()[0]?.mcpServers?.['demo']).toBeUndefined();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    fs.unlinkSync(path.join(releases, 'current'));
    fs.symlinkSync('v2', path.join(releases, 'current'), 'dir');
    const fresh = manager();
    await fresh.refreshCache();
    expect(fresh.getLoadedExtensions()[0]?.mcpServers?.['demo']).toBeDefined();
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
  });

  it('declines a snapshot when an initially escaping portable hook later becomes loadable', async () => {
    const pluginRoot = writePortablePlugin('hook-outside', 'v1');
    const outside = path.join(root, 'outside-bin');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'run'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    const releases = path.join(pluginRoot, 'releases');
    fs.mkdirSync(path.join(releases, 'v2'), { recursive: true });
    fs.symlinkSync(outside, path.join(releases, 'current'), 'dir');
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: {
          SessionStart: [{ command: './releases/current/run', args: ['v1'] }],
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(firstHook(cold)).toBeUndefined();
    expect(cold.exportCacheSnapshot()).toBeNull();

    fs.writeFileSync(path.join(releases, 'v2', 'run'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    fs.unlinkSync(path.join(releases, 'current'));
    fs.symlinkSync('v2', path.join(releases, 'current'), 'dir');
    const fresh = manager();
    await fresh.refreshCache();
    expect(firstHook(fresh)).toBeDefined();
  });

  it('caches stdio MCP servers with explicit null args, env, and cwd', async () => {
    const pluginRoot = writePortablePlugin('mcp-null-defaults', 'v1');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: {
            type: 'stdio',
            command: 'node',
            args: null,
            env: null,
            cwd: null,
          },
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(cold.getLoadedExtensions()[0]?.mcpServers?.['demo']).toBeDefined();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();
    const warm = manager();
    expect(warm.hydrateFromCacheSnapshot(snapshot!)).toBe(true);
    expect(warm.getLoadedExtensions()[0]?.mcpServers?.['demo']).toBeDefined();
  });

  it('rejects a snapshot when a valid portable hook becomes escaping via a hard-linked retarget', async () => {
    const pluginRoot = writePortablePlugin('hook-valid-to-escape', 'v1');
    const outside = path.join(root, 'outside-bin');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'run'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    const releases = path.join(pluginRoot, 'releases');
    fs.mkdirSync(path.join(releases, 'v1'), { recursive: true });
    fs.linkSync(path.join(outside, 'run'), path.join(releases, 'v1', 'run'));
    fs.symlinkSync('v1', path.join(releases, 'current'), 'dir');
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: {
          SessionStart: [{ command: './releases/current/run', args: ['v1'] }],
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(firstHook(cold)).toBeDefined();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    fs.unlinkSync(path.join(releases, 'current'));
    fs.symlinkSync(outside, path.join(releases, 'current'), 'dir');
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
    const fresh = manager();
    await fresh.refreshCache();
    expect(firstHook(fresh)).toBeUndefined();
  });

  it('caches snapshots for permanently non-normalizable absolute hook commands', async () => {
    const pluginRoot = writePortablePlugin('hook-absolute', 'v1');
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: {
          SessionStart: [{ command: '/bin/sh', args: ['-c', 'true'] }],
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(firstHook(cold)).toBeUndefined();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();
    const warm = manager();
    expect(warm.hydrateFromCacheSnapshot(snapshot!)).toBe(true);
  });

  it('caches valid MCP servers alongside a loader-invalid declaration', async () => {
    const pluginRoot = writePortablePlugin('mcp-invalid-sibling', 'v1');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          good: { type: 'stdio', command: 'node', args: ['ok'] },
          bad: { type: 'stdio', command: 'node', args: 'oops' },
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(
      Object.keys(cold.getLoadedExtensions()[0]?.mcpServers ?? {}),
    ).toEqual(['good']);
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();
    const warm = manager();
    expect(warm.hydrateFromCacheSnapshot(snapshot!)).toBe(true);
    expect(
      Object.keys(warm.getLoadedExtensions()[0]?.mcpServers ?? {}),
    ).toEqual(['good']);
  });

  it('rejects a snapshot when an expected MCP server becomes invalid after a hard-linked retarget', async () => {
    const pluginRoot = writePortablePlugin('mcp-expected-invalid', 'v1');
    const outside = path.join(root, 'outside-release');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'run'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    const releases = path.join(pluginRoot, 'releases');
    fs.mkdirSync(path.join(releases, 'v1'), { recursive: true });
    fs.linkSync(path.join(outside, 'run'), path.join(releases, 'v1', 'run'));
    fs.symlinkSync('v1', path.join(releases, 'current'), 'dir');
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          demo: { type: 'stdio', command: './releases/current/run' },
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(cold.getLoadedExtensions()[0]?.mcpServers?.['demo']).toBeDefined();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    fs.unlinkSync(path.join(releases, 'current'));
    fs.symlinkSync(outside, path.join(releases, 'current'), 'dir');
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
    const fresh = manager();
    await fresh.refreshCache();
    expect(
      fresh.getLoadedExtensions()[0]?.mcpServers?.['demo'],
    ).toBeUndefined();
  });

  it('invalidates when a declared portable hook symlink is removed', async () => {
    const pluginRoot = writePortablePlugin('hook-link', 'v1');
    fs.mkdirSync(path.join(pluginRoot, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, 'bin', 'real'),
      '#!/bin/sh\nexit 0\n',
      {
        mode: 0o755,
      },
    );
    fs.symlinkSync('real', path.join(pluginRoot, 'bin', 'current'));
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: { SessionStart: [{ command: './bin/current', args: ['v1'] }] },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(firstHook(cold)).toBeDefined();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    fs.unlinkSync(path.join(pluginRoot, 'bin', 'current'));
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
    const fresh = manager();
    await fresh.refreshCache();
    expect(firstHook(fresh)).toBeUndefined();
  });

  it('does not throw while stamping non-string workflow entries', async () => {
    const extDir = path.join(qwenHome, 'extensions', 'bad-workflows');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'qwen-extension.json'),
      JSON.stringify({
        name: 'bad-workflows',
        version: '1.0.0',
        workflows: [null, 'workflows'],
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(() => cold.exportCacheSnapshot()).not.toThrow();
  });

  it('declines to cache a manifest whose values depend on the environment', async () => {
    const extDir = path.join(qwenHome, 'extensions', 'env-demo');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'qwen-extension.json'),
      JSON.stringify({
        name: 'env-demo',
        version: '1.0.0',
        mcpServers: {
          demo: { command: 'node', args: ['$S4_CACHE_ENV_PROBE'] },
        },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).toBeNull();
  });
});

describe('workspace extension cache review regressions (round 2)', () => {
  let root: string;
  let qwenHome: string;
  let workspace: string;
  let prevQwenHome: string | undefined;
  let prevRuntimeBaseDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-ext-r2-'));
    qwenHome = path.join(root, 'qwen-home');
    workspace = path.join(root, 'ws');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    prevQwenHome = process.env['QWEN_HOME'];
    prevRuntimeBaseDir = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevQwenHome;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function manager(): ExtensionManager {
    return new ExtensionManager({
      workspaceDir: workspace,
      isWorkspaceTrusted: true,
    });
  }

  function writeQwenExtension(
    name: string,
    manifest: Record<string, unknown>,
    extraFiles: Record<string, string> = {},
  ): string {
    const dir = path.join(qwenHome, 'extensions', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'qwen-extension.json'),
      JSON.stringify({ name, version: '1.0.0', ...manifest }),
    );
    for (const [rel, content] of Object.entries(extraFiles)) {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
    return dir;
  }

  it('does not walk invalid native hook shapes while cloning snapshots', async () => {
    writeQwenExtension('bad-hooks-string', {
      hooks: { SessionStart: [{ hooks: 'node' }] },
    });
    writeQwenExtension('bad-hooks-array', {
      hooks: { SessionStart: [{ hooks: ['node'] }] },
    });
    const cold = manager();
    await cold.refreshCache();
    expect(() => cold.exportCacheSnapshot()).not.toThrow();
  });

  it('declines caching a BOM manifest that references an environment variable', async () => {
    const dir = writeQwenExtension('bom-env', {
      mcpServers: { demo: { command: 'node', args: ['$DEMO'] } },
    });
    const manifestPath = path.join(dir, 'qwen-extension.json');
    fs.writeFileSync(
      manifestPath,
      `\uFEFF${fs.readFileSync(manifestPath, 'utf8')}`,
    );
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('still caches a BOM manifest that has no environment references', async () => {
    const dir = writeQwenExtension('bom-clean', {
      mcpServers: { demo: { command: 'node', args: ['server.js'] } },
    });
    const manifestPath = path.join(dir, 'qwen-extension.json');
    fs.writeFileSync(
      manifestPath,
      `\uFEFF${fs.readFileSync(manifestPath, 'utf8')}`,
    );
    const cold = manager();
    await cold.refreshCache();
    // Without the BOM strip the env scan cannot parse the manifest and falls
    // into the fail-closed decline, so a clean BOM manifest would lose caching.
    expect(cold.exportCacheSnapshot()).not.toBeNull();
  });

  it('exempts only the exact braced placeholders each loader reserves', async () => {
    for (const reference of [
      '$PLUGIN_ROOT',
      '$PLUGIN_DATA',
      '$EXTENSIONPATH',
      '${MY_KEY}',
      '${PLUGIN_ROOT}',
    ]) {
      fs.rmSync(path.join(qwenHome, 'extensions'), {
        recursive: true,
        force: true,
      });
      writeQwenExtension('env-reference', {
        mcpServers: { demo: { command: 'node', args: [reference] } },
      });
      const cold = manager();
      await cold.refreshCache();
      expect(cold.exportCacheSnapshot()).toBeNull();
    }
    fs.rmSync(path.join(qwenHome, 'extensions'), {
      recursive: true,
      force: true,
    });
    writeQwenExtension('braced-extension-path', {
      mcpServers: {
        demo: { command: 'node', args: ['${extensionPath}/bin'] },
      },
    });
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).not.toBeNull();
  });

  it('declines to export when hooks.json changed after its load read', async () => {
    const pluginRoot = path.join(qwenHome, 'extensions', 'portable-late-hooks');
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGIN_DRAFT_SCHEMA,
        name: 'portable-late-hooks',
        version: '1.0.0',
      }),
    );
    fs.writeFileSync(path.join(pluginRoot, 'run.sh'), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: { SessionStart: [{ command: './run.sh', args: ['v1'] }] },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: { SessionStart: [{ command: './run.sh', args: ['v2'] }] },
      }),
    );
    // Simulates a rewrite after the load read and before export: the old hook
    // contents must not be published under the new file stamp.
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('invalidates a snapshot when a missing portable hook executable appears', async () => {
    const pluginRoot = path.join(
      qwenHome,
      'extensions',
      'portable-missing-bin',
    );
    fs.mkdirSync(path.join(pluginRoot, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGIN_DRAFT_SCHEMA,
        name: 'portable-missing-bin',
        version: '1.0.0',
      }),
    );
    fs.writeFileSync(
      path.join(pluginRoot, 'hooks.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: { SessionStart: [{ command: './bin/demo', args: [] }] },
      }),
    );
    const cold = manager();
    await cold.refreshCache();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(path.join(pluginRoot, 'bin', 'demo'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
  });

  function writeHooksFile(file: string, command: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
      }),
    );
  }

  it('declines caching a native extension whose hooks file is outside its root', async () => {
    const external = path.join(root, 'outside', 'hooks.json');
    writeQwenExtension('external-hooks', { hooks: external });
    writeHooksFile(external, 'echo v1');
    const cold = manager();
    await cold.refreshCache();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    writeHooksFile(external, 'echo v2');
    // The pre-load baseline only walks the extension root, so this edit is
    // invisible to it; publishing would serve `echo v1` under `echo v2`'s stamp.
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('caches the same extension when its hooks file is inside the root', async () => {
    const dir = writeQwenExtension('internal-hooks', {
      hooks: 'hooks/hooks.json',
    });
    writeHooksFile(path.join(dir, 'hooks', 'hooks.json'), 'echo v1');
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).not.toBeNull();
  });

  it('declines caching a workflow directory declared outside the extension root', async () => {
    const outside = path.join(root, 'outside-workflows');
    fs.mkdirSync(outside, { recursive: true });
    writeQwenExtension('external-workflows', { workflows: outside });
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('declines caching a context file name that escapes the extension root', async () => {
    fs.writeFileSync(path.join(root, 'shared.md'), 'outside context\n');
    writeQwenExtension('escaping-context', {
      contextFileName: '../shared.md',
    });
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('still caches an absolute context file name, which the loader joins onto the root', async () => {
    const dir = writeQwenExtension('absolute-context', {
      contextFileName: '/QWEN.md',
    });
    fs.writeFileSync(path.join(dir, 'QWEN.md'), 'inside context\n');
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).not.toBeNull();
  });
});

describe('workspace extension cache review regressions (round 3)', () => {
  let root: string;
  let qwenHome: string;
  let workspace: string;
  let prevQwenHome: string | undefined;
  let prevRuntimeBaseDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-ext-r3-'));
    qwenHome = path.join(root, 'qwen-home');
    workspace = path.join(root, 'ws');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    prevQwenHome = process.env['QWEN_HOME'];
    prevRuntimeBaseDir = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevQwenHome;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function manager(): ExtensionManager {
    return new ExtensionManager({
      workspaceDir: workspace,
      isWorkspaceTrusted: true,
    });
  }

  function writeExtension(
    name: string,
    manifest: Record<string, unknown>,
    extraFiles: Record<string, string> = {},
  ): string {
    const dir = path.join(qwenHome, 'extensions', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'qwen-extension.json'),
      JSON.stringify({ name, version: '1.0.0', ...manifest }),
    );
    for (const [rel, content] of Object.entries(extraFiles)) {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
    return dir;
  }

  it('declines export when the plugin mcp.json changes right after it is read', async () => {
    const pluginRoot = path.join(qwenHome, 'extensions', 'mcp-race');
    fs.mkdirSync(path.join(pluginRoot, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, 'bin', 'server'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGIN_DRAFT_SCHEMA,
        name: 'mcp-race',
        version: '1.0.0',
      }),
    );
    const mcpPath = path.join(pluginRoot, 'mcp.json');
    const writeMcp = (arg: string) =>
      fs.writeFileSync(
        mcpPath,
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
          mcpServers: {
            demo: { type: 'stdio', command: './bin/server', args: [arg] },
          },
        }),
      );
    writeMcp('mcp-v1');
    const originalReadFile = fs.promises.readFile;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((
      file: unknown,
      ...rest: unknown[]
    ) =>
      (async () => {
        const result = await (
          originalReadFile as unknown as (
            f: unknown,
            ...r: unknown[]
          ) => Promise<unknown>
        )(file, ...rest);
        // Rewrite immediately after the read returned the v1 bytes.
        if (path.basename(String(file)) === 'mcp.json') {
          writeMcp('mcp-v2-longer');
        }
        return result;
      })()) as unknown as typeof fs.promises.readFile);

    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('declines export when a subresource tree nests deeper than the stamping walk', async () => {
    writeExtension(
      'deep-commands',
      {},
      { 'commands/a/b/c/d/one.md': '# one\n' },
    );
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).toBeNull();
  });

  it('stamps command files at the walk boundary and invalidates on their edit', async () => {
    const dir = writeExtension(
      'boundary-commands',
      {},
      { 'commands/a/b/c/one.md': '# one\n' },
    );
    const cold = manager();
    await cold.refreshCache();
    const snapshot = cold.exportCacheSnapshot();
    expect(snapshot).not.toBeNull();

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(path.join(dir, 'commands/a/b/c/one.md'), '# edited\n');
    expect(manager().hydrateFromCacheSnapshot(snapshot!)).toBe(false);
  });

  it('does not export an unguarded snapshot after refreshing without a workspace cache', async () => {
    writeExtension('no-cache', {});
    const cold = manager();
    await cold.refreshCache({ capturePreLoadStamps: false });
    expect(cold.getLoadedExtensions()).toHaveLength(1);
    expect(cold.exportCacheSnapshot()).toBeNull();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).not.toBeNull();
  });

  it('keeps caching an extension that ships hundreds of unrelated assets', async () => {
    const assetFiles: Record<string, string> = {};
    for (let i = 0; i < 600; i++) assetFiles[`assets/a-${i}.txt`] = 'x';
    writeExtension('asset-heavy', {}, assetFiles);

    const cold = manager();
    await cold.refreshCache();
    // The baseline walks only loader inputs; unrelated packaged assets no
    // longer exhaust the watched-path budget and disable reuse.
    expect(cold.exportCacheSnapshot()).not.toBeNull();
  });

  it('preserves an own __proto__ MCP server entry when cloning the map', () => {
    const source = Object.fromEntries([
      ['demo', new MCPServerConfig('node', ['a'])],
      ['__proto__', new MCPServerConfig('node', ['b'])],
    ]) as Record<string, MCPServerConfig>;
    expect(Object.hasOwn(source, '__proto__')).toBe(true);
    const cloned = cloneMcpServersMap(source);
    expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype);
    expect(Object.hasOwn(cloned, '__proto__')).toBe(true);
    expect(Object.keys(cloned).sort()).toEqual(['__proto__', 'demo']);
    expect(cloned['__proto__']?.args).toEqual(['b']);
  });

  it('declines snapshot export after a name-filtered refresh until a full refresh', async () => {
    writeExtension('alpha', {});
    writeExtension('beta', {});
    const cold = manager();
    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).not.toBeNull();

    await cold.refreshCache({ names: ['alpha'] });
    expect(cold.exportCacheSnapshot()).toBeNull();

    await cold.refreshCache();
    expect(cold.exportCacheSnapshot()).not.toBeNull();
  });
});
