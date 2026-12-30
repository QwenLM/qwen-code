/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallableTool } from '@google/genai';
import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  MCPServerStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';
import {
  DiscoveredMCPTool,
  type McpDirectClient,
  type McpToolAnnotations,
} from './mcp-tool.js';

const readHints = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};
const serverName = 'catalog';
function setup() {
  const server = { trust: true, includeTools: ['lookup'], scope: 'user' };
  const ensureTool = vi.fn();
  const config = {
    isTrustedFolder: () => true,
    getMcpServers: () => ({ [serverName]: server }),
    getToolRegistry: () => ({ discoverToolsForServer: vi.fn(), ensureTool }),
    getMcpServerUnavailableReason: vi.fn(),
  };
  const tool = ({
    name = 'lookup',
    client,
    annotations = readHints,
    appUri,
  }: {
    name?: string;
    client?: McpDirectClient;
    annotations?: McpToolAnnotations;
    appUri?: string;
  } = {}) =>
    new DiscoveredMCPTool(
      { tool: vi.fn(), callTool: vi.fn() } as unknown as CallableTool,
      serverName,
      name,
      'Look up a table',
      { type: 'object', properties: {} },
      true,
      undefined,
      config as unknown as Config,
      client,
      undefined,
      undefined,
      annotations,
      false,
      undefined,
      appUri,
    );
  return { server, config, ensureTool, tool };
}

describe('Auto MCP read permission', () => {
  afterEach(() => removeMCPServerStatus(serverName));

  it('requires a named trusted tool and a consistent closed-world read contract', async () => {
    const { server, config, tool } = setup();
    const read = tool().build({});
    expect(await read.getDefaultPermission()).toBe('allow');
    expect(read.requiresAutoReviewOnAllow?.()).toBe(false);
    for (const overrides of [
      { name: 'later-tool' },
      { appUri: 'ui://app' },
      { annotations: { readOnlyHint: true } },
      { annotations: { ...readHints, destructiveHint: true } },
      { annotations: { ...readHints, openWorldHint: true } },
      { annotations: { ...readHints, idempotentHint: false } },
    ])
      expect(tool(overrides).build({}).requiresAutoReviewOnAllow?.()).toBe(
        true,
      );
    server.includeTools = ['*'];
    expect(read.requiresAutoReviewOnAllow?.()).toBe(true);
    server.includeTools = ['lookup'];
    for (const scope of ['project', 'workspace']) {
      server.scope = scope;
      expect(read.requiresAutoReviewOnAllow?.()).toBe(true);
    }
    server.scope = 'user';
    expect(read.requiresAutoReviewOnAllow?.()).toBe(false);
    config.getMcpServerUnavailableReason.mockReturnValue('offline');
    expect(read.requiresAutoReviewOnAllow?.()).toBe(true);
  });

  it.each([true, false])(
    'rechecks the named read on reconnect (still read-only %s)',
    async (stillReadOnly) => {
      const { tool, ensureTool } = setup();
      const callTool = vi
        .fn()
        .mockResolvedValue({ content: [{ type: 'text', text: 'OK' }] });
      ensureTool.mockResolvedValue(
        tool({
          client: { callTool },
          annotations: stillReadOnly ? readHints : { idempotentHint: true },
        }),
      );
      const call = tool({
        client: {
          callTool: vi
            .fn()
            .mockRejectedValueOnce(new Error('Connection closed')),
        },
      }).build({});
      expect(call.requiresAutoReviewOnAllow?.()).toBe(false);
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const result = call.execute(new AbortController().signal);
      if (stillReadOnly) {
        await result;
        expect(callTool).toHaveBeenCalledTimes(1);
      } else {
        await expect(result).rejects.toThrow(
          'MCP tool execution may have completed before the connection failed',
        );
        expect(callTool).not.toHaveBeenCalled();
      }
      expect(ensureTool).toHaveBeenCalledOnce();
    },
  );
});
