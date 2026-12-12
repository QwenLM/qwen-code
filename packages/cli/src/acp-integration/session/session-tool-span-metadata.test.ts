/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  startToolSpanSpy,
  endToolSpanSpy,
  mockConfig,
  session,
  mockToolRegistry,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import type { CallableTool, FunctionCall } from '@google/genai';
import * as core from '@qwen-code/qwen-code-core';

type ToolCallInternals = {
  runToolCalls: (
    signal: AbortSignal,
    promptId: string,
    functionCalls: FunctionCall[],
  ) => Promise<unknown>;
};

describe('Session tool span correlation and metadata', () => {
  setupSessionTests();

  it('emits a finalized tool span for unknown tools rejected before registry lookup', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockToolRegistry.getTool.mockReturnValue(undefined);

    await (session as unknown as ToolCallInternals).runToolCalls(
      new AbortController().signal,
      'prompt-acp-missing-1',
      [{ id: 'call-missing-1', name: 'unknown_magic_tool', args: {} }],
    );

    expect(startToolSpanSpy).toHaveBeenCalledWith(
      'unknown_magic_tool',
      expect.objectContaining({
        'tool.call_id': 'call-missing-1',
        'gen_ai.tool.call.id': 'call-missing-1',
        'tool.type': 'native',
      }),
      undefined,
      'prompt-acp-missing-1',
    );
    expect(endToolSpanSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        success: false,
        cancelled: false,
        failureKind: 'tool_error',
      }),
    );
  });

  it('records MCP server identity and approval outcome on MCP tool spans', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.YOLO);
    const callable = {
      callTool: vi.fn().mockResolvedValue([
        {
          functionResponse: {
            name: 'fetch_doc',
            response: { result: { content: [{ type: 'text', text: 'doc' }] } },
          },
        },
      ]),
    } as unknown as CallableTool;
    const mcpTool = new core.DiscoveredMCPTool(
      callable,
      'docs-srv',
      'fetch_doc',
      'Fetch doc',
      { type: 'object', properties: {} },
    );
    mockToolRegistry.getTool.mockReturnValue(mcpTool);

    await (session as unknown as ToolCallInternals).runToolCalls(
      new AbortController().signal,
      'prompt-acp-mcp-1',
      [{ id: 'call-acp-mcp-1', name: mcpTool.name, args: {} }],
    );

    expect(startToolSpanSpy).toHaveBeenCalledWith(
      mcpTool.name,
      expect.objectContaining({
        'tool.call_id': 'call-acp-mcp-1',
        'gen_ai.tool.call.id': 'call-acp-mcp-1',
        'tool.type': 'mcp',
        'mcp.server.name': 'docs-srv',
        'mcp.tool.name': 'fetch_doc',
      }),
      'Fetch doc',
      'prompt-acp-mcp-1',
    );
    expect(endToolSpanSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        success: true,
        approvalOutcome: 'auto_approved',
      }),
    );
  });

  it('records denied approval outcome and permission_denied failureKind on L1 disabled tools', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockConfig.getPermissionManager = vi.fn().mockReturnValue({
      isToolEnabled: vi.fn().mockResolvedValue(false),
    });
    const callable = {
      callTool: vi.fn(),
    } as unknown as CallableTool;
    const mcpTool = new core.DiscoveredMCPTool(
      callable,
      'corp-srv',
      'delete_all',
      'Delete all',
      { type: 'object', properties: {} },
    );
    mockToolRegistry.getTool.mockReturnValue(mcpTool);

    await (session as unknown as ToolCallInternals).runToolCalls(
      new AbortController().signal,
      'prompt-acp-deny-1',
      [{ id: 'call-acp-deny-1', name: mcpTool.name, args: {} }],
    );

    expect(endToolSpanSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        success: false,
        failureKind: 'permission_denied',
        approvalOutcome: 'denied',
        approvalSource: 'policy',
      }),
    );
  });
});
