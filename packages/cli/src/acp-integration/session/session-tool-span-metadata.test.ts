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

  it('records tool_exception when tool execution throws an unhandled error', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.YOLO);
    const throwingTool = {
      name: 'boom_tool',
      displayName: 'Boom',
      description: 'Throws during execute',
      kind: core.Kind.Other,
      schema: { name: 'boom_tool', parametersJsonSchema: { type: 'object' } },
      build: () => ({
        params: {},
        getDescription: () => 'Boom',
        toolLocations: () => [],
        getDefaultPermission: async () => 'allow',
        shouldConfirmExecute: vi.fn().mockResolvedValue(false),
        execute: vi.fn().mockRejectedValue(new Error('kaboom')),
      }),
    };
    mockToolRegistry.getTool.mockReturnValue(throwingTool);

    await (session as unknown as ToolCallInternals).runToolCalls(
      new AbortController().signal,
      'prompt-acp-throw-1',
      [{ id: 'call-acp-throw-1', name: 'boom_tool', args: {} }],
    );

    expect(endToolSpanSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        success: false,
        failureKind: 'tool_exception',
        approvalOutcome: 'auto_approved',
      }),
    );
  });

  it('records post_hook_stopped and preserves approval outcome when PostToolUse stops execution', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getMessageBus = vi.fn().mockReturnValue({});
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.YOLO);
    vi.spyOn(core, 'firePreToolUseHook').mockResolvedValue({
      shouldProceed: true,
    });
    vi.spyOn(core, 'firePostToolUseHook').mockResolvedValue({
      shouldStop: true,
      stopReason: 'Stopped by PostToolUse hook',
    });
    const okTool = {
      name: 'ok_tool',
      displayName: 'OK',
      description: 'Succeeds',
      kind: core.Kind.Read,
      schema: { name: 'ok_tool', parametersJsonSchema: { type: 'object' } },
      build: () => ({
        params: {},
        getDescription: () => 'OK',
        toolLocations: () => [],
        getDefaultPermission: async () => 'allow',
        shouldConfirmExecute: vi.fn().mockResolvedValue(false),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'ok',
          returnDisplay: 'ok',
        }),
      }),
    };
    mockToolRegistry.getTool.mockReturnValue(okTool);

    await (session as unknown as ToolCallInternals).runToolCalls(
      new AbortController().signal,
      'prompt-acp-poststop-1',
      [{ id: 'call-acp-poststop-1', name: 'ok_tool', args: {} }],
    );

    expect(endToolSpanSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        success: false,
        failureKind: 'post_hook_stopped',
        approvalOutcome: 'auto_approved',
      }),
    );
  });

  it('records hook approval source for PreToolUse block and PermissionRequest allow', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getMessageBus = vi.fn().mockReturnValue({});
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.DEFAULT);

    const confirmTool = {
      name: 'write_hook_tool',
      displayName: 'Write Hook',
      description: 'Confirmable tool',
      kind: core.Kind.Edit,
      schema: {
        name: 'write_hook_tool',
        parametersJsonSchema: { type: 'object' },
      },
      build: () => ({
        params: {},
        getDescription: () => 'Write Hook',
        toolLocations: () => [],
        getDefaultPermission: async () => 'ask',
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Confirm',
          prompt: 'Allow?',
          onConfirm: vi.fn().mockResolvedValue(undefined),
        }),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'written',
          returnDisplay: 'written',
        }),
      }),
    };
    mockToolRegistry.getTool.mockReturnValue(confirmTool);

    vi.spyOn(core, 'firePreToolUseHook').mockResolvedValueOnce({
      shouldProceed: false,
      blockReason: 'Blocked by PreToolUse',
    });
    await (session as unknown as ToolCallInternals).runToolCalls(
      new AbortController().signal,
      'prompt-acp-preblock-1',
      [{ id: 'call-acp-preblock-1', name: 'write_hook_tool', args: {} }],
    );
    expect(endToolSpanSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        success: false,
        failureKind: 'pre_hook_blocked',
        approvalOutcome: 'denied',
        approvalSource: 'hook',
      }),
    );

    vi.spyOn(core, 'firePreToolUseHook').mockResolvedValueOnce({
      shouldProceed: true,
    });
    vi.spyOn(core, 'firePermissionRequestHook').mockResolvedValueOnce({
      hasDecision: true,
      shouldAllow: true,
    });
    vi.spyOn(core, 'firePostToolUseHook').mockResolvedValueOnce({
      shouldStop: false,
    });
    await (session as unknown as ToolCallInternals).runToolCalls(
      new AbortController().signal,
      'prompt-acp-permallow-1',
      [{ id: 'call-acp-permallow-1', name: 'write_hook_tool', args: {} }],
    );
    expect(endToolSpanSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        success: true,
        approvalOutcome: 'proceed_once',
        approvalSource: 'hook',
      }),
    );
  });
});
