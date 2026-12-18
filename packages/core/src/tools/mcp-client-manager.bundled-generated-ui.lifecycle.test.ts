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
});
