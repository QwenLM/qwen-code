/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import { InstalledTab } from './InstalledTab.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';
import { DialogSizeProvider } from '../../../contexts/DialogSizeContext.js';
import { SettingScope } from '../../../../config/settings.js';

const mockUseKeypress = vi.hoisted(() => vi.fn());
const mockLoadSettings = vi.hoisted(() => vi.fn());

vi.mock('../../../hooks/useKeypress.js', () => ({
  useKeypress: mockUseKeypress,
}));

vi.mock('../../../hooks/useTerminalSize.js', () => ({
  useTerminalSize: () => ({ rows: 24, columns: 80 }),
}));

vi.mock('../../../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../config/settings.js')>();
  return { ...actual, loadSettings: mockLoadSettings };
});

function settingsFor(excluded: string[]) {
  return {
    isTrusted: true,
    workspaceSettingsActive: true,
    forScope: (scope: SettingScope) => ({
      settings:
        scope === SettingScope.User
          ? { mcp: { excluded } }
          : { mcpServers: {}, mcp: { excluded: [] } },
    }),
    setValue: vi.fn(),
  };
}

describe('InstalledTab MCP enable guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses to enable an MCP server covered by an exclusion glob', async () => {
    const settings = settingsFor(['srv-*']);
    mockLoadSettings.mockReturnValue(settings);
    const discoverToolsForServer = vi.fn(async () => {});
    const setExcludedMcpServers = vi.fn();
    const manager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
      getLoadedExtensions: vi.fn(() => []),
      getFavorites: vi.fn(() => []),
      getExtensionScopes: vi.fn(() => ({})),
    };
    const config = {
      getExtensionManager: () => manager,
      getMcpServers: () => ({ 'srv-1': { command: 'node' } }),
      isMcpServerDisabled: () => true,
      getExcludedMcpServers: () => ['srv-1'],
      setExcludedMcpServers,
      getToolRegistry: () => ({
        getAllTools: () => [],
        discoverToolsForServer,
        disableMcpServer: vi.fn(),
        disconnectServer: vi.fn(),
      }),
    } as unknown as Config;
    const statuses: Array<StatusMessage | null> = [];
    const { lastFrame } = render(
      <DialogSizeProvider value={{ columns: 80, rows: 24 }}>
        <InstalledTab
          config={config}
          isActive
          onLockChange={vi.fn()}
          onStatus={(status) => statuses.push(status)}
          extensionsUpdateState={new Map()}
          reloadSignal={0}
        />
      </DialogSizeProvider>,
    );

    await waitFor(() => expect(lastFrame()).toContain('srv-1'));
    const handler = mockUseKeypress.mock.calls
      .filter((call) => call[1]?.isActive === true)
      .at(-1)?.[0] as
      | ((key: { name: string; sequence: string }) => void)
      | undefined;
    await act(async () => {
      handler?.({ name: 'space', sequence: ' ' });
    });

    await waitFor(() =>
      expect(statuses).toContainEqual(
        expect.objectContaining({
          type: 'error',
          text: expect.stringContaining(
            "Cannot enable 'srv-1': excluded by pattern(s) srv-*",
          ),
        }),
      ),
    );
    expect(settings.setValue).not.toHaveBeenCalled();
    expect(setExcludedMcpServers).not.toHaveBeenCalled();
    expect(discoverToolsForServer).not.toHaveBeenCalled();
  });
});
