/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { settingsCommand } from './settings.js';
import yargs from 'yargs';
import type { ExtensionSettingsPathOptions } from '@qwen-code/qwen-code-core';

const mockGetLoadedExtensions = vi.hoisted(() => vi.fn());
const mockGetExtensionSettingsPathOptions = vi.hoisted(() =>
  vi.fn(
    (extension: { path: string }): ExtensionSettingsPathOptions => ({
      workspaceDir: process.cwd(),
      extensionDir: extension.path,
    }),
  ),
);
const mockGetScopedEnvContents = vi.hoisted(() => vi.fn());
const mockUpdateSetting = vi.hoisted(() => vi.fn());
const mockPromptForSetting = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: vi.fn(),
  clearScreen: vi.fn(),
}));

vi.mock('./utils.js', () => ({
  getExtensionManager: vi.fn().mockResolvedValue({
    getLoadedExtensions: mockGetLoadedExtensions,
    getExtensionSettingsPathOptions: mockGetExtensionSettingsPathOptions,
  }),
}));

vi.mock('@qwen-code/qwen-code-core/extension/extensionSettings.js', () => ({
  ExtensionSettingScope: {
    USER: 'user',
    WORKSPACE: 'workspace',
  },
  getScopedEnvContents: mockGetScopedEnvContents,
  promptForSetting: mockPromptForSetting,
  updateSetting: mockUpdateSetting,
}));

describe('extensions settings command', () => {
  it('should fail if no subcommand is provided', () => {
    const validationParser = yargs([])
      .command(settingsCommand)
      .fail(false)
      .locale('en');
    expect(() => validationParser.parse('settings')).toThrow(
      'Not enough non-option arguments: got 0, need at least 1',
    );
  });

  it('should register set subcommand', () => {
    const parser = yargs([]).command(settingsCommand).fail(false).locale('en');
    expect(() => parser.parse('settings set')).toThrow(
      'Not enough non-option arguments',
    );
  });

  it('should register list subcommand', () => {
    const parser = yargs([]).command(settingsCommand).fail(false).locale('en');
    expect(() => parser.parse('settings list')).toThrow(
      'Not enough non-option arguments',
    );
  });

  it('should accept set command with name and setting', () => {
    const parser = yargs([]).command(settingsCommand).fail(false).locale('en');
    expect(() =>
      parser.parse('settings set my-extension API_KEY'),
    ).not.toThrow();
  });

  it('should accept set command with scope option', () => {
    const parser = yargs([]).command(settingsCommand).fail(false).locale('en');
    expect(() =>
      parser.parse('settings set my-extension API_KEY --scope=workspace'),
    ).not.toThrow();
  });

  it('should fail set command with invalid scope', () => {
    const parser = yargs([]).command(settingsCommand).fail(false).locale('en');
    expect(() =>
      parser.parse('settings set my-extension API_KEY --scope=invalid'),
    ).toThrow();
  });

  it('should accept list command with name', () => {
    const parser = yargs([]).command(settingsCommand).fail(false).locale('en');
    expect(() => parser.parse('settings list my-extension')).not.toThrow();
  });
});

describe('settings set handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return early if extension manager is not available', async () => {
    const { getExtensionManager } = await import('./utils.js');
    vi.mocked(getExtensionManager).mockResolvedValueOnce(null as never);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings set my-extension API_KEY');

    expect(mockUpdateSetting).not.toHaveBeenCalled();
  });

  it('should return early if no extensions are loaded', async () => {
    mockGetLoadedExtensions.mockReturnValueOnce([]);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings set my-extension API_KEY');

    expect(mockUpdateSetting).not.toHaveBeenCalled();
  });

  it('should log error if extension is not found', async () => {
    mockGetLoadedExtensions.mockReturnValueOnce([
      { name: 'other-extension', id: 'other-id', config: {} },
    ]);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings set my-extension API_KEY');

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "my-extension" not found.',
    );
    expect(mockUpdateSetting).not.toHaveBeenCalled();
  });

  it('should call updateSetting with correct arguments for user scope', async () => {
    const mockExtension = {
      name: 'my-extension',
      id: 'ext-id-123',
      path: '/extensions/my-extension',
      config: { name: 'my-extension', settings: [] },
    };
    mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings set my-extension API_KEY');

    expect(mockUpdateSetting).toHaveBeenCalledWith(
      mockExtension.config,
      mockExtension.id,
      'API_KEY',
      mockPromptForSetting,
      'user',
      // Versioned installs resolve their settings files from the artifact's
      // directory and the invoking workspace, so the handler passes both.
      {
        workspaceDir: process.cwd(),
        extensionDir: mockExtension.path,
      },
    );
  });

  it('should call updateSetting with workspace scope when specified', async () => {
    const mockExtension = {
      name: 'my-extension',
      id: 'ext-id-123',
      path: '/extensions/my-extension',
      config: { name: 'my-extension', settings: [] },
    };
    mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync(
      'settings set my-extension API_KEY --scope=workspace',
    );

    expect(mockUpdateSetting).toHaveBeenCalledWith(
      mockExtension.config,
      mockExtension.id,
      'API_KEY',
      mockPromptForSetting,
      'workspace',
      {
        workspaceDir: process.cwd(),
        extensionDir: mockExtension.path,
      },
    );
  });
});

describe('settings list handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return early if extension manager is not available', async () => {
    const { getExtensionManager } = await import('./utils.js');
    vi.mocked(getExtensionManager).mockResolvedValueOnce(null as never);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockGetScopedEnvContents).not.toHaveBeenCalled();
  });

  it('should return early if no extensions are loaded', async () => {
    mockGetLoadedExtensions.mockReturnValueOnce([]);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockGetScopedEnvContents).not.toHaveBeenCalled();
  });

  it('should log error if extension is not found', async () => {
    mockGetLoadedExtensions.mockReturnValueOnce([
      { name: 'other-extension', id: 'other-id', config: {} },
    ]);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "my-extension" not found.',
    );
  });

  it('should log message if extension has no settings', async () => {
    const mockExtension = {
      name: 'my-extension',
      id: 'ext-id-123',
      config: { name: 'my-extension' },
      settings: [],
    };
    mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "my-extension" has no settings to configure.',
    );
  });

  it('should list settings with their values', async () => {
    const mockExtension = {
      name: 'my-extension',
      id: 'ext-id-123',
      path: '/extensions/my-extension',
      config: { name: 'my-extension' },
      settings: [
        {
          name: 'API Key',
          envVar: 'API_KEY',
          description: 'Your API key',
          sensitive: false,
        },
        {
          name: 'Secret Token',
          envVar: 'SECRET_TOKEN',
          description: 'A secret token',
          sensitive: true,
        },
      ],
    };
    mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
    mockGetScopedEnvContents
      .mockResolvedValueOnce({ API_KEY: 'my-api-key' }) // user scope
      .mockResolvedValueOnce({}); // workspace scope

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockGetScopedEnvContents).toHaveBeenCalledWith(
      mockExtension.config,
      mockExtension.id,
      'user',
      { workspaceDir: process.cwd(), extensionDir: mockExtension.path },
    );
    expect(mockGetScopedEnvContents).toHaveBeenCalledWith(
      mockExtension.config,
      mockExtension.id,
      'workspace',
      { workspaceDir: process.cwd(), extensionDir: mockExtension.path },
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Settings for "my-extension":',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith('\n- API Key (API_KEY)');
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Description: Your API key',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Value: my-api-key (user)',
    );
  });

  it('should show workspace scope for workspace-scoped settings', async () => {
    const mockExtension = {
      name: 'my-extension',
      id: 'ext-id-123',
      config: { name: 'my-extension' },
      settings: [
        {
          name: 'API Key',
          envVar: 'API_KEY',
          description: 'Your API key',
          sensitive: false,
        },
      ],
    };
    mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
    mockGetScopedEnvContents
      .mockResolvedValueOnce({ API_KEY: 'user-value' }) // user scope
      .mockResolvedValueOnce({ API_KEY: 'workspace-value' }); // workspace scope

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    // Workspace should override user, and show (workspace) scope
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Value: workspace-value (workspace)',
    );
  });

  it('should show [not set] for undefined settings', async () => {
    const mockExtension = {
      name: 'my-extension',
      id: 'ext-id-123',
      config: { name: 'my-extension' },
      settings: [
        {
          name: 'API Key',
          envVar: 'API_KEY',
          description: 'Your API key',
          sensitive: false,
        },
      ],
    };
    mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
    mockGetScopedEnvContents
      .mockResolvedValueOnce({}) // user scope
      .mockResolvedValueOnce({}); // workspace scope

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockWriteStdoutLine).toHaveBeenCalledWith('  Value: [not set]');
  });

  it('should show [value stored in keychain] for sensitive settings', async () => {
    const mockExtension = {
      name: 'my-extension',
      id: 'ext-id-123',
      config: { name: 'my-extension' },
      settings: [
        {
          name: 'Secret Token',
          envVar: 'SECRET_TOKEN',
          description: 'A secret token',
          sensitive: true,
        },
      ],
    };
    mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
    mockGetScopedEnvContents
      .mockResolvedValueOnce({ SECRET_TOKEN: 'secret-value' }) // user scope
      .mockResolvedValueOnce({}); // workspace scope

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Value: [value stored in keychain] (user)',
    );
  });

  it('should display non-sensitive workspace declaration defaults above user settings and below workspace overrides while ignoring sensitive defaults', async () => {
    const mockExtension = {
      name: 'my-extension',
      id: 'ext-id-123',
      path: '/extensions/my-extension',
      config: { name: 'my-extension' },
      settings: [
        {
          name: 'Base URL',
          envVar: 'API_BASE_URL',
          description: 'API base',
          sensitive: false,
        },
        {
          name: 'Mode',
          envVar: 'MODE',
          description: 'Mode',
          sensitive: false,
        },
        {
          name: 'Secret Token',
          envVar: 'SECRET_TOKEN',
          description: 'Secret',
          sensitive: true,
        },
      ],
    };
    mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
    mockGetExtensionSettingsPathOptions.mockReturnValueOnce({
      workspaceDir: process.cwd(),
      extensionDir: mockExtension.path,
      projectDefaults: {
        API_BASE_URL: 'https://declared.example.com',
        MODE: 'declared-mode',
        SECRET_TOKEN: 'leaked-in-repo',
      },
    });
    mockGetScopedEnvContents
      .mockResolvedValueOnce({ API_BASE_URL: 'https://user.example.com' })
      .mockResolvedValueOnce({ MODE: 'host-workspace' });

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Value: https://declared.example.com (workspace default)',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Value: host-workspace (workspace)',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith('  Value: [not set]');
  });

  it('forwards versioned settings path coordinates to both scoped env reads', async () => {
    const versionedExtension = {
      name: 'my-extension',
      id: 'a'.repeat(64),
      path: '/qwen-home/extension-versions/my-extension/2.0.0-aaaaaaaa',
      versionSlot: '2.0.0-aaaaaaaa',
      config: { name: 'my-extension' },
      settings: [
        {
          name: 'API Key',
          envVar: 'API_KEY',
          description: 'Your API key',
          sensitive: false,
        },
      ],
    };
    const pathOptions: ExtensionSettingsPathOptions = {
      workspaceDir: '/ws/current',
      extensionDir: versionedExtension.path,
      workspaceEnvFilePath:
        '/qwen-home/extension-store/workspace-env/id/ws-hash.env',
      userSettingsDir: '/qwen-home/extension-store/user-settings/my-extension',
      userSettingsKey: 'stable-source-key',
    };
    mockGetLoadedExtensions.mockReturnValueOnce([versionedExtension]);
    mockGetExtensionSettingsPathOptions.mockReturnValueOnce(pathOptions);
    mockGetScopedEnvContents
      .mockResolvedValueOnce({ API_KEY: 'user-val' })
      .mockResolvedValueOnce({ API_KEY: 'slot-ws-val' });

    const parser = yargs([]).command(settingsCommand);
    await parser.parseAsync('settings list my-extension');

    expect(mockGetExtensionSettingsPathOptions).toHaveBeenCalledWith(
      versionedExtension,
    );
    expect(mockGetScopedEnvContents).toHaveBeenNthCalledWith(
      1,
      versionedExtension.config,
      versionedExtension.id,
      'user',
      pathOptions,
    );
    expect(mockGetScopedEnvContents).toHaveBeenNthCalledWith(
      2,
      versionedExtension.config,
      versionedExtension.id,
      'workspace',
      pathOptions,
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Value: slot-ws-val (workspace)',
    );
  });
});
