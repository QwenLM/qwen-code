/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import { MCPServerStatus, type Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { applyMcpServerAction } from './dialog-data.js';
import type { McpServerInfo } from './dialogs-mcp.js';

describe('applyMcpServerAction clear-auth SSE URL', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes an SSE url-only server URL to revocation', async () => {
    const { MCPOAuthProvider } = await import('@qwen-code/qwen-code-core');
    const revokeAndClearCredentials = vi
      .spyOn(MCPOAuthProvider.prototype, 'revokeAndClearCredentials')
      .mockResolvedValue(undefined);
    const disconnectServer = vi.fn(async () => {});
    const config = {
      getMcpServers: () => ({
        'sse-only': {
          oauth: { enabled: true, clientId: 'cid' },
          url: 'https://mcp.example/sse',
        },
      }),
      getToolRegistry: () => ({ disconnectServer }),
    } as unknown as Config;
    const settings = {
      user: { settings: {}, originalSettings: {} },
      workspace: { settings: {}, originalSettings: {} },
      isTrusted: false,
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const server: McpServerInfo = {
      name: 'sse-only',
      status: MCPServerStatus.DISCONNECTED,
      source: 'user',
      toolCount: 0,
      invalidToolCount: 0,
      promptCount: 0,
      resourceCount: 0,
      isDisabled: false,
      hasOAuthTokens: true,
      requiresAuth: true,
    };

    const result = await applyMcpServerAction(
      config,
      settings,
      server,
      'clear-auth',
    );

    expect(revokeAndClearCredentials).toHaveBeenCalledWith(
      'sse-only',
      { enabled: true, clientId: 'cid' },
      'https://mcp.example/sse',
    );
    expect(result.changed).toBe(true);
  });

  it('clear-auth deletes local credentials without server config', async () => {
    const { MCPOAuthProvider } = await import('@qwen-code/qwen-code-core');
    const revokeAndClearCredentials = vi
      .spyOn(MCPOAuthProvider.prototype, 'revokeAndClearCredentials')
      .mockResolvedValue(undefined);
    const config = {
      getToolRegistry: () => undefined,
    } as unknown as Config;
    const settings = {
      user: { settings: {}, originalSettings: {} },
      workspace: { settings: {}, originalSettings: {} },
      isTrusted: false,
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const server: McpServerInfo = {
      name: 'srv',
      status: MCPServerStatus.DISCONNECTED,
      source: 'user',
      toolCount: 0,
      invalidToolCount: 0,
      promptCount: 0,
      resourceCount: 0,
      isDisabled: false,
      hasOAuthTokens: true,
      requiresAuth: true,
    };

    const result = await applyMcpServerAction(
      config,
      settings,
      server,
      'clear-auth',
    );

    expect(revokeAndClearCredentials).toHaveBeenCalledWith(
      'srv',
      undefined,
      undefined,
    );
    expect(result.changed).toBe(true);
  });
});
