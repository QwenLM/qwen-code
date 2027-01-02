/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Kept out of mcp-client-manager.test.ts, which is past the test-file-size
// gate's hard limit, with the small slice of its mock harness this suite needs.

import { describe, expect, it, vi } from 'vitest';
import { McpClientManager } from './mcp-client-manager.js';
import { McpClient } from './mcp-client.js';
import { removeMCPServerStatus } from './mcp-status.js';
import type { ToolRegistry } from './tool-registry.js';
import type { Config } from '../config/config.js';

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  isEnabled: vi.fn(() => false),
}));

vi.mock('./mcp-client.js', async () => {
  const originalModule = await vi.importActual('./mcp-client.js');
  return {
    ...originalModule,
    McpClient: vi.fn(),
    populateMcpServerCommand: vi.fn((servers) => servers),
  };
});
vi.mock('./pid-descendants.js', () => ({
  listDescendantPids: vi.fn().mockResolvedValue([]),
  sigtermPids: vi.fn().mockReturnValue(0),
}));
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return { ...actual, createDebugLogger: vi.fn(() => mockDebugLogger) };
});

function cfg(servers: Record<string, unknown>): Config {
  return {
    isTrustedFolder: () => true,
    getMcpServers: () => servers,
    getMcpServerCommand: () => undefined,
    getTargetDir: () => '/session/worktree',
    getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
    getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
    getWorkspaceContext: () => ({}),
    getDebugMode: () => false,
    isMcpServerDisabled: () => false,
    isMcpServerPendingApproval: () => false,
  } as unknown as Config;
}

function stubClient(client: Record<string, unknown>) {
  vi.mocked(McpClient).mockReturnValue(client as unknown as McpClient);
}

describe('McpClientManager expanded secret registration', () => {
  it('registers expanded project secrets so discovery failures are redacted (M6)', async () => {
    const secret = 'manager-expanded-secret-123';
    const saved = process.env['MCP_MANAGER_EXPAND_PROBE'];
    process.env['MCP_MANAGER_EXPAND_PROBE'] = secret;
    try {
      mockDebugLogger.error.mockClear();
      stubClient({
        connect: vi
          .fn()
          .mockRejectedValue(new Error(`spawn failed argv=--key=${secret}`)),
        disconnect: vi.fn().mockResolvedValue(undefined),
      });
      const config = cfg({
        'expanded-server': {
          scope: 'project',
          command: 'node',
          args: ['--key=${MCP_MANAGER_EXPAND_PROBE}'],
        },
      });
      const manager = new McpClientManager(config, {} as ToolRegistry);
      await manager.discoverAllMcpTools(config);
      const errorLogs = mockDebugLogger.error.mock.calls
        .map((args) => args.map(String).join(' '))
        .join('\n');
      expect(errorLogs).not.toContain(secret);
      expect(errorLogs).toContain('[redacted]');
    } finally {
      if (saved === undefined) delete process.env['MCP_MANAGER_EXPAND_PROBE'];
      else process.env['MCP_MANAGER_EXPAND_PROBE'] = saved;
      removeMCPServerStatus('expanded-server');
    }
  });
});
