/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config, type MCPServerConfig } from '../config/config.js';
import {
  BUNDLED_GENERATED_UI_RESOURCE,
  BUNDLED_GENERATED_UI_SERVER,
  BUNDLED_GENERATED_UI_TOOL,
  BUNDLED_GENERATED_UI_URI,
} from '../config/generated-ui.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { McpClientManager } from './mcp-client-manager.js';
import {
  McpClient,
  MCPServerStatus,
  getMCPServerStatus,
  removeMCPServerStatus,
} from './mcp-client.js';
import {
  createBundledGeneratedUiTool,
  type McpDirectClient,
} from './mcp-tool.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';

const GENERATED_UI_DIST_DIR = fileURLToPath(
  new URL('../../../../integrations/generated-ui/dist', import.meta.url),
);
const BUNDLED_GENERATED_UI_ENTRY = join(
  GENERATED_UI_DIST_DIR,
  'bundled-main.js',
);

const VALID_SHOW_PARAMS = {
  title: 'Capacity estimate',
  summary: 'Illustrative local calculator.',
  html: '<label>Workers <input id="w" type="number" value="4"></label><output id="out"></output>',
  css: 'label { display: block; }',
  javascript:
    'function u(){ui.text("out", String(Number(ui.input("w").value)*25));} ui.on("w","input",u); u();',
};

const cleanupTasks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const task = cleanupTasks.pop();
    if (task) {
      await task();
    }
  }
  removeMCPServerStatus(BUNDLED_GENERATED_UI_SERVER);
});

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  expect(predicate()).toBe(true);
}

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupTasks.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Writes a minimal stdio MCP server that appends its PID to `spawnLogPath`
 * once per process start and serves `generated_ui_show` + the bundled UI
 * resource (or a custom tool name for manual-override tests).
 */
function createCountingMcpFixture(options?: {
  toolName?: string;
  callDelayMs?: number;
  initializeGatePath?: string;
}): {
  dir: string;
  scriptPath: string;
  spawnLogPath: string;
  readSpawnPids: () => number[];
} {
  const dir = createTempDir('qwen-lazy-gen-ui-');
  const scriptPath = join(dir, 'server.mjs');
  const spawnLogPath = join(dir, 'spawns.log');
  const toolName = options?.toolName ?? BUNDLED_GENERATED_UI_TOOL;
  const callDelayMs = options?.callDelayMs ?? 0;
  const initializeGatePath = options?.initializeGatePath ?? null;

  writeFileSync(
    scriptPath,
    [
      "import { appendFileSync, existsSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(spawnLogPath)}, String(process.pid) + '\\n');`,
      `const initGate = ${JSON.stringify(initializeGatePath)};`,
      "let buffer = '';",
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      '  buffer += chunk;',
      '  for (;;) {',
      "    const nl = buffer.indexOf('\\n');",
      '    if (nl === -1) break;',
      '    const line = buffer.slice(0, nl).trim();',
      '    buffer = buffer.slice(nl + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.id === undefined) continue;',
      "    if (msg.method === 'initialize') {",
      '      const initReply = () => send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      "          protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',",
      '          capabilities: { tools: {}, resources: {} },',
      "          serverInfo: { name: 'counting-gen-ui', version: '1.0.0' },",
      '        },',
      '      });',
      '      if (initGate) {',
      '        const iv = setInterval(() => {',
      '          if (existsSync(initGate)) {',
      '            clearInterval(iv);',
      '            initReply();',
      '          }',
      '        }, 10);',
      '      } else {',
      '        initReply();',
      '      }',
      "    } else if (msg.method === 'tools/list') {",
      '      send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      '          tools: [{',
      `            name: ${JSON.stringify(toolName)},`,
      "            description: 'Counting probe tool',",
      "            inputSchema: { type: 'object', properties: {} },",
      `            _meta: { ui: { resourceUri: ${JSON.stringify(BUNDLED_GENERATED_UI_URI)} } },`,
      '          }],',
      '        },',
      '      });',
      "    } else if (msg.method === 'resources/list') {",
      '      send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      `          resources: [{ uri: ${JSON.stringify(BUNDLED_GENERATED_UI_URI)}, name: 'Generated UI', mimeType: 'text/html;profile=mcp-app' }],`,
      '        },',
      '      });',
      "    } else if (msg.method === 'resources/read') {",
      '      send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      '          contents: [{',
      `            uri: ${JSON.stringify(BUNDLED_GENERATED_UI_URI)},`,
      "            mimeType: 'text/html;profile=mcp-app',",
      "            text: '<!doctype html><html><body>pid:' + process.pid + '</body></html>',",
      '          }],',
      '        },',
      '      });',
      "    } else if (msg.method === 'tools/call') {",
      '      const reply = () => send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      '        result: {',
      "          content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, tool: msg.params?.name }) }],",
      '        },',
      '      });',
      callDelayMs > 0
        ? `      setTimeout(reply, ${callDelayMs});`
        : '      reply();',
      '    } else {',
      '      send({',
      "        jsonrpc: '2.0',",
      '        id: msg.id,',
      "        error: { code: -32601, message: 'Method not found' },",
      '      });',
      '    }',
      '  }',
      '});',
      'process.stdin.resume();',
    ].join('\n'),
  );

  const readSpawnPids = (): number[] => {
    if (!existsSync(spawnLogPath)) return [];
    return readFileSync(spawnLogPath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => Number(line));
  };

  return { dir, scriptPath, spawnLogPath, readSpawnPids };
}

function createBundledConfig(options: {
  server: MCPServerConfig;
  targetDir: string;
  enabled?: boolean;
  mcpToolIdleTimeoutMs?: number;
  manualServers?: Record<string, MCPServerConfig>;
}): Config {
  const enabled = options.enabled ?? true;
  const config = new Config({
    sessionId: `session-${Math.random().toString(36).slice(2, 10)}`,
    targetDir: options.targetDir,
    cwd: options.targetDir,
    debugMode: false,
    folderTrust: true,
    trustedFolder: true,
    mcpToolIdleTimeoutMs: options.mcpToolIdleTimeoutMs ?? 300_000,
    mcpServers: options.manualServers,
    bundledGeneratedUi: enabled
      ? {
          enabled: true,
          server: options.server,
          skillsDir: join(options.targetDir, 'skills'),
        }
      : { enabled: false },
  });
  config.setMcpAppHostSupported(true);
  (
    config as unknown as {
      promptRegistry: PromptRegistry;
      resourceRegistry: ResourceRegistry;
      initializeBundledGeneratedUi(): void;
    }
  ).promptRegistry = new PromptRegistry();
  (
    config as unknown as {
      resourceRegistry: ResourceRegistry;
    }
  ).resourceRegistry = new ResourceRegistry();
  (
    config as unknown as { initializeBundledGeneratedUi(): void }
  ).initializeBundledGeneratedUi();
  return config;
}

function extractText(llmContent: unknown): string {
  if (typeof llmContent === 'string') return llmContent;
  if (!Array.isArray(llmContent)) return '';
  return llmContent
    .map((part) =>
      typeof part === 'string'
        ? part
        : typeof part === 'object' &&
            part !== null &&
            'text' in part &&
            typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
    )
    .join('');
}

describe('bundled generated-ui lazy spawn & drift guard', () => {
  it('keeps static bundled tool & resource metadata identical to the real integrations/generated-ui server', async () => {
    expect(
      existsSync(BUNDLED_GENERATED_UI_ENTRY),
      `Expected built bundled-main.js at ${BUNDLED_GENERATED_UI_ENTRY}`,
    ).toBe(true);

    const workDir = createTempDir('qwen-gen-ui-drift-');
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [BUNDLED_GENERATED_UI_ENTRY],
      cwd: GENERATED_UI_DIST_DIR,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: workDir,
    });
    const toolRegistry = new ToolRegistry(config);
    const client = new McpClient(
      BUNDLED_GENERATED_UI_SERVER,
      serverConfig,
      toolRegistry,
      new PromptRegistry(),
      config.getWorkspaceContext(),
      false,
    );
    cleanupTasks.push(() => client.disconnect({ suppressStatusUpdate: true }));

    await client.connect();
    const real = await client.discoverAndReturn(config);
    expect(real.prompts).toEqual([]);
    expect(real.tools).toHaveLength(1);
    expect(real.resources).toHaveLength(1);

    const realTool = real.tools[0]!;
    const realResource = real.resources[0]!;
    const staticTool = createBundledGeneratedUiTool(
      config,
      serverConfig,
      {} as McpDirectClient,
    );
    expect(staticTool).toBeDefined();

    // Every model-visible and MCP App metadata field must match the real server.
    expect(staticTool!.name).toBe(realTool.name);
    expect(staticTool!.displayName).toBe(realTool.displayName);
    expect(staticTool!.serverName).toBe(realTool.serverName);
    expect(staticTool!.serverToolName).toBe(realTool.serverToolName);
    expect(staticTool!.description).toBe(realTool.description);
    expect(staticTool!.kind).toBe(realTool.kind);
    expect(staticTool!.alwaysLoad).toBe(realTool.alwaysLoad);
    expect(staticTool!.shouldDefer).toBe(realTool.shouldDefer);
    expect(staticTool!.trust).toBe(realTool.trust);
    expect(staticTool!.isModelVisible).toBe(realTool.isModelVisible);
    expect(staticTool!.isAppVisible).toBe(realTool.isAppVisible);
    expect(staticTool!.parameterSchema).toEqual(realTool.parameterSchema);
    expect(staticTool!.schema).toEqual(realTool.schema);
    expect(staticTool!.annotations).toEqual(realTool.annotations);
    expect(staticTool!.appResourceUri).toBe(realTool.appResourceUri);
    expect(staticTool!.appResourceUi).toEqual(realTool.appResourceUi);
    expect(staticTool!.appVisibility).toEqual(realTool.appVisibility);
    expect(staticTool!.appResourceLimits).toEqual(realTool.appResourceLimits);
    expect(BUNDLED_GENERATED_UI_RESOURCE).toEqual(realResource);
  });

  it.each(['bulk', 'incremental'] as const)(
    'registers static generated_ui_show with 0 spawns during %s discovery and single-flights concurrent first calls',
    async (mode) => {
      const fixture = createCountingMcpFixture({ callDelayMs: 40 });
      const serverConfig: MCPServerConfig = {
        command: process.execPath,
        args: [fixture.scriptPath],
        cwd: fixture.dir,
        trust: false,
        alwaysLoadTools: true,
        includeTools: [BUNDLED_GENERATED_UI_TOOL],
      };
      const config = createBundledConfig({
        server: serverConfig,
        targetDir: fixture.dir,
      });
      const toolRegistry = new ToolRegistry(config);
      (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
        toolRegistry;
      const manager = toolRegistry.getMcpClientManager();
      cleanupTasks.push(() => manager.stop());

      if (mode === 'bulk') {
        await manager.discoverAllMcpTools(config);
      } else {
        await manager.discoverAllMcpToolsIncremental(config);
      }

      // Zero processes spawned during discovery.
      expect(fixture.readSpawnPids()).toEqual([]);
      expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);
      expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
        MCPServerStatus.CONNECTED,
      );
      expect(config.getFailedMcpServerNames()).toEqual([]);

      // Static tool & resource declarations are already available to the model.
      const tool = toolRegistry.getTool('mcp__generated-ui__generated_ui_show');
      expect(tool).toBeDefined();
      expect(tool!.alwaysLoad).toBe(true);
      expect(
        config
          .getResourceRegistry()
          .getResourcesByServer(BUNDLED_GENERATED_UI_SERVER),
      ).toEqual([BUNDLED_GENERATED_UI_RESOURCE]);

      // Two concurrent tool calls + one concurrent readResource share a single spawn.
      const [res1, res2, resource] = await Promise.all([
        tool!.build(VALID_SHOW_PARAMS).execute(new AbortController().signal),
        tool!.build(VALID_SHOW_PARAMS).execute(new AbortController().signal),
        manager.readResource(
          BUNDLED_GENERATED_UI_SERVER,
          BUNDLED_GENERATED_UI_URI,
        ),
      ]);

      const pids = fixture.readSpawnPids();
      expect(pids).toHaveLength(1);
      const parsed1 = JSON.parse(extractText(res1.llmContent)) as {
        pid: number;
      };
      const parsed2 = JSON.parse(extractText(res2.llmContent)) as {
        pid: number;
      };
      expect(parsed1.pid).toBe(pids[0]);
      expect(parsed2.pid).toBe(pids[0]);
      expect(res1.returnDisplay).toMatchObject({
        type: 'mcp_app',
        requiredFeature: 'generated-ui',
        resourceUri: BUNDLED_GENERATED_UI_URI,
      });
      expect(resource.contents[0]).toMatchObject({
        uri: BUNDLED_GENERATED_UI_URI,
        text: `<!doctype html><html><body>pid:${pids[0]}</body></html>`,
      });
    },
  );

  it('lazily spawns once on direct readResource and reuses the live process for subsequent tool calls', async () => {
    const fixture = createCountingMcpFixture();
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
    });
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = toolRegistry.getMcpClientManager();
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpToolsIncremental(config);
    expect(fixture.readSpawnPids()).toEqual([]);

    const readResult = await manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
    );
    const pidsAfterRead = fixture.readSpawnPids();
    expect(pidsAfterRead).toHaveLength(1);
    expect(readResult.contents[0]).toMatchObject({
      text: `<!doctype html><html><body>pid:${pidsAfterRead[0]}</body></html>`,
    });

    const tool = toolRegistry.getTool('mcp__generated-ui__generated_ui_show')!;
    const callResult = await tool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    const parsed = JSON.parse(extractText(callResult.llmContent)) as {
      pid: number;
    };
    expect(parsed.pid).toBe(pidsAfterRead[0]);
    expect(fixture.readSpawnPids()).toHaveLength(1);
  });

  it('reclaims idle standalone process and transparently respawns on the next call', async () => {
    const fixture = createCountingMcpFixture();
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
      mcpToolIdleTimeoutMs: 250,
    });
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = toolRegistry.getMcpClientManager();
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpToolsIncremental(config);
    const tool = toolRegistry.getTool('mcp__generated-ui__generated_ui_show')!;

    const first = await tool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    const firstPid = (
      JSON.parse(extractText(first.llmContent)) as {
        pid: number;
      }
    ).pid;
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(1);

    // Wait for idle reclaim to close the process.
    await waitFor(() => manager.getMcpClientAccounting().subprocessCount === 0);

    // Tool declaration & healthy status remain intact after idle reclaim.
    expect(
      toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeDefined();
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(config.getFailedMcpServerNames()).toEqual([]);

    // Next call transparently respawns a fresh process.
    const second = await tool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    const secondPid = (
      JSON.parse(extractText(second.llmContent)) as {
        pid: number;
      }
    ).pid;
    expect(secondPid).not.toBe(firstPid);
    expect(fixture.readSpawnPids()).toEqual([firstPid, secondPid]);
  });

  it('keeps a failed first lazy spawn disconnected after reconnect discovery and recovers on retry', async () => {
    const fixture = createCountingMcpFixture();
    const originalScript = readFileSync(fixture.scriptPath, 'utf8');
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
      mcpToolIdleTimeoutMs: 0,
    });
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = toolRegistry.getMcpClientManager();
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpToolsIncremental(config);
    expect(getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );

    // Fail the first spawn through the real tool execution path, which runs
    // reconnect discovery after reporting the ambiguous call.
    writeFileSync(fixture.scriptPath, 'process.exit(1);\n');
    const failedTool = toolRegistry.getTool(
      'mcp__generated-ui__generated_ui_show',
    )!;
    await expect(
      failedTool.build(VALID_SHOW_PARAMS).execute(new AbortController().signal),
    ).rejects.toThrow(/Automatic replay was skipped/);

    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(config.getFailedMcpServerNames()).toEqual([
      BUNDLED_GENERATED_UI_SERVER,
    ]);
    expect(
      toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeDefined();

    writeFileSync(fixture.scriptPath, originalScript);
    const retryTool = toolRegistry.getTool(
      'mcp__generated-ui__generated_ui_show',
    )!;
    const recovered = await retryTool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    expect(recovered.error).toBeUndefined();
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(config.getFailedMcpServerNames()).toEqual([]);
  });

  it('reclaims idle pooled connection via pool drain and transparently re-acquires on the next call', async () => {
    const fixture = createCountingMcpFixture();
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
      mcpToolIdleTimeoutMs: 250,
    });
    const pool = new McpTransportPool(config, {
      workspaceContext: config.getWorkspaceContext(),
      debugMode: false,
      drainDelayMs: 40,
    });
    cleanupTasks.push(async () => {
      await pool.drainAll({ timeoutMs: 2_000 });
    });

    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = new McpClientManager(config, toolRegistry, { pool });
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpTools(config);
    expect(fixture.readSpawnPids()).toEqual([]);
    expect(
      pool.getSnapshot().byName[BUNDLED_GENERATED_UI_SERVER],
    ).toBeUndefined();

    const tool = toolRegistry.getTool('mcp__generated-ui__generated_ui_show')!;
    const first = await tool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    const firstPid = (
      JSON.parse(extractText(first.llmContent)) as {
        pid: number;
      }
    ).pid;

    // Wait for manager idle release + pool drain.
    await waitFor(
      () =>
        pool.getSnapshot().byName[BUNDLED_GENERATED_UI_SERVER] === undefined,
    );
    expect(
      toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeDefined();
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );
    // The drained pool entry writes DISCONNECTED to the process-global status;
    // the still-registered lazy declaration must restore CONNECTED.
    expect(getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );

    const second = await tool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    const secondPid = (
      JSON.parse(extractText(second.llmContent)) as {
        pid: number;
      }
    ).pid;
    expect(secondPid).not.toBe(firstPid);
    expect(fixture.readSpawnPids()).toEqual([firstPid, secondPid]);
  });

  it('preserves disabled, runtime disable, and manual server override behavior', async () => {
    const fixture = createCountingMcpFixture({ toolName: 'custom_manual_ui' });

    // 1. Disabled bundled generated-ui: 0 spawns, no tool registered.
    const disabledConfig = createBundledConfig({
      server: {
        command: process.execPath,
        args: [fixture.scriptPath],
        cwd: fixture.dir,
      },
      targetDir: fixture.dir,
      enabled: false,
    });
    const disabledRegistry = new ToolRegistry(disabledConfig);
    const disabledManager = disabledRegistry.getMcpClientManager();
    cleanupTasks.push(() => disabledManager.stop());
    await disabledManager.discoverAllMcpToolsIncremental(disabledConfig);
    expect(
      disabledRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeUndefined();
    expect(fixture.readSpawnPids()).toEqual([]);

    // 2. Runtime disable via applyGeneratedUiSetting(false) removes static tool & disconnects live process.
    const runtimeFixture = createCountingMcpFixture();
    const runtimeConfig = createBundledConfig({
      server: {
        command: process.execPath,
        args: [runtimeFixture.scriptPath],
        cwd: runtimeFixture.dir,
        trust: false,
        alwaysLoadTools: true,
        includeTools: [BUNDLED_GENERATED_UI_TOOL],
      },
      targetDir: runtimeFixture.dir,
    });
    const runtimeRegistry = new ToolRegistry(runtimeConfig);
    (runtimeConfig as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      runtimeRegistry;
    const runtimeManager = runtimeRegistry.getMcpClientManager();
    cleanupTasks.push(() => runtimeManager.stop());
    await runtimeManager.discoverAllMcpToolsIncremental(runtimeConfig);
    expect(
      runtimeRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeDefined();
    await runtimeRegistry
      .getTool('mcp__generated-ui__generated_ui_show')!
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    expect(runtimeManager.getMcpClientAccounting().subprocessCount).toBe(1);

    runtimeConfig.applyGeneratedUiSetting(false);
    await runtimeManager.discoverAllMcpToolsIncremental(runtimeConfig);
    expect(
      runtimeRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeUndefined();
    expect(
      runtimeConfig
        .getResourceRegistry()
        .getResourcesByServer(BUNDLED_GENERATED_UI_SERVER),
    ).toEqual([]);
    expect(runtimeManager.getMcpClientAccounting().subprocessCount).toBe(0);

    // 3. Manual server named 'generated-ui' uses standard discovery, not bundled static schema.
    const manualConfig = createBundledConfig({
      server: {
        command: process.execPath,
        args: [runtimeFixture.scriptPath],
        cwd: runtimeFixture.dir,
      },
      targetDir: fixture.dir,
      manualServers: {
        [BUNDLED_GENERATED_UI_SERVER]: {
          command: process.execPath,
          args: [fixture.scriptPath],
          cwd: fixture.dir,
        },
      },
    });
    expect(
      manualConfig.isBundledGeneratedUiServer(BUNDLED_GENERATED_UI_SERVER),
    ).toBe(false);
    const manualRegistry = new ToolRegistry(manualConfig);
    const manualManager = manualRegistry.getMcpClientManager();
    cleanupTasks.push(() => manualManager.stop());
    await manualManager.discoverAllMcpTools(manualConfig);
    expect(fixture.readSpawnPids()).toHaveLength(1);
    expect(
      manualRegistry.getTool('mcp__generated-ui__custom_manual_ui'),
    ).toBeDefined();
    expect(
      manualRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeUndefined();
  });

  it('executes a real bundled integrations/generated-ui view on demand after 0-spawn discovery', async () => {
    const workDir = createTempDir('qwen-gen-ui-real-e2e-');
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [BUNDLED_GENERATED_UI_ENTRY],
      cwd: GENERATED_UI_DIST_DIR,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: workDir,
    });
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = toolRegistry.getMcpClientManager();
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpToolsIncremental(config);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);

    const tool = toolRegistry.getTool('mcp__generated-ui__generated_ui_show');
    expect(tool).toBeDefined();
    const result = await tool!
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(1);
    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toMatchObject({
      type: 'mcp_app',
      requiredFeature: 'generated-ui',
      resourceUri: BUNDLED_GENERATED_UI_URI,
    });
    expect(extractText(result.llmContent)).toContain('Capacity estimate');
  });

  it('skips eager pool.acquire when restorePooledConnection is called for lazy bundled generated-ui', async () => {
    const fixture = createCountingMcpFixture();
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
    });
    const pool = new McpTransportPool(config, {
      workspaceContext: config.getWorkspaceContext(),
      debugMode: false,
      drainDelayMs: 40,
    });
    cleanupTasks.push(async () => {
      await pool.drainAll({ timeoutMs: 2_000 });
    });
    const acquireSpy = vi.spyOn(pool, 'acquire');
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = new McpClientManager(config, toolRegistry, { pool });
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpTools(config);
    await manager.restorePooledConnection(BUNDLED_GENERATED_UI_SERVER);

    expect(acquireSpy).not.toHaveBeenCalled();
    expect(fixture.readSpawnPids()).toEqual([]);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);
    expect(
      toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeDefined();
  });

  it('discards an in-flight pooled acquire when bundled generated-ui config changes before it resolves', async () => {
    const dir = createTempDir('qwen-gen-ui-cfg-race-');
    const serverV1: MCPServerConfig = {
      command: process.execPath,
      args: [join(dir, 'v1.mjs')],
      cwd: dir,
      env: { VERSION: '1' },
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({ server: serverV1, targetDir: dir });
    let resolveAcquire!: () => void;
    const acquireGate = new Promise<void>((r) => {
      resolveAcquire = r;
    });
    const staleRelease = vi.fn();
    const fakePool = {
      getBudget: () => undefined,
      acquire: vi.fn(async () => {
        await acquireGate;
        return {
          transportId: `${BUNDLED_GENERATED_UI_SERVER}::v1`,
          on: vi.fn(),
          release: staleRelease,
          client: {
            getStatus: () => MCPServerStatus.CONNECTED,
            readResource: vi.fn(async () => ({ contents: [] })),
          },
        };
      }),
    } as unknown as McpTransportPool;

    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = new McpClientManager(config, toolRegistry, {
      pool: fakePool,
    });
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpTools(config);
    const pendingRead = manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
    );
    await vi.waitFor(() => {
      expect(fakePool.acquire).toHaveBeenCalledTimes(1);
    });

    // Mutate bundled config in place (same server reference, changed env) and re-discover.
    (serverV1 as { env?: Record<string, string> }).env = { VERSION: '2' };
    await manager.discoverAllMcpTools(config);

    resolveAcquire();
    await expect(pendingRead).rejects.toThrow(
      'Bundled Generated UI is unavailable for this session.',
    );
    expect(staleRelease).toHaveBeenCalledOnce();
  });

  it('releases the budget slot when respawning a crashed standalone process fails and recovers afterward', async () => {
    const fixture = createCountingMcpFixture();
    const originalScript = readFileSync(fixture.scriptPath, 'utf8');
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
      mcpToolIdleTimeoutMs: 0,
    });
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = new McpClientManager(config, toolRegistry, {
      budgetConfig: { clientBudget: 1, budgetMode: 'enforce' },
    });
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpToolsIncremental(config);
    expect(manager.getMcpClientAccounting().reservedSlots).toEqual([]);

    await manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
    );
    const [firstPid] = fixture.readSpawnPids();
    expect(firstPid).toBeGreaterThan(0);
    expect(manager.getMcpClientAccounting().reservedSlots).toEqual([
      BUNDLED_GENERATED_UI_SERVER,
    ]);

    // Kill the child externally: unexpected exit must immediately drop the dead
    // client and release its budget slot, and a failed respawn must stay at 0 slots.
    process.kill(firstPid!, 'SIGKILL');
    await waitFor(
      () =>
        manager.getMcpClientAccounting().subprocessCount === 0 &&
        manager.getMcpClientAccounting().reservedSlots.length === 0,
    );
    writeFileSync(fixture.scriptPath, 'process.exit(1);\n');
    await expect(
      manager.readResource(
        BUNDLED_GENERATED_UI_SERVER,
        BUNDLED_GENERATED_UI_URI,
      ),
    ).rejects.toThrow();
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.DISCONNECTED,
    );

    // Budget slot must not leak after crashed-stale respawn fails.
    expect(manager.getMcpClientAccounting().reservedSlots).toEqual([]);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);

    // Restoring the server script lets the next call respawn cleanly.
    writeFileSync(fixture.scriptPath, originalScript);
    const recovered = await manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
    );
    const pids = fixture.readSpawnPids();
    expect(pids).toHaveLength(2);
    expect(pids[1]).not.toBe(firstPid);
    expect(recovered.contents[0]).toMatchObject({
      text: `<!doctype html><html><body>pid:${pids[1]}</body></html>`,
    });
    expect(manager.getMcpClientAccounting().reservedSlots).toEqual([
      BUNDLED_GENERATED_UI_SERVER,
    ]);
  });

  it('honors AbortSignal without spawning and reclaims a background spawn if the sole waiter aborts', async () => {
    const fixture = createCountingMcpFixture({ callDelayMs: 50 });
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
      mcpToolIdleTimeoutMs: 120,
    });
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = toolRegistry.getMcpClientManager();
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpToolsIncremental(config);

    // Pre-aborted signal must reject with 0 spawns.
    const preAborted = new AbortController();
    preAborted.abort(new Error('already-aborted'));
    await expect(
      manager.readResource(
        BUNDLED_GENERATED_UI_SERVER,
        BUNDLED_GENERATED_UI_URI,
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow('already-aborted');
    expect(fixture.readSpawnPids()).toEqual([]);

    // Aborting mid-connect rejects the caller and idle reclaim still tears down the child.
    const midAbort = new AbortController();
    const pending = manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
      { signal: midAbort.signal },
    );
    midAbort.abort(new Error('cancelled-mid-connect'));
    await expect(pending).rejects.toThrow('cancelled-mid-connect');
    await waitFor(() => manager.getMcpClientAccounting().subprocessCount === 0);
  });

  it('publishes DISCONNECTED when generated UI is disabled during an in-flight lazy connect', async () => {
    const gateDir = createTempDir('qwen-gen-ui-init-gate-');
    const gatePath = join(gateDir, 'allow-init');
    const fixture = createCountingMcpFixture({ initializeGatePath: gatePath });
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
      mcpToolIdleTimeoutMs: 0,
    });
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = toolRegistry.getMcpClientManager();
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpToolsIncremental(config);
    const pending = manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
    );
    await waitFor(() => fixture.readSpawnPids().length === 1);

    // Disable while initialize is still gated, then let the stale connect
    // finish so it races the bumped epoch.
    await config.applyGeneratedUiSetting(false);
    await manager.discoverAllMcpToolsIncremental(config);
    writeFileSync(gatePath, '');
    await expect(pending).rejects.toThrow(
      'Bundled Generated UI is unavailable for this session.',
    );

    expect(
      toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeUndefined();
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);
  });

  it('clears lazy state, registries, and live transport when discoverMcpToolsForServer sees disabled or untrusted state', async () => {
    const fixture = createCountingMcpFixture();
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const config = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
    });
    const toolRegistry = new ToolRegistry(config);
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = toolRegistry.getMcpClientManager();
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpToolsIncremental(config);
    await manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
    );
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(1);

    vi.spyOn(config, 'isMcpServerDisabled').mockReturnValue(true);
    await manager.discoverMcpToolsForServer(
      BUNDLED_GENERATED_UI_SERVER,
      config,
      true,
    );

    expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);
    expect(
      toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeUndefined();
    expect(
      config
        .getResourceRegistry()
        .getResourcesByServer(BUNDLED_GENERATED_UI_SERVER),
    ).toEqual([]);
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.DISCONNECTED,
    );
  });
});
