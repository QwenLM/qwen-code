/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import {
  BUNDLED_GENERATED_UI_SERVER,
  BUNDLED_GENERATED_UI_TOOL,
  BUNDLED_GENERATED_UI_URI,
} from '../config/generated-ui.js';
import { ToolRegistry } from './tool-registry.js';
import {
  createBundledGeneratedUiTool,
  type McpDirectClient,
} from './mcp-tool.js';
import { MCPServerStatus, getMCPServerStatus } from './mcp-client.js';
import {
  VALID_SHOW_PARAMS,
  cleanupTasks,
  createBundledConfig,
  createCountingMcpFixture,
  createTempDir,
  runBundledGeneratedUiCleanup,
} from './mcp-client-manager.bundled-generated-ui.test-helper.js';

afterEach(async () => {
  await runBundledGeneratedUiCleanup();
});

describe('bundled generated-ui filter, failed-name, and abort guards', () => {
  it('honors excludeTools and includeTools on the static bundled tool', () => {
    const fixture = createCountingMcpFixture();
    const base: MCPServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: fixture.dir,
      trust: false,
      alwaysLoadTools: true,
    };
    const config = createBundledConfig({
      server: base,
      targetDir: fixture.dir,
    });
    const direct = {} as McpDirectClient;

    expect(createBundledGeneratedUiTool(config, base, direct)).toBeDefined();
    expect(
      createBundledGeneratedUiTool(
        config,
        { ...base, excludeTools: [BUNDLED_GENERATED_UI_TOOL] },
        direct,
      ),
    ).toBeUndefined();
    expect(
      createBundledGeneratedUiTool(
        config,
        { ...base, includeTools: ['some-other-tool'] },
        direct,
      ),
    ).toBeUndefined();
    expect(
      createBundledGeneratedUiTool(
        config,
        { ...base, includeTools: [BUNDLED_GENERATED_UI_TOOL] },
        direct,
      ),
    ).toBeDefined();
  });

  it('reports the bundled server as failed after a failed first lazy spawn', async () => {
    const fixture = createCountingMcpFixture();
    const serverConfig: MCPServerConfig = {
      command: process.execPath,
      args: [join(fixture.dir, 'does-not-exist.mjs')],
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

    await manager.discoverAllMcpTools(config);
    const tool = toolRegistry.getTool('mcp__generated-ui__generated_ui_show');
    expect(tool).toBeDefined();
    await expect(
      tool!.build(VALID_SHOW_PARAMS).execute(new AbortController().signal),
    ).rejects.toThrow();

    expect(config.getFailedMcpServerNames()).toContain(
      BUNDLED_GENERATED_UI_SERVER,
    );
  });

  it('keeps failed-names empty in agent-scoped isolation while the global status map stays disconnected', async () => {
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
    toolRegistry.mcpStatusIsolated = true;
    (config as unknown as { toolRegistry: ToolRegistry }).toolRegistry =
      toolRegistry;
    const manager = toolRegistry.getMcpClientManager();
    cleanupTasks.push(() => manager.stop());

    await manager.discoverAllMcpTools(config);
    const tool = toolRegistry.getTool('mcp__generated-ui__generated_ui_show')!;
    const result = await tool
      .build(VALID_SHOW_PARAMS)
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(manager.getServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(getMCPServerStatus(BUNDLED_GENERATED_UI_SERVER)).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(config.getFailedMcpServerNames()).toEqual([]);
  });

  it('rejects only the aborted shared waiter fast while the sibling connect stays in flight', async () => {
    const gateDir = createTempDir('qwen-gen-ui-gate-');
    const gatePath = join(gateDir, 'init-gate');
    const fixture = createCountingMcpFixture({
      initializeGatePath: gatePath,
    });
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
    await manager.discoverAllMcpTools(config);

    // readResource propagates the caller signal only through the shared
    // connect race; tool calls would abort independently downstream.
    const sibling = new AbortController();
    const aborted = new AbortController();
    const siblingPending = manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
      { signal: sibling.signal },
    );
    const startedAt = Date.now();
    const abortedPending = manager.readResource(
      BUNDLED_GENERATED_UI_SERVER,
      BUNDLED_GENERATED_UI_URI,
      { signal: aborted.signal },
    );
    setTimeout(() => aborted.abort(), 100);
    await expect(abortedPending).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(300);

    // The sibling waiter must still be parked on the gated connect.
    let siblingSettled = false;
    void siblingPending.then(
      () => {
        siblingSettled = true;
      },
      () => {
        siblingSettled = true;
      },
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(siblingSettled).toBe(false);

    writeFileSync(gatePath, 'open');
    const settled = await siblingPending;
    expect(settled.contents).toHaveLength(1);
  });
});
