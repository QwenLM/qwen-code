/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { removeMCPServerStatus } from './mcp-status.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';

const serverName = 'stdio_abort_test';
const serverSource = String.raw`
  const fs = require('node:fs');
  const readline = require('node:readline');
  const log = (event) => fs.appendFileSync(process.env.MCP_ABORT_TEST_LOG, JSON.stringify({ event, pid: process.pid }) + '\n');
  const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  log('start');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const request = JSON.parse(line);
    switch (request.method) {
      case 'initialize':
        reply(request.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stdio-abort-fixture', version: '1.0.0' } });
        break;
      case 'tools/list':
        reply(request.id, { tools: ['slow', 'ping'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) });
        break;
      case 'prompts/list':
        reply(request.id, { prompts: [] });
        break;
      case 'resources/list':
        reply(request.id, { resources: [] });
        break;
      case 'tools/call':
        if (request.params.name === 'slow') log('slow');
        else reply(request.id, { content: [{ type: 'text', text: 'pong' }] });
        break;
      case 'notifications/cancelled':
        log('cancelled');
        process.exit(0);
    }
  });
`;

describe('abort repair over a real stdio transport', () => {
  it('restores both session views after the server exits on cancellation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-abort-stdio-'));
    const logPath = path.join(dir, 'events.jsonl');
    const configured: Record<string, MCPServerConfig> = {
      [serverName]: {
        command: process.execPath,
        args: ['--eval', serverSource],
        cwd: dir,
        env: { MCP_ABORT_TEST_LOG: logPath },
      },
    };
    const workspace = new WorkspaceContext(dir);
    let pool: McpTransportPool | undefined;
    let firstRegistry: ToolRegistry | undefined;
    let otherRegistry: ToolRegistry | undefined;
    const configFor = (
      sessionId: string,
      getRegistry: () => ToolRegistry | undefined,
    ) =>
      ({
        getSessionId: () => sessionId,
        getMcpTransportPool: () => pool,
        isTrustedFolder: () => true,
        getMcpServers: () => configured,
        getSettingsMcpServers: () => configured,
        getMcpServerCommand: () => undefined,
        isMcpServerDisabled: () => false,
        isMcpServerPendingApproval: () => false,
        getPromptRegistry: () => prompts.get(sessionId)!,
        getResourceRegistry: () => resources.get(sessionId)!,
        getWorkspaceContext: () => workspace,
        getDebugMode: () => false,
        getMcpToolIdleTimeoutMs: () => 0,
        getExcludeTools: () => [],
        getCoreTools: () => undefined,
        getAllowedTools: () => undefined,
        getDisabledTools: () => new Set<string>(),
        getVisibleTools: () => new Set<string>(),
        getEagerMcpTools: () => undefined,
        getTargetDir: () => dir,
        getToolRegistry: getRegistry,
        getToolMode: () => undefined,
        getDeferredToolsEnabled: () => false,
        refreshWorkflowMode: () => {},
        getRuntimeMcpServers: () => ({}),
      }) as unknown as Config;
    const prompts = new Map([
      ['first', new PromptRegistry()],
      ['other', new PromptRegistry()],
    ]);
    const resources = new Map([
      ['first', new ResourceRegistry()],
      ['other', new ResourceRegistry()],
    ]);
    const firstConfig = configFor('first', () => firstRegistry);
    const otherConfig = configFor('other', () => otherRegistry);
    const events = (): Array<{ event: string; pid: number }> =>
      fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    const tool = (registry: ToolRegistry, name: string) =>
      registry
        .getToolsByServer(serverName)
        .find(
          (candidate): candidate is DiscoveredMCPTool =>
            candidate instanceof DiscoveredMCPTool &&
            candidate.serverToolName === name,
        );
    try {
      pool = new McpTransportPool(firstConfig, {
        workspaceContext: workspace,
        debugMode: false,
        drainDelayMs: 50,
      });
      firstRegistry = new ToolRegistry(firstConfig);
      otherRegistry = new ToolRegistry(otherConfig);
      await firstRegistry
        .getMcpClientManager()
        .discoverAllMcpTools(firstConfig);
      await otherRegistry
        .getMcpClientManager()
        .discoverAllMcpTools(otherConfig);
      const slow = tool(firstRegistry, 'slow');
      const oldPing = tool(otherRegistry, 'ping');
      expect(slow).toBeDefined();
      expect(oldPing).toBeDefined();

      const controller = new AbortController();
      const execution = slow!.build({}).execute(controller.signal);
      await vi.waitFor(() =>
        expect(events().filter((e) => e.event === 'slow')).toHaveLength(1),
      );
      controller.abort();
      await expect(execution).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(
        () => {
          expect(events().filter((e) => e.event === 'start')).toHaveLength(2);
          expect(tool(firstRegistry!, 'ping')).toBeDefined();
          expect(tool(otherRegistry!, 'ping')).toBeDefined();
          expect(tool(otherRegistry!, 'ping')).not.toBe(oldPing);
        },
        { timeout: 10_000 },
      );
      const result = await tool(otherRegistry, 'ping')!
        .build({})
        .execute(new AbortController().signal);
      expect(result.llmContent).toEqual([{ text: 'pong' }]);
      expect(events().filter((e) => e.event === 'slow')).toHaveLength(1);
      expect(events().filter((e) => e.event === 'cancelled')).toHaveLength(1);
    } finally {
      await firstRegistry?.getMcpClientManager().stop();
      await otherRegistry?.getMcpClientManager().stop();
      await pool?.drainAll({ timeoutMs: 1_000 });
      const pids = fs.existsSync(logPath)
        ? [...new Set(events().map((e) => e.pid))]
        : [];
      await vi.waitFor(
        () => {
          for (const pid of pids) {
            let alive = true;
            try {
              process.kill(pid, 0);
            } catch {
              alive = false;
            }
            expect(alive).toBe(false);
          }
        },
        { timeout: 5_000 },
      );
      fs.rmSync(dir, { recursive: true, force: true });
      removeMCPServerStatus(serverName);
    }
  }, 20_000);
});
