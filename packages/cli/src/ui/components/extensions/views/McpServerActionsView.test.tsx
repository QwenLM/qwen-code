/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { renderWithProviders } from '../../../../test-utils/render.js';
import { expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { MCPOAuthTokenStorage } from '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js';
import { loadSettings, SettingScope } from '../../../../config/settings.js';
import type { LoadedSettings } from '../../../../config/settings.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { McpServerActionsView } from './McpServerActionsView.js';

vi.mock('../../shared/RadioButtonSelect.js', { spy: true });

vi.mock('../../../../config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../config/settings.js')>()),
  loadSettings: vi.fn(),
}));

it('adds an exact exclusion when disabling channel_loop under a wildcard', async () => {
  const setValue = vi.fn();
  vi.mocked(loadSettings).mockReturnValue({
    forScope: () => ({ settings: { mcp: { excluded: ['*'] } } }),
    setValue,
  } as unknown as LoadedSettings);
  const getCredentials = vi
    .spyOn(MCPOAuthTokenStorage.prototype, 'getCredentials')
    .mockResolvedValue(null);
  const disableMcpServer = vi.fn();
  const config = {
    getMcpServers: () => ({ channel_loop: { type: 'sdk' } }),
    getToolRegistry: () => ({ getAllTools: () => [], disableMcpServer }),
    getPromptRegistry: () => undefined,
    getResourceRegistry: () => undefined,
    isMcpServerDisabled: () => false,
  } as unknown as Config;
  const view = renderWithProviders(
    <McpServerActionsView
      config={config}
      serverName="channel_loop"
      isActive
      onStatus={vi.fn()}
      onReload={vi.fn()}
      onExit={vi.fn()}
    />,
    { config },
  );
  try {
    await vi.waitFor(() => expect(view.lastFrame()).toContain('Reconnect'));
    const { onSelect } = vi.mocked(RadioButtonSelect).mock.calls.at(-1)![0];
    await act(async () => onSelect('toggle-disable'));
    expect(disableMcpServer).toHaveBeenCalledWith('channel_loop');
    expect(setValue).toHaveBeenCalledExactlyOnceWith(
      SettingScope.Workspace,
      'mcp.excluded',
      ['*', 'channel_loop'],
    );
  } finally {
    view.unmount();
    getCredentials.mockRestore();
  }
});
