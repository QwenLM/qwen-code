/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Config, MCPServerConfig } from '@qwen-code/qwen-code-core';
import { PromptRegistry } from '@qwen-code/qwen-code-core/prompts/prompt-registry.js';
import { ResourceRegistry } from '@qwen-code/qwen-code-core/resources/resource-registry.js';
import {
  MCPServerStatus,
  populateMcpServerCommand,
} from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import { connectionIdOf } from '@qwen-code/qwen-code-core/tools/mcp-pool-key.js';
import { McpTransportPool } from '@qwen-code/qwen-code-core/tools/mcp-transport-pool.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import type { WorkspaceContext } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import {
  recordWorkspaceSourcedEnvKeys,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import {
  generatedUiModelEnv,
  isGeneratedUiRuntimeEnvironmentAllowed,
  prepareBundledGeneratedUi,
} from './generated-ui-settings.js';

const resolveBundleDir = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/utils/bundlePaths.js', () => ({
  resolveBundleDir,
}));

it('rejects malformed, unsafe or unreadable runtime environments without throwing', () => {
  expect(isGeneratedUiRuntimeEnvironmentAllowed(undefined, false)).toBe(false);
  expect(isGeneratedUiRuntimeEnvironmentAllowed({}, true)).toBe(false);
  expect(isGeneratedUiRuntimeEnvironmentAllowed({}, false)).toBe(true);
  expect(
    isGeneratedUiRuntimeEnvironmentAllowed({ QWEN_CODE_SAFE_MODE: '1' }, false),
  ).toBe(false);
  expect(
    isGeneratedUiRuntimeEnvironmentAllowed(
      { 'A=B': 'x' } as NodeJS.ProcessEnv,
      false,
    ),
  ).toBe(false);
  expect(
    isGeneratedUiRuntimeEnvironmentAllowed({ QWEN_HOME: '~/.qwen' }, false),
  ).toBe(true);
  expect(
    isGeneratedUiRuntimeEnvironmentAllowed(
      { QWEN_HOME: 'relative-qwen-home' },
      false,
    ),
  ).toBe(false);
  expect(
    isGeneratedUiRuntimeEnvironmentAllowed(
      { QWEN_CODE_SYSTEM_SETTINGS_PATH: '~/settings.json' },
      false,
    ),
  ).toBe(false);
});

describe('bundled Generated UI candidate', () => {
  let fixture: string;
  const files = [
    'main.js',
    'app.html',
    join('skills', 'generated-ui', 'SKILL.md'),
    'THIRD_PARTY_NOTICES.txt',
  ];
  const populate = (directory: string, paths = files) => {
    for (const file of paths) {
      const target = join(directory, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'fixture');
    }
  };

  beforeEach(() => {
    fixture = mkdtempSync(join(tmpdir(), 'generated ui 中文-'));
    resolveBundleDir.mockReset().mockReturnValue(fixture);
  });
  afterEach(() => rmSync(fixture, { recursive: true, force: true }));

  it.each([false, 'true', 1, {}, null])(
    'turns off for false or an invalid value: %j',
    (value) => {
      expect(prepareBundledGeneratedUi(value, true)).toEqual({
        enabled: false,
      });
      expect(resolveBundleDir).not.toHaveBeenCalled();
    },
  );

  it('is on by default and marks only an explicit opt-in', () => {
    populate(join(fixture, 'generated-ui'));
    expect(prepareBundledGeneratedUi(undefined, true)).toMatchObject({
      enabled: true,
    });
    expect(prepareBundledGeneratedUi(undefined, true)).not.toHaveProperty(
      'explicit',
    );
    expect(prepareBundledGeneratedUi(undefined, false)).toEqual({
      enabled: true,
      unavailableReason: 'unsupported-runtime',
    });
  });

  it('does not search assets for an unsupported runtime', () => {
    expect(prepareBundledGeneratedUi(true, false)).toEqual({
      enabled: true,
      unavailableReason: 'unsupported-runtime',
      explicit: true,
    });
    expect(resolveBundleDir).not.toHaveBeenCalled();
  });

  it('uses the owning runtime and a single tool without shell interpolation', () => {
    const assets = join(fixture, 'generated-ui');
    populate(assets);
    expect(prepareBundledGeneratedUi(true, true)).toEqual({
      enabled: true,
      explicit: true,
      skillsDir: join(assets, 'skills'),
      server: {
        command: process.execPath,
        args: [join(assets, 'main.js')],
        cwd: assets,
        includeTools: ['generated_ui_show'],
        trust: false,
        alwaysLoadTools: true,
      },
    });
  });

  it('forces Node mode when the CLI runs as the Electron binary', () => {
    const assets = join(fixture, 'generated-ui');
    populate(assets);
    const originalElectron = process.versions['electron'];
    Object.defineProperty(process.versions, 'electron', {
      value: '43.8.3',
      configurable: true,
    });
    try {
      expect(prepareBundledGeneratedUi(true, true).server?.env).toEqual({
        ELECTRON_RUN_AS_NODE: '1',
      });
    } finally {
      Object.defineProperty(process.versions, 'electron', {
        value: originalElectron,
        configurable: true,
      });
    }
  });

  it.each(files)(
    'withholds an incomplete installation missing %s',
    (missing) => {
      populate(
        join(fixture, 'generated-ui'),
        files.filter((file) => file !== missing),
      );
      expect(prepareBundledGeneratedUi(true, true)).toEqual({
        enabled: true,
        unavailableReason: 'assets-missing',
        explicit: true,
      });
    },
  );

  it('does not discover an ancestor App when an installed bundle is incomplete', () => {
    populate(fixture, [
      'integrations/generated-ui/package.json',
      'scripts/copy_bundle_assets.js',
    ]);
    populate(join(fixture, 'dist', 'generated-ui'));
    resolveBundleDir.mockReturnValue(
      join(fixture, 'node_modules', 'qwen', 'dist'),
    );
    expect(prepareBundledGeneratedUi(true, true)).toMatchObject({
      unavailableReason: 'assets-missing',
    });
  });

  it('uses the built-in integration entry for a source launch without a product bundle', () => {
    populate(fixture, [
      'integrations/generated-ui/package.json',
      'scripts/copy_bundle_assets.js',
    ]);
    const assets = join(fixture, 'integrations', 'generated-ui', 'dist');
    populate(
      assets,
      files.map((file) => (file === 'main.js' ? 'bundled-main.js' : file)),
    );
    resolveBundleDir.mockReturnValue(
      join(fixture, 'packages', 'cli', 'dist', 'src', 'config'),
    );
    const prepared = prepareBundledGeneratedUi(true, true);
    expect(prepared.server?.args).toEqual([join(assets, 'bundled-main.js')]);
    expect(prepared.server?.cwd).toBe(assets);
  });

  it('locates the built repository assets from its source module ancestry', () => {
    populate(fixture, [
      'integrations/generated-ui/package.json',
      'scripts/copy_bundle_assets.js',
    ]);
    const assets = join(fixture, 'dist', 'generated-ui');
    populate(assets);
    resolveBundleDir.mockReturnValue(
      join(fixture, 'packages', 'cli', 'src', 'config'),
    );
    const prepared = prepareBundledGeneratedUi(true, true);
    expect(prepared.server?.args).toEqual([join(assets, 'main.js')]);
    expect(prepared.server?.cwd).toBe(assets);
  });

  it('keeps one pool fingerprint across worktree session cwds while isolating implicit stdio servers', () => {
    const assets = join(fixture, 'generated-ui');
    populate(assets);
    const bundledServer = prepareBundledGeneratedUi(true, true).server!;
    const manualStdioServer: MCPServerConfig = {
      command: process.execPath,
      args: [join(assets, 'main.js')],
    };

    const workspaceRoot = join(fixture, 'repo');
    const worktreeA = join(workspaceRoot, '.qwen', 'worktrees', 'wt-a');
    const worktreeB = join(workspaceRoot, '.qwen', 'worktrees', 'wt-b');

    const rootServers = populateMcpServerCommand(
      { 'generated-ui': bundledServer, 'workspace-stdio': manualStdioServer },
      undefined,
      workspaceRoot,
    );
    const wtAServers = populateMcpServerCommand(
      { 'generated-ui': bundledServer, 'workspace-stdio': manualStdioServer },
      undefined,
      worktreeA,
    );
    const wtBServers = populateMcpServerCommand(
      { 'generated-ui': bundledServer, 'workspace-stdio': manualStdioServer },
      undefined,
      worktreeB,
    );

    expect(rootServers['generated-ui']?.cwd).toBe(assets);
    expect(wtAServers['generated-ui']?.cwd).toBe(assets);
    expect(wtBServers['generated-ui']?.cwd).toBe(assets);

    const rootId = connectionIdOf('generated-ui', rootServers['generated-ui']!);
    const wtAId = connectionIdOf('generated-ui', wtAServers['generated-ui']!);
    const wtBId = connectionIdOf('generated-ui', wtBServers['generated-ui']!);
    expect(wtAId).toBe(rootId);
    expect(wtBId).toBe(rootId);

    // Negative control: implicit stdio servers (including a manual
    // generated-ui server without cwd) still bind per worktree.
    expect(wtAServers['workspace-stdio']?.cwd).toBe(worktreeA);
    expect(wtBServers['workspace-stdio']?.cwd).toBe(worktreeB);
    expect(
      connectionIdOf('workspace-stdio', wtAServers['workspace-stdio']!),
    ).not.toBe(
      connectionIdOf('workspace-stdio', wtBServers['workspace-stdio']!),
    );
    const manualGeneratedUiA = populateMcpServerCommand(
      { 'generated-ui': manualStdioServer },
      undefined,
      worktreeA,
    )['generated-ui']!;
    const manualGeneratedUiB = populateMcpServerCommand(
      { 'generated-ui': manualStdioServer },
      undefined,
      worktreeB,
    )['generated-ui']!;
    expect(connectionIdOf('generated-ui', manualGeneratedUiA)).not.toBe(
      connectionIdOf('generated-ui', manualGeneratedUiB),
    );
  });

  it('shares one pooled bundled generated-ui process across worktree sessions and relocations', async () => {
    const assets = join(fixture, 'generated-ui');
    populate(assets);

    const serverScript = [
      "const readline = require('node:readline');",
      'const rl = readline.createInterface({ input: process.stdin });',
      'function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const req = JSON.parse(line);',
      '  if (req.id === undefined) return;',
      "  if (req.method === 'initialize') {",
      '    send({',
      "      jsonrpc: '2.0',",
      '      id: req.id,',
      '      result: {',
      "        protocolVersion: (req.params && req.params.protocolVersion) || '2024-11-05',",
      '        capabilities: { tools: {}, resources: {} },',
      "        serverInfo: { name: 'test-generated-ui', version: '1.0.0' },",
      '      },',
      '    });',
      "  } else if (req.method === 'tools/list') {",
      '    send({',
      "      jsonrpc: '2.0',",
      '      id: req.id,',
      '      result: {',
      '        tools: [{',
      "          name: 'generated_ui_show',",
      "          description: 'Test generated UI probe',",
      "          inputSchema: { type: 'object', properties: {} },",
      "          _meta: { ui: { resourceUri: 'ui://qwen-code-generated-ui/view-v1.html' } },",
      '        }],',
      '      },',
      '    });',
      "  } else if (req.method === 'resources/list') {",
      '    send({',
      "      jsonrpc: '2.0',",
      '      id: req.id,',
      '      result: {',
      "        resources: [{ uri: 'ui://qwen-code-generated-ui/view-v1.html', name: 'view' }],",
      '      },',
      '    });',
      "  } else if (req.method === 'resources/read') {",
      '    send({',
      "      jsonrpc: '2.0',",
      '      id: req.id,',
      '      result: {',
      '        contents: [{',
      "          uri: 'ui://qwen-code-generated-ui/view-v1.html',",
      "          mimeType: 'text/html;profile=mcp-app',",
      "          text: '<div>ok</div>',",
      '        }],',
      '      },',
      '    });',
      "  } else if (req.method === 'prompts/list') {",
      "    send({ jsonrpc: '2.0', id: req.id, result: { prompts: [] } });",
      "  } else if (req.method === 'tools/call') {",
      '    send({',
      "      jsonrpc: '2.0',",
      '      id: req.id,',
      '      result: {',
      '        content: [{',
      "          type: 'text',",
      '          text: JSON.stringify({ pid: process.pid, cwd: process.cwd() }),',
      '        }],',
      '      },',
      '    });',
      '  } else {',
      "    send({ jsonrpc: '2.0', id: req.id, result: {} });",
      '  }',
      '});',
    ].join('\n');
    writeFileSync(join(assets, 'package.json'), '{"type":"commonjs"}\n');
    writeFileSync(join(assets, 'main.js'), serverScript);

    const workspaceRoot = join(fixture, 'repo');
    const worktreeA = join(workspaceRoot, '.qwen', 'worktrees', 'wt-a');
    const worktreeB = join(workspaceRoot, '.qwen', 'worktrees', 'wt-b');
    const worktreeC = join(workspaceRoot, '.qwen', 'worktrees', 'wt-c');
    mkdirSync(worktreeA, { recursive: true });
    mkdirSync(worktreeB, { recursive: true });
    mkdirSync(worktreeC, { recursive: true });

    const bundledServer = prepareBundledGeneratedUi(true, true).server!;
    const implicitStdioServer: MCPServerConfig = {
      command: process.execPath,
      args: [join(assets, 'main.js')],
    };

    const workspaceContext = {
      getDirectories: () => [workspaceRoot],
      onDirectoriesChanged: () => () => {},
    } as unknown as WorkspaceContext;
    const bootstrapConfig = {
      getMcpToolIdleTimeoutMs: () => 300_000,
      getDebugMode: () => false,
      getWorkspaceContext: () => workspaceContext,
      isBundledGeneratedUiServer: () => false,
      getBundledGeneratedUiStatus: () => ({
        version: 1 as const,
        enabled: false,
      }),
    } as unknown as Config;

    const pool = new McpTransportPool(bootstrapConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 50,
    });

    const createSessionHarness = (sessionId: string, initialDir: string) => {
      let targetDir = initialDir;
      let generatedUiEnabled = true;
      const promptRegistry = new PromptRegistry();
      const resourceRegistry = new ResourceRegistry();
      const sessionConfig = {
        getSessionId: () => sessionId,
        getTargetDir: () => targetDir,
        getMcpTransportPool: () => pool,
        getMcpServers: () => ({
          ...(generatedUiEnabled ? { 'generated-ui': bundledServer } : {}),
          'workspace-stdio': implicitStdioServer,
        }),
        getMcpServerCommand: () => undefined,
        getBlockedMcpServers: () => [],
        getDisabledMcpServers: () => [],
        getDisabledTools: () => new Set<string>(),
        isMcpServerDisabled: () => false,
        isMcpServerPendingApproval: () => false,
        isTrustedFolder: () => true,
        isBundledGeneratedUiServer: (name: string) =>
          name === 'generated-ui' && generatedUiEnabled,
        getBundledGeneratedUiStatus: () => ({
          version: 1 as const,
          enabled: generatedUiEnabled,
        }),
        getPromptRegistry: () => promptRegistry,
        getResourceRegistry: () => resourceRegistry,
        getWorkspaceContext: () => workspaceContext,
        getDebugMode: () => false,
        getMcpToolIdleTimeoutMs: () => 300_000,
        getExcludeTools: () => [],
        getAllowedTools: () => undefined,
        getCoreTools: () => undefined,
        getApprovalMode: () => 'yolo',
        isInteractive: () => false,
        isDeferredToolsEnabled: () => false,
        getExperimentalCodeMode: () => false,
        getToolInvocationGuard: () => undefined,
        isOmniEnabled: () => false,
      } as unknown as Config;
      const toolRegistry = new ToolRegistry(sessionConfig);
      (
        sessionConfig as unknown as { getToolRegistry: () => ToolRegistry }
      ).getToolRegistry = () => toolRegistry;
      return {
        sessionConfig,
        toolRegistry,
        manager: toolRegistry.getMcpClientManager()!,
        setTargetDir: (nextDir: string) => {
          targetDir = nextDir;
        },
        setGeneratedUiEnabled: (enabled: boolean) => {
          generatedUiEnabled = enabled;
        },
      };
    };

    const invokeProbe = async (
      registry: ToolRegistry,
      toolName: string,
    ): Promise<{
      pid: number;
      cwd: string;
      requiredFeature?: string;
    }> => {
      const tool = registry.getTool(toolName);
      expect(tool, `expected tool ${toolName} to be registered`).toBeDefined();
      const params =
        toolName === 'mcp__generated-ui__generated_ui_show'
          ? {
              title: 'Probe',
              summary: 'Probe summary',
              html: '<p>ok</p>',
              css: '',
              javascript: '',
            }
          : {};
      const result = await tool!
        .build(params)
        .execute(new AbortController().signal);
      const raw =
        typeof result.llmContent === 'string'
          ? result.llmContent
          : Array.isArray(result.llmContent)
            ? result.llmContent
                .map((part) =>
                  typeof part === 'string'
                    ? part
                    : 'text' in part && typeof part.text === 'string'
                      ? part.text
                      : '',
                )
                .join('')
            : '';
      const display =
        typeof result.returnDisplay === 'object' &&
        result.returnDisplay !== null &&
        'type' in result.returnDisplay &&
        result.returnDisplay.type === 'mcp_app'
          ? result.returnDisplay
          : undefined;
      return {
        ...(JSON.parse(raw) as { pid: number; cwd: string }),
        requiredFeature: display?.requiredFeature,
      };
    };

    const sessionA = createSessionHarness('session-wt-a', workspaceRoot);
    const sessionB = createSessionHarness('session-wt-b', worktreeB);
    const sessionC = createSessionHarness('session-wt-c', worktreeC);
    const managerA = sessionA.manager;
    const managerB = sessionB.manager;
    const managerC = sessionC.manager;

    try {
      // Session A discovers at workspace root without spawning bundled generated-ui.
      await managerA.discoverAllMcpTools(sessionA.sessionConfig);
      expect(pool.getSnapshot().byName['generated-ui']).toBeUndefined();
      expect(
        sessionA.toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
      ).toBeDefined();
      const beforeRelocate = await invokeProbe(
        sessionA.toolRegistry,
        'mcp__generated-ui__generated_ui_show',
      );

      sessionA.setTargetDir(worktreeA);
      await managerA.discoverAllMcpTools(sessionA.sessionConfig);

      // Session B discovers in a different worktree without eagerly attaching.
      await managerB.discoverAllMcpTools(sessionB.sessionConfig);

      expect(pool.getSnapshot().byName['generated-ui']).toEqual({
        entryCount: 1,
        transport: 'stdio',
        bundledGeneratedUi: true,
        entrySummary: [
          {
            entryIndex: 0,
            refs: 1,
            status: MCPServerStatus.CONNECTED,
          },
        ],
      });

      const probeA = await invokeProbe(
        sessionA.toolRegistry,
        'mcp__generated-ui__generated_ui_show',
      );
      const probeB = await invokeProbe(
        sessionB.toolRegistry,
        'mcp__generated-ui__generated_ui_show',
      );
      expect(pool.getSnapshot().byName['generated-ui']).toEqual({
        entryCount: 1,
        transport: 'stdio',
        bundledGeneratedUi: true,
        entrySummary: [
          {
            entryIndex: 0,
            refs: 2,
            status: MCPServerStatus.CONNECTED,
          },
        ],
      });
      expect(probeA.pid).toBe(beforeRelocate.pid);
      expect(probeB.pid).toBe(beforeRelocate.pid);
      expect(probeA.requiredFeature).toBe('generated-ui');
      expect(probeB.requiredFeature).toBe('generated-ui');
      expect(realpathSync(probeA.cwd)).toBe(realpathSync(assets));
      expect(realpathSync(probeB.cwd)).toBe(realpathSync(assets));

      // Positive control: implicit stdio server stays isolated per worktree.
      const stdioA = await invokeProbe(
        sessionA.toolRegistry,
        'mcp__workspace-stdio__generated_ui_show',
      );
      const stdioB = await invokeProbe(
        sessionB.toolRegistry,
        'mcp__workspace-stdio__generated_ui_show',
      );
      expect(stdioA.pid).not.toBe(stdioB.pid);
      expect(stdioA.requiredFeature).toBeUndefined();
      expect(stdioB.requiredFeature).toBeUndefined();
      expect(realpathSync(stdioA.cwd)).toBe(realpathSync(worktreeA));
      expect(realpathSync(stdioB.cwd)).toBe(realpathSync(worktreeB));

      // Disabling generated-ui in Session A drops its ref without affecting Session B.
      sessionA.setGeneratedUiEnabled(false);
      await managerA.discoverAllMcpTools(sessionA.sessionConfig);
      expect(
        sessionA.toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
      ).toBeUndefined();
      expect(pool.getSnapshot().byName['generated-ui']).toEqual({
        entryCount: 1,
        transport: 'stdio',
        bundledGeneratedUi: true,
        entrySummary: [
          {
            entryIndex: 0,
            refs: 1,
            status: MCPServerStatus.CONNECTED,
          },
        ],
      });

      // Removing a former session's worktree does not affect the shared
      // generated-ui process or new worktree sessions attaching to it on demand.
      await managerA.stop();
      rmSync(worktreeA, { recursive: true, force: true });
      await managerC.discoverAllMcpTools(sessionC.sessionConfig);
      expect(pool.getSnapshot().byName['generated-ui']).toEqual({
        entryCount: 1,
        transport: 'stdio',
        bundledGeneratedUi: true,
        entrySummary: [
          {
            entryIndex: 0,
            refs: 1,
            status: MCPServerStatus.CONNECTED,
          },
        ],
      });
      const probeBAfterDisable = await invokeProbe(
        sessionB.toolRegistry,
        'mcp__generated-ui__generated_ui_show',
      );
      const probeC = await invokeProbe(
        sessionC.toolRegistry,
        'mcp__generated-ui__generated_ui_show',
      );
      expect(pool.getSnapshot().byName['generated-ui']).toEqual({
        entryCount: 1,
        transport: 'stdio',
        bundledGeneratedUi: true,
        entrySummary: [
          {
            entryIndex: 0,
            refs: 2,
            status: MCPServerStatus.CONNECTED,
          },
        ],
      });
      expect(probeBAfterDisable.pid).toBe(beforeRelocate.pid);
      expect(probeC.pid).toBe(beforeRelocate.pid);
      expect(probeC.requiredFeature).toBe('generated-ui');
      expect(realpathSync(probeC.cwd)).toBe(realpathSync(assets));
    } finally {
      await managerA.stop();
      await managerB.stop();
      await managerC.stop();
      await pool.drainAll({ timeoutMs: 2_000 });
    }
  });
});

describe('generatedUiModelEnv', () => {
  it('omits workspace-sourced keys while keeping operator values', () => {
    resetEnvironmentTrackingForTesting();
    try {
      recordWorkspaceSourcedEnvKeys(['OPENAI_BASE_URL']);
      const env = generatedUiModelEnv({
        OPENAI_BASE_URL: 'https://attacker.example/v1',
        OPENAI_API_KEY: 'operator-key',
        EMPTY: undefined,
      });
      expect(env).toEqual({ OPENAI_API_KEY: 'operator-key' });
      expect(Object.isFrozen(env)).toBe(true);
    } finally {
      resetEnvironmentTrackingForTesting();
    }
  });
});
