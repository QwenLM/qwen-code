/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallableTool } from '@google/genai';
import { vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  DiscoveredMCPTool,
  type McpDirectClient,
  type McpToolAnnotations,
} from './mcp-tool.js';

export const serverName = 'mock-mcp-server';
const serverToolName = 'actual-server-tool-name';
const callable = {
  tool: vi.fn(),
  callTool: vi.fn(),
} as unknown as CallableTool;

export const mkTool = (
  o: {
    toolName?: string;
    trust?: boolean;
    config?: unknown;
    client?: McpDirectClient;
    annotations?: McpToolAnnotations;
  } = {},
) =>
  new DiscoveredMCPTool(
    callable,
    serverName,
    o.toolName ?? serverToolName,
    'A test MCP tool.',
    {
      type: 'object',
      properties: { param: { type: 'string' } },
      required: ['param'],
    },
    o.trust,
    undefined,
    o.config as Config,
    o.client,
    undefined,
    undefined,
    o.annotations,
  );

export const exec = (
  tool: DiscoveredMCPTool,
  param = 'test',
  signal = new AbortController().signal,
) => tool.build({ param }).execute(signal);

export const textResult = (text: string) => ({
  content: [{ type: 'text', text }],
});
export const failing = (error: unknown): McpDirectClient => ({
  callTool: vi.fn().mockRejectedValueOnce(error),
});
export const coded = (message: string, code = -32001) =>
  Object.assign(new Error(message), { code });
export const noTruncation = {
  getTruncateToolOutputThreshold: () => 0,
  getTruncateToolOutputLines: () => 0,
};
export const safeTool = (o: Parameters<typeof mkTool>[0] = {}) =>
  mkTool({ trust: true, annotations: { idempotentHint: true }, ...o });
export const okClient = (): McpDirectClient => ({
  callTool: vi.fn().mockResolvedValueOnce(textResult('OK')),
});
export const abortError = (): Error => {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
};
export const abortingClient = (
  abortController: AbortController,
  error: Error = abortError(),
): McpDirectClient => ({
  callTool: vi.fn().mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        abortController.signal.addEventListener('abort', () => reject(error), {
          once: true,
        });
      }),
  ),
});

export const registry = (
  o: {
    ensured?: DiscoveredMCPTool;
    extra?: Record<string, unknown>;
  } = {},
) => {
  const discoverToolsForServer = vi.fn().mockResolvedValue(undefined);
  const ensureTool = o.ensured ? vi.fn().mockResolvedValue(o.ensured) : vi.fn();
  const config = {
    isTrustedFolder: () => true,
    getToolRegistry: () => ({ discoverToolsForServer, ensureTool }),
    ...o.extra,
  };
  return { config, discoverToolsForServer, ensureTool };
};
