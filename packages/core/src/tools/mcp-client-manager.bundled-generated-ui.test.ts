/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import {
  BUNDLED_GENERATED_UI_RESOURCE,
  BUNDLED_GENERATED_UI_SERVER,
  BUNDLED_GENERATED_UI_TOOL,
  BUNDLED_GENERATED_UI_URI,
} from '../config/generated-ui.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { McpClientManager } from './mcp-client-manager.js';
import {
  McpClient,
  MCPServerStatus,
  getMCPServerStatus,
} from './mcp-client.js';
import {
  createBundledGeneratedUiTool,
  type McpDirectClient,
} from './mcp-tool.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';
import {
  VALID_SHOW_PARAMS,
  cleanupTasks,
  createBundledConfig,
  createCountingMcpFixture,
  createTempDir,
  extractText,
  runBundledGeneratedUiCleanup,
  waitFor,
} from './mcp-client-manager.bundled-generated-ui.test-helper.js';

const GENERATED_UI_DIST_DIR = fileURLToPath(
  new URL('../../../../integrations/generated-ui/dist', import.meta.url),
);
const BUNDLED_GENERATED_UI_ENTRY = join(
  GENERATED_UI_DIST_DIR,
  'bundled-main.js',
);

afterEach(async () => {
  await runBundledGeneratedUiCleanup();
});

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
    // Normal discovery forwards `listed?.outputSchema` into this slot; the
    // static declaration hard-codes undefined. Pin parity so a future
    // server-side outputSchema addition turns red instead of being dropped.
    expect(staticTool!.codeModeOutputSchema).toEqual(
      realTool.codeModeOutputSchema,
    );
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

  it('keeps manager and global status aligned across disconnect, respawn, and idle reclaim', async () => {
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

    // Spawn a live child, then disconnect at the manager level. The static
    // declaration survives (respawn-on-call), so the next call respawns.
    await tool.build(VALID_SHOW_PARAMS).execute(new AbortController().signal);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(1);
    await manager.disconnectServer(BUNDLED_GENERATED_UI_SERVER);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);
    expect(
      toolRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeDefined();

    // Respawn through the surviving static tool.
    const respawned = await tool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    expect(respawned.error).toBeUndefined();
    expect(fixture.readSpawnPids()).toHaveLength(2);

    // After the respawned child is idle reclaimed, the manager's status and
    // the process-global status must agree (both CONNECTED: the lazy
    // declaration is still registered and available on demand).
    await waitFor(() => manager.getMcpClientAccounting().subprocessCount === 0);
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER),
    );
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
    expect(manager.getServerTransportState(BUNDLED_GENERATED_UI_SERVER)).toBe(
      'standby',
    );
    expect(manager.getMcpClientAccounting().total).toBe(0);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);

    const tool = toolRegistry.getTool('mcp__generated-ui__generated_ui_show')!;
    const first = await tool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    const firstPid = (
      JSON.parse(extractText(first.llmContent)) as {
        pid: number;
      }
    ).pid;
    expect(manager.getServerTransportState(BUNDLED_GENERATED_UI_SERVER)).toBe(
      'live',
    );
    expect(manager.getMcpClientAccounting().total).toBe(1);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(1);
    expect(
      pool.getSnapshot().byName[BUNDLED_GENERATED_UI_SERVER]?.transport,
    ).toBe('stdio');
    expect(
      pool.getSnapshot().byName[BUNDLED_GENERATED_UI_SERVER]
        ?.bundledGeneratedUi,
    ).toBe(true);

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
    expect(manager.getServerTransportState(BUNDLED_GENERATED_UI_SERVER)).toBe(
      'standby',
    );
    expect(manager.getMcpClientAccounting().total).toBe(0);
    expect(manager.getMcpClientAccounting().subprocessCount).toBe(0);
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
      cancelReconnects: vi.fn(),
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

  it('does not mark a session-injected same-name stdio server as bundled', async () => {
    const fixture = createCountingMcpFixture();
    const bundledServerConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const injectedServerConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
    };
    const config = createBundledConfig({
      server: bundledServerConfig,
      targetDir: fixture.dir,
      manualServers: { [BUNDLED_GENERATED_UI_SERVER]: injectedServerConfig },
    });
    expect(config.isBundledGeneratedUiServer(BUNDLED_GENERATED_UI_SERVER)).toBe(
      false,
    );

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
    const row = pool.getSnapshot().byName[BUNDLED_GENERATED_UI_SERVER];
    expect(row).toBeDefined();
    expect(row?.bundledGeneratedUi).toBeUndefined();
    expect(row?.transport).toBe('stdio');
  });
});
