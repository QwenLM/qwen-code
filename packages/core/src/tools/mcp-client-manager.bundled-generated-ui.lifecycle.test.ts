/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import {
  BUNDLED_GENERATED_UI_SERVER,
  BUNDLED_GENERATED_UI_TOOL,
  BUNDLED_GENERATED_UI_URI,
} from '../config/generated-ui.js';
import { MCPServerStatus, getMCPServerStatus } from './mcp-client.js';
import { McpClientManager } from './mcp-client-manager.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';
import {
  VALID_SHOW_PARAMS,
  cleanupTasks,
  createBundledConfig,
  createCountingMcpFixture,
  createTempDir,
  runBundledGeneratedUiCleanup,
  waitFor,
} from './mcp-client-manager.bundled-generated-ui.test-helper.js';

afterEach(async () => {
  await runBundledGeneratedUiCleanup();
});

describe('bundled generated-ui lazy lifecycle status', () => {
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

  it('re-registers the static declaration after an in-place config change even when a call precedes rediscovery', async () => {
    // includeTools change: the excluded tool must lose its static declaration.
    const excludeFixture = createCountingMcpFixture();
    // Mutable structural shape: the regression mutates the config in place.
    const excludeServerConfig: {
      command: string;
      args: string[];
      cwd: string;
      trust: boolean;
      alwaysLoadTools: boolean;
      includeTools: string[];
    } = {
      command: process.execPath,
      args: [excludeFixture.scriptPath],
      cwd: excludeFixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const excludeConfig = createBundledConfig({
      server: excludeServerConfig,
      targetDir: excludeFixture.dir,
    });
    const excludeRegistry = new ToolRegistry(excludeConfig);
    (excludeConfig as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      excludeRegistry;
    const excludeManager = excludeRegistry.getMcpClientManager();
    cleanupTasks.push(() => excludeManager.stop());

    await excludeManager.discoverAllMcpToolsIncremental(excludeConfig);
    const excludedTool = excludeRegistry.getTool(
      'mcp__generated-ui__generated_ui_show',
    )!;
    await excludedTool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    expect(excludeFixture.readSpawnPids()).toHaveLength(1);

    // Mutate in place, then call again BEFORE the next discovery pass so the
    // lazy acquire observes the new config while the old declaration survives.
    excludeServerConfig.includeTools = ['some_other_tool'];
    await excludeManager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
    );
    await excludeManager.discoverAllMcpToolsIncremental(excludeConfig);
    expect(
      excludeRegistry.getTool('mcp__generated-ui__generated_ui_show'),
    ).toBeUndefined();
    expect(
      excludeRegistry.getToolsByServer(BUNDLED_GENERATED_UI_SERVER),
    ).toHaveLength(0);

    // trust true -> false: the re-registered declaration must drop trust.
    const trustFixture = createCountingMcpFixture();
    const trustServerConfig: {
      command: string;
      args: string[];
      cwd: string;
      trust: boolean;
      alwaysLoadTools: boolean;
      includeTools: string[];
    } = {
      command: process.execPath,
      args: [trustFixture.scriptPath],
      cwd: trustFixture.dir,
      trust: true,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };
    const trustConfig = createBundledConfig({
      server: trustServerConfig,
      targetDir: trustFixture.dir,
    });
    const trustRegistry = new ToolRegistry(trustConfig);
    (trustConfig as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      trustRegistry;
    const trustManager = trustRegistry.getMcpClientManager();
    cleanupTasks.push(() => trustManager.stop());

    await trustManager.discoverAllMcpToolsIncremental(trustConfig);
    const trustedTool = trustRegistry.getTool(
      'mcp__generated-ui__generated_ui_show',
    ) as DiscoveredMCPTool;
    expect(trustedTool.trust).toBe(true);
    await trustedTool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    expect(trustFixture.readSpawnPids()).toHaveLength(1);

    trustServerConfig.trust = false;
    await trustManager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
    );
    await trustManager.discoverAllMcpToolsIncremental(trustConfig);
    const untrustedTool = trustRegistry.getTool(
      'mcp__generated-ui__generated_ui_show',
    ) as DiscoveredMCPTool;
    expect(untrustedTool).toBeDefined();
    expect(untrustedTool.trust).toBe(false);
  });

  it('purges surviving static tool and resource on disable/removal after disconnectServer across pooled, incremental, full, and single-server discovery', async () => {
    const fixture = createCountingMcpFixture();
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
      includeTools: [BUNDLED_GENERATED_UI_TOOL],
    };

    // 1. Pooled discovery (daemon default).
    const poolConfig = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
    });
    const pool = new McpTransportPool(poolConfig, {
      workspaceContext: poolConfig.getWorkspaceContext(),
      debugMode: false,
      drainDelayMs: 40,
    });
    cleanupTasks.push(async () => {
      await pool.drainAll({ timeoutMs: 2_000 });
    });
    const poolRegistry = new ToolRegistry(poolConfig);
    (poolConfig as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      poolRegistry;
    const poolManager = new McpClientManager(poolConfig, poolRegistry, {
      pool,
    });
    cleanupTasks.push(() => poolManager.stop());

    await poolManager.discoverAllMcpTools(poolConfig);
    expect(
      poolRegistry.getToolsByServer(BUNDLED_GENERATED_UI_SERVER),
    ).toHaveLength(1);
    await poolManager.disconnectServer(BUNDLED_GENERATED_UI_SERVER);
    poolConfig.setExcludedMcpServers([BUNDLED_GENERATED_UI_SERVER]);
    await poolManager.discoverAllMcpTools(poolConfig);
    expect(
      poolRegistry.getToolsByServer(BUNDLED_GENERATED_UI_SERVER),
    ).toHaveLength(0);
    expect(poolConfig.getResourceRegistry().getAllResources()).toHaveLength(0);

    // 2. Unpooled incremental discovery.
    const incrConfig = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
    });
    const incrRegistry = new ToolRegistry(incrConfig);
    (incrConfig as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      incrRegistry;
    const incrManager = incrRegistry.getMcpClientManager();
    cleanupTasks.push(() => incrManager.stop());

    await incrManager.discoverAllMcpToolsIncremental(incrConfig);
    await incrManager.disconnectServer(BUNDLED_GENERATED_UI_SERVER);
    await incrConfig.applyGeneratedUiSetting(false);
    await incrManager.discoverAllMcpToolsIncremental(incrConfig);
    expect(
      incrRegistry.getToolsByServer(BUNDLED_GENERATED_UI_SERVER),
    ).toHaveLength(0);
    expect(incrConfig.getResourceRegistry().getAllResources()).toHaveLength(0);

    // 3. Unpooled full discovery.
    const fullConfig = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
    });
    const fullRegistry = new ToolRegistry(fullConfig);
    (fullConfig as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      fullRegistry;
    const fullManager = fullRegistry.getMcpClientManager();
    cleanupTasks.push(() => fullManager.stop());

    await fullManager.discoverAllMcpTools(fullConfig);
    await fullManager.disconnectServer(BUNDLED_GENERATED_UI_SERVER);
    fullConfig.setExcludedMcpServers([BUNDLED_GENERATED_UI_SERVER]);
    await fullManager.discoverAllMcpTools(fullConfig);
    expect(
      fullRegistry.getToolsByServer(BUNDLED_GENERATED_UI_SERVER),
    ).toHaveLength(0);
    expect(fullConfig.getResourceRegistry().getAllResources()).toHaveLength(0);

    // 4. Single-server discovery after config removal.
    const singleConfig = createBundledConfig({
      server: serverConfig,
      targetDir: fixture.dir,
    });
    const singleRegistry = new ToolRegistry(singleConfig);
    (singleConfig as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      singleRegistry;
    const singleManager = singleRegistry.getMcpClientManager();
    cleanupTasks.push(() => singleManager.stop());

    await singleManager.discoverAllMcpToolsIncremental(singleConfig);
    await singleManager.disconnectServer(BUNDLED_GENERATED_UI_SERVER);
    await singleConfig.applyGeneratedUiSetting(false);
    await singleManager.discoverMcpToolsForServer(
      BUNDLED_GENERATED_UI_SERVER,
      singleConfig,
    );
    expect(
      singleRegistry.getToolsByServer(BUNDLED_GENERATED_UI_SERVER),
    ).toHaveLength(0);
    expect(singleConfig.getResourceRegistry().getAllResources()).toHaveLength(
      0,
    );
  });
});
