/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { McpClientManager } from './mcp-client-manager.js';
import { MCPServerStatus } from './mcp-client.js';
import { SdkControlClientTransport } from './sdk-control-client-transport.js';
import { ToolRegistry } from './tool-registry.js';

it('keeps the connected channel_loop SDK transport open on unrelated MCP reload', async () => {
  const config = makeFakeConfig();
  vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
  vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
    new ResourceRegistry(),
  );
  const start = vi.spyOn(SdkControlClientTransport.prototype, 'start');
  const close = vi.spyOn(SdkControlClientTransport.prototype, 'close');
  const manager = new McpClientManager(config, new ToolRegistry(config), {
    sendSdkMcpMessage: async (_, message) => {
      if (!('id' in message) || !('method' in message)) return message;
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'channel_loop', version: '1' },
            }
          : { tools: [{ name: 'list', inputSchema: { type: 'object' } }] };
      return { jsonrpc: '2.0', id: message.id, result };
    },
  });
  const register = () =>
    manager.addRuntimeMcpServer('channel_loop', { type: 'sdk' }, 'channel', {
      firstParty: true,
    });
  try {
    await register();
    expect(manager.getServerStatus('channel_loop')).toBe(
      MCPServerStatus.CONNECTED,
    );
    config.setMcpServers({ other: { command: 'other' } });
    const result = await register();
    expect(close).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      replaced: false,
      toolCount: 1,
      shadowedLiveSettings: false,
    });
  } finally {
    await manager.stop();
    start.mockRestore();
    close.mockRestore();
  }
});
