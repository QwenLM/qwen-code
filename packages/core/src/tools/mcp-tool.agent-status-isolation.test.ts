/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Kept out of mcp-tool.test.ts, which is past the test-file-size gate's hard
// limit. This is the tool-side half of agent-scoped status isolation; the
// client-side half lives in mcp-client.agent-status-isolation.test.ts.

import type { CallableTool } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { removeMCPServerStatus } from './mcp-status.js';
import { DiscoveredMCPTool, type McpDirectClient } from './mcp-tool.js';

const serverName = 'agent-only-server';
const unsafeReplayErrorMessage =
  'MCP tool execution may have completed before the connection failed';

describe('agent-scoped MCP tool reconnect decision', () => {
  afterEach(() => {
    removeMCPServerStatus(serverName);
  });

  // The process-global status map answers DISCONNECTED for a name it has never
  // seen, and an agent-scoped client never publishes there. Reading that
  // default turned an ordinary `-32602` on a teammate-only server into a
  // reconnect that replaced the real error; a publishing registry — session
  // and pooled tools — must keep the behaviour it has always had.
  it.each([true, false])(
    'reconnects on a server the status map never saw only for a publishing registry (isolated=%s)',
    async (isolated) => {
      removeMCPServerStatus(serverName);
      const error = Object.assign(new Error('Invalid params'), {
        code: -32602,
      });
      const discoverToolsForServer = vi.fn().mockResolvedValue(undefined);
      const ensureTool = vi.fn();
      const config = {
        isTrustedFolder: () => true,
        getToolRegistry: () => ({
          discoverToolsForServer,
          ensureTool,
          mcpStatusIsolated: isolated,
        }),
      };
      const client: McpDirectClient = {
        callTool: vi.fn().mockRejectedValue(error),
      };
      // No trust and no annotations: the call is not safe to replay, so a
      // reconnect replaces the error rather than retrying it.
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() } as unknown as CallableTool,
        serverName,
        'probe_ping',
        'A test MCP tool.',
        { type: 'object', properties: {} },
        undefined,
        undefined,
        config as unknown as Config,
        client,
      );

      await expect(
        tool.build({}).execute(new AbortController().signal),
      ).rejects.toThrow(isolated ? error.message : unsafeReplayErrorMessage);

      expect(client.callTool).toHaveBeenCalledTimes(1);
      expect(discoverToolsForServer).toHaveBeenCalledTimes(isolated ? 0 : 1);
      expect(ensureTool).toHaveBeenCalledTimes(isolated ? 0 : 1);
    },
  );
});
