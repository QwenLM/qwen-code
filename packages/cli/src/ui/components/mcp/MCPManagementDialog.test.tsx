/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  MCPServerStatus,
  recordMCPServerLastError,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { MCPManagementDialog } from './MCPManagementDialog.js';
import { renderWithProviders } from '../../../test-utils/render.js';

vi.mock('@qwen-code/serve/support/config/mcpApprovals.js', () => ({
  loadMcpApprovals: vi.fn(() => ({
    getState: vi.fn(() => 'approved'),
  })),
}));

const createConfig = (mcpServers: Record<string, unknown> = {}): Config =>
  ({
    getMcpServers: () => mcpServers,
    getToolRegistry: () => undefined,
    getPromptRegistry: () => undefined,
    getResourceRegistry: () => undefined,
    getWorkingDir: () => process.cwd(),
    isMcpServerDisabled: () => false,
  }) as unknown as Config;

describe('MCPManagementDialog', () => {
  afterEach(() => {
    removeMCPServerStatus('dialog-broken-server');
  });

  it('uses the same rounded outer border as other dialogs', () => {
    const { lastFrame } = renderWithProviders(
      <MCPManagementDialog onClose={vi.fn()} />,
      { config: createConfig() },
    );

    expect(lastFrame()).toContain('╭');
    expect(lastFrame()).toContain('╮');
  });

  it('opens the details of a configured server with an empty name', async () => {
    const { lastFrame, stdin } = renderWithProviders(
      <MCPManagementDialog onClose={vi.fn()} />,
      { config: createConfig({ '': { command: 'node' } }) },
    );

    await vi.waitFor(() => expect(lastFrame()).toContain('User MCPs'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    act(() => {
      stdin.write('\r');
    });

    await vi.waitFor(() => expect(lastFrame()).toContain('Command:'));
    expect(lastFrame()).toContain('node');
  });

  it('surfaces recorded lastError when selecting a disconnected server', async () => {
    recordMCPServerLastError(
      'dialog-broken-server',
      'Connection closed\nstderr: Error: missing token',
    );
    updateMCPServerStatus('dialog-broken-server', MCPServerStatus.DISCONNECTED);

    const { lastFrame, stdin } = renderWithProviders(
      <MCPManagementDialog onClose={vi.fn()} />,
      {
        config: createConfig({
          'dialog-broken-server': { command: 'node', args: ['broken.js'] },
        }),
      },
    );

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('❯ dialog-broken-server');
    });

    // Yield a macrotask so ServerListStep's useKeypress effect finishes subscribing
    // with the fetched server list before Enter is dispatched.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    act(() => {
      stdin.write('\r');
    });

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Error:');
      expect(frame).toContain('Error: missing token');
    });
  });
});
