/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { MCPOAuthTokenStorage } from '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js';
import {
  loadSettings,
  SettingScope,
  type LoadedSettings,
} from '../../../config/settings.js';
import { MCPManagementDialog } from './MCPManagementDialog.js';
import { renderWithProviders } from '../../../test-utils/render.js';

vi.mock('../../../config/mcpApprovals.js', () => ({
  loadMcpApprovals: vi.fn(() => ({
    getState: vi.fn(() => 'approved'),
  })),
}));

vi.mock('../../../config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/settings.js')>()),
  loadSettings: vi.fn(),
}));

const createConfig = (): Config =>
  ({
    getMcpServers: () => ({}),
    getToolRegistry: () => undefined,
    getPromptRegistry: () => undefined,
    getResourceRegistry: () => undefined,
    getWorkingDir: () => process.cwd(),
    isMcpServerDisabled: () => false,
  }) as unknown as Config;

describe('MCPManagementDialog', () => {
  it('uses the same rounded outer border as other dialogs', () => {
    const { lastFrame, unmount } = renderWithProviders(
      <MCPManagementDialog onClose={vi.fn()} />,
      { config: createConfig() },
    );

    try {
      expect(lastFrame()).toContain('╭');
      expect(lastFrame()).toContain('╮');
    } finally {
      unmount();
    }
  });

  it.each([
    { scope: 'user', targetScope: SettingScope.User },
    { scope: 'project', targetScope: SettingScope.Workspace },
  ] as const)(
    'adds an exact exclusion when disabling a $scope channel_loop under a wildcard',
    async ({ scope, targetScope }) => {
      const setValue = vi.fn();
      const forScope = vi.fn().mockReturnValue({
        settings: { mcp: { excluded: ['*'] } },
      });
      vi.mocked(loadSettings).mockReturnValue({
        forScope,
        setValue,
      } as unknown as LoadedSettings);
      const getCredentials = vi
        .spyOn(MCPOAuthTokenStorage.prototype, 'getCredentials')
        .mockResolvedValue(null);
      const disableMcpServer = vi.fn().mockResolvedValue(undefined);
      const config = Object.assign(createConfig(), {
        getMcpServers: () => ({ channel_loop: { type: 'sdk', scope } }),
        getToolRegistry: () => ({ getAllTools: () => [], disableMcpServer }),
      });
      const { lastFrame, stdin, unmount } = renderWithProviders(
        <MCPManagementDialog onClose={vi.fn()} />,
        { config },
      );

      try {
        await vi.waitFor(() => expect(lastFrame()).toContain('channel_loop'));
        await act(async () => stdin.write('\r'));
        await vi.waitFor(() => expect(lastFrame()).toContain('Reconnect'));
        await act(async () => stdin.write('\u001b[B'));
        await act(async () => stdin.write('\r'));

        expect(forScope).toHaveBeenCalledWith(targetScope);
        expect(setValue).toHaveBeenCalledWith(targetScope, 'mcp.excluded', [
          '*',
          'channel_loop',
        ]);
        expect(disableMcpServer).toHaveBeenCalledWith('channel_loop');
      } finally {
        unmount();
        getCredentials.mockRestore();
      }
    },
  );
});
