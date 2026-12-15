/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState, type Dispatch, type SetStateAction } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { MCPOAuthTokenStorage } from '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js';
import {
  MCPServerStatus,
  recordMCPServerLastError,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import {
  loadSettings,
  SettingScope,
  type LoadedSettings,
} from '../../../config/settings.js';
import { RadioButtonSelect } from '../shared/RadioButtonSelect.js';
import { DisableScopeSelectStep } from './steps/DisableScopeSelectStep.js';
import { ServerListStep } from './steps/ServerListStep.js';
import { MCPManagementDialog } from './MCPManagementDialog.js';
import { MCP_MANAGEMENT_STEPS } from './types.js';
import { renderWithProviders } from '../../../test-utils/render.js';

vi.mock('../shared/RadioButtonSelect.js', { spy: true });
vi.mock('./steps/DisableScopeSelectStep.js', { spy: true });
vi.mock('./steps/ServerListStep.js', { spy: true });
vi.mock('react', { spy: true });

vi.mock('../../../config/mcpApprovals.js', () => ({
  loadMcpApprovals: vi.fn(() => ({
    getState: vi.fn(() => 'approved'),
  })),
}));

vi.mock('../../../config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/settings.js')>()),
  loadSettings: vi.fn(),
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
    {
      scope: 'user',
      runtime: false,
      userDefinition: false,
      targetScope: SettingScope.Workspace,
    },
    {
      scope: 'user',
      runtime: true,
      userDefinition: true,
      targetScope: SettingScope.Workspace,
    },
    {
      scope: 'user',
      runtime: false,
      userDefinition: true,
      targetScope: SettingScope.User,
    },
    {
      scope: 'project',
      runtime: false,
      userDefinition: false,
      targetScope: SettingScope.Workspace,
    },
    {
      scope: 'project',
      runtime: false,
      userDefinition: false,
      targetScope: SettingScope.Workspace,
      explicitScope: true,
    },
  ] as const)(
    'adds an exact exclusion when disabling a $scope channel_loop under a wildcard (runtime: $runtime, user definition: $userDefinition, explicit picker: $explicitScope)',
    async (scenario) => {
      const { scope, runtime, userDefinition, targetScope } = scenario;
      const setValue = vi.fn();
      const forScope = vi.fn((settingScope: SettingScope) => ({
        settings: {
          mcp: { excluded: ['*'] },
          ...(userDefinition && settingScope === SettingScope.User
            ? { mcpServers: { channel_loop: { command: 'node' } } }
            : {}),
        },
      }));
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
        getRuntimeMcpServers: () =>
          runtime ? { channel_loop: { type: 'sdk' } } : {},
        getToolRegistry: () => ({ getAllTools: () => [], disableMcpServer }),
      });
      const useRealState = (
        await vi.importActual<typeof import('react')>('react')
      ).useState;
      let setNavigationStack!: Dispatch<SetStateAction<string[]>>;
      if ('explicitScope' in scenario) {
        vi.mocked(useState).mockImplementation(((initial: unknown) => {
          const state = useRealState(initial);
          if (
            Array.isArray(initial) &&
            initial[0] === MCP_MANAGEMENT_STEPS.SERVER_LIST
          ) {
            setNavigationStack = state[1];
          }
          return state;
        }) as typeof useState);
      }
      const { lastFrame, unmount } = renderWithProviders(
        <MCPManagementDialog onClose={vi.fn()} />,
        { config },
      );

      try {
        await vi.waitFor(() => expect(lastFrame()).toContain('channel_loop'));
        const { onSelect: selectServer } = vi
          .mocked(ServerListStep)
          .mock.calls.at(-1)![0];
        await act(async () => selectServer(0));
        await vi.waitFor(() => expect(lastFrame()).toContain('Disable'));
        if ('explicitScope' in scenario) {
          // The regular Disable action picks a scope automatically.
          await act(async () =>
            setNavigationStack((stack) => [
              ...stack,
              MCP_MANAGEMENT_STEPS.DISABLE_SCOPE_SELECT,
            ]),
          );
          const { onSelectScope } = vi.mocked(DisableScopeSelectStep).mock
            .lastCall![0];
          await act(async () => onSelectScope('workspace'));
        } else {
          const { onSelect } = vi
            .mocked(RadioButtonSelect)
            .mock.calls.at(-1)![0];
          await act(async () => onSelect('toggle-disable'));
        }

        expect(forScope).toHaveBeenCalledWith(targetScope);
        expect(setValue).toHaveBeenCalledExactlyOnceWith(
          targetScope,
          'mcp.excluded',
          ['*', 'channel_loop'],
        );
        expect(disableMcpServer).toHaveBeenCalledWith('channel_loop');
      } finally {
        unmount();
        getCredentials.mockRestore();
        if ('explicitScope' in scenario) vi.mocked(useState).mockReset();
      }
    },
  );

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
