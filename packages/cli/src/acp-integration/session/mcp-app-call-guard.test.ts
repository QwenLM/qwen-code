/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import type { DiscoveredMCPTool } from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import {
  assertUniqueMcpAppCall,
  resolveMcpAppCallTool,
} from './mcp-app-call-guard.js';

describe('mcp-app-call-guard', () => {
  it('rejects duplicate active call ids with mcp_app_call_duplicate', () => {
    const active = new Map([['call-1', new AbortController()]]);
    let thrown: unknown;
    try {
      assertUniqueMcpAppCall(active, 'call-1');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RequestError);
    expect(thrown).toMatchObject({
      code: -32602,
      data: { errorKind: 'mcp_app_call_duplicate' },
    });
  });

  it('rejects missing MCP App resources with mcp_app_resource_unavailable', () => {
    const registry = {
      hasMcpAppResource: vi.fn(() => false),
      getMcpAppTool: vi.fn(),
    };
    let thrown: unknown;
    try {
      resolveMcpAppCallTool(registry, {
        serverName: 'generated-ui',
        resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
        name: 'generated_ui_show',
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RequestError);
    expect(thrown).toMatchObject({
      code: -32602,
      data: { errorKind: 'mcp_app_resource_unavailable' },
    });
    expect(registry.getMcpAppTool).not.toHaveBeenCalled();
  });

  it('rejects non-app-visible tools with mcp_app_tool_unavailable', () => {
    const registry = {
      hasMcpAppResource: vi.fn(() => true),
      getMcpAppTool: vi.fn(() => undefined),
    };
    let thrown: unknown;
    try {
      resolveMcpAppCallTool(registry, {
        serverName: 'generated-ui',
        resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
        name: 'generated_ui_show',
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RequestError);
    expect(thrown).toMatchObject({
      code: -32602,
      data: { errorKind: 'mcp_app_tool_unavailable' },
    });
  });

  it('returns the resolved MCP App tool when resource and visibility match', () => {
    const tool = { name: 'mcp__srv__app_tool' } as unknown as DiscoveredMCPTool;
    const registry = {
      hasMcpAppResource: vi.fn(() => true),
      getMcpAppTool: vi.fn(() => tool),
    };
    expect(
      resolveMcpAppCallTool(registry, {
        serverName: 'srv',
        resourceUri: 'ui://srv/app.html',
        name: 'app_tool',
      }),
    ).toBe(tool);
  });
});
