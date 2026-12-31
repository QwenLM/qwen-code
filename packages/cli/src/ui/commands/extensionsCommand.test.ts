/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { setLanguageAsync } from '../../i18n/index.js';
import { MessageType } from '../types.js';
import { extensionsCommand } from './extensionsCommand.js';
import { type CommandContext } from './types.js';
import {
  describe,
  it,
  expect,
  vi,
  afterEach,
  beforeEach,
  type MockedFunction,
} from 'vitest';

import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { parseInstallSource } from '@qwen-code/qwen-code-core/extension/marketplace.js';

const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/qwen-code-core/utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: mockOpenBrowserSecurely,
}));

vi.mock('@qwen-code/qwen-code-core/extension/marketplace.js', () => ({
  parseInstallSource: vi.fn(),
}));

const mockGetExtensions = vi.fn();
const mockGetLoadedExtensions = vi.fn();
const mockInstallExtension = vi.fn();

const createMockExtensionManager = () => ({
  installExtension: mockInstallExtension,
  getLoadedExtensions: mockGetLoadedExtensions,
});

describe('extensionsCommand', () => {
  let mockContext: CommandContext;
  let mockExtensionManager: ReturnType<typeof createMockExtensionManager>;

  beforeEach(() => {
    vi.resetAllMocks();
    mockOpenBrowserSecurely.mockResolvedValue(undefined);
    mockExtensionManager = createMockExtensionManager();
    mockGetExtensions.mockReturnValue([]);
    mockGetLoadedExtensions.mockReturnValue([]);
    mockContext = createMockCommandContext({
      services: {
        config: {
          getExtensions: mockGetExtensions,
          getWorkingDir: () => '/test/dir',
          getExtensionManager: () =>
            mockExtensionManager as unknown as ExtensionManager,
        },
      },
      ui: {
        dispatchExtensionStateUpdate: vi.fn(),
      },
    });
  });

  describe('explore', () => {
    const exploreAction = extensionsCommand.subCommands?.find(
      (cmd) => cmd.name === 'explore',
    )?.action;

    if (!exploreAction) {
      throw new Error('Explore action not found');
    }

    it('should open the selected extensions gallery through the shared browser helper', async () => {
      vi.stubEnv('NODE_ENV', 'development');
      await exploreAction(mockContext, 'Gemini');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Opening extensions page in your browser: https://geminicli.com/extensions/',
        },
        expect.any(Number),
      );
      expect(mockOpenBrowserSecurely).toHaveBeenCalledWith(
        'https://geminicli.com/extensions/',
      );
    });

    it('should show the URL when browser launch fails', async () => {
      vi.stubEnv('NODE_ENV', 'development');
      mockOpenBrowserSecurely.mockRejectedValue(new Error('no browser'));

      await exploreAction(mockContext, 'ClaudeCode');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Failed to open browser. Check out the extensions gallery at https://claudemarketplaces.com/',
        },
        expect.any(Number),
      );
    });
  });

  describe('default action (manage)', () => {
    it('should open extensions manager dialog when extensions exist', async () => {
      if (!extensionsCommand.action) throw new Error('Action not defined');
      mockGetExtensions.mockReturnValue([{ name: 'test-ext', isActive: true }]);
      const result = await extensionsCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'extensions_manage',
      });
    });

    it('should open extensions manager dialog when no extensions installed', async () => {
      if (!extensionsCommand.action) throw new Error('Action not defined');
      mockGetExtensions.mockReturnValue([]);
      const result = await extensionsCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'extensions_manage',
      });
    });
  });

  describe('manage', () => {
    const manageAction = extensionsCommand.subCommands?.find(
      (cmd) => cmd.name === 'manage',
    )?.action;

    if (!manageAction) {
      throw new Error('Manage action not found');
    }

    it('should return dialog action for extensions manager', async () => {
      mockGetExtensions.mockReturnValue([{ name: 'test-ext', isActive: true }]);
      const result = await manageAction(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'extensions_manage',
      });
    });

    it('should return dialog action even when no extensions installed', async () => {
      mockGetExtensions.mockReturnValue([]);
      const result = await manageAction(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'extensions_manage',
      });
    });
  });

  describe('list subcommand display name disambiguation', () => {
    afterEach(async () => {
      await setLanguageAsync('en');
    });

    it('appends manifest name when extensions share a localized displayName', async () => {
      const sharedDisplayName = { en: 'Order Helper', zh: '订单助手' };
      mockGetExtensions.mockReturnValue([
        {
          name: 'order-tools',
          isActive: true,
          config: {
            name: 'order-tools',
            version: '1.0.0',
            _rawLocalizable: { displayName: sharedDisplayName },
          },
        },
        {
          name: 'another-order',
          isActive: true,
          config: {
            name: 'another-order',
            version: '1.0.0',
            _rawLocalizable: { displayName: sharedDisplayName },
          },
        },
      ]);
      const list = extensionsCommand.subCommands!.find(
        (command) => command.name === 'list',
      )!;

      await setLanguageAsync('en');
      const enResult = await list.action!(mockContext, '');
      expect(enResult).toMatchObject({
        type: 'message',
        content: expect.stringContaining(
          '- [✓] **Order Helper** (order-tools)',
        ),
      });
      expect(enResult).toMatchObject({
        type: 'message',
        content: expect.stringContaining(
          '- [✓] **Order Helper** (another-order)',
        ),
      });

      await setLanguageAsync('zh');
      const zhResult = await list.action!(mockContext, '');
      expect(zhResult).toMatchObject({
        type: 'message',
        content: expect.stringContaining('- [✓] **订单助手** (order-tools)'),
      });
      expect(zhResult).toMatchObject({
        type: 'message',
        content: expect.stringContaining('- [✓] **订单助手** (another-order)'),
      });
    });

    it('omits manifest name suffix when displayName is absent or matches name, and preserves status, capabilities, and description', async () => {
      mockGetExtensions.mockReturnValue([
        {
          name: 'plain-ext',
          isActive: true,
        },
        {
          name: 'same-label',
          displayName: 'same-label',
          isActive: false,
        },
        {
          name: 'order-tools',
          displayName: 'Order Helper',
          config: {
            name: 'order-tools',
            version: '1.0.0',
            description: 'Manages order workflows',
          },
          isActive: false,
          mcpServers: { orders: {} },
        },
      ]);
      const list = extensionsCommand.subCommands!.find(
        (command) => command.name === 'list',
      )!;
      const result = await list.action!(mockContext, '');

      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining('- [✓] **plain-ext**\n'),
      });
      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining('- [✗] **same-label**\n'),
      });
      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining(
          '- [✗] **Order Helper** (order-tools) [1 MCP server]\n  Manages order workflows\n',
        ),
      });
    });
  });

  describe('list subcommand capability counts', () => {
    afterEach(async () => {
      await setLanguageAsync('en');
    });

    it.each([
      ['en', 1, '1 MCP server, 1 skill, 1 command'],
      ['en', 2, '2 MCP servers, 2 skills, 2 commands'],
      ['ru', 1, '1 MCP-сервер, 1 навык, 1 команда'],
      ['ru', 2, '2 MCP-сервера, 2 навыка, 2 команды'],
      ['ru', 11, '11 MCP-серверов, 11 навыков, 11 команд'],
      ['ru', 21, '21 MCP-сервер, 21 навык, 21 команда'],
    ] as const)(
      'formats %s capability counts of %i',
      async (language, count, expected) => {
        await setLanguageAsync(language);
        const capabilities = Array.from({ length: count }, (_, i) => [
          `cap-${i}`,
          {},
        ]);
        mockGetExtensions.mockReturnValue([
          {
            name: 'test-extension',
            isActive: true,
            mcpServers: Object.fromEntries(capabilities),
            skills: capabilities,
            commands: capabilities,
          },
        ]);
        const list = extensionsCommand.subCommands!.find(
          (command) => command.name === 'list',
        )!;
        const result = await list.action!(mockContext, '');

        expect(result).toMatchObject({
          type: 'message',
          content: expect.stringContaining(`**test-extension** [${expected}]`),
        });
      },
    );
  });

  describe('install', () => {
    const installAction = extensionsCommand.subCommands?.find(
      (cmd) => cmd.name === 'install',
    )?.action;

    if (!installAction) {
      throw new Error('Install action not found');
    }

    const mockParseInstallSource = parseInstallSource as MockedFunction<
      typeof parseInstallSource
    >;

    // Create a real ExtensionManager mock that passes instanceof check
    let realMockExtensionManager: ExtensionManager;

    beforeEach(() => {
      vi.resetAllMocks();
      // Create a mock that inherits from ExtensionManager prototype
      realMockExtensionManager = Object.create(ExtensionManager.prototype);
      realMockExtensionManager.installExtension = mockInstallExtension;

      mockContext = createMockCommandContext({
        services: {
          config: {
            getExtensions: mockGetExtensions,
            getWorkingDir: () => '/test/dir',
            getExtensionManager: () => realMockExtensionManager,
          },
        },
        ui: {
          dispatchExtensionStateUpdate: vi.fn(),
        },
      });
    });

    it('should show usage if no source is provided', async () => {
      await installAction(mockContext, '');
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Usage: /extensions install <source>',
        },
        expect.any(Number),
      );
    });

    it('should install extension successfully', async () => {
      mockParseInstallSource.mockResolvedValue({
        type: 'git',
        source: 'https://github.com/test/extension',
      });
      mockInstallExtension.mockResolvedValue({
        name: 'test-extension',
        version: '1.0.0',
      });

      await installAction(mockContext, 'https://github.com/test/extension');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Installing extension from "https://github.com/test/extension"...',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Extension "test-extension" installed successfully.',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.reloadCommands).toHaveBeenCalled();
    });

    it('shows a warning and reloads commands after a committed install warning', async () => {
      mockParseInstallSource.mockResolvedValue({
        type: 'git',
        source: 'https://github.com/test/extension',
      });
      mockInstallExtension.mockRejectedValue(
        Object.assign(
          new Error('Extension committed but could not be reloaded.'),
          {
            code: 'extension_committed_with_warnings',
            committed: true,
            identity: { id: 'test-extension', name: 'test-extension' },
            warnings: [],
          },
        ),
      );

      await installAction(mockContext, 'https://github.com/test/extension');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.WARNING,
          text: 'Extension was installed but could not be reloaded: Extension committed but could not be reloaded.',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.reloadCommands).toHaveBeenCalled();
    });

    it('should redact URL credentials in install progress messages', async () => {
      mockParseInstallSource.mockResolvedValue({
        type: 'git',
        source: 'https://user:token@example.com/test/extension',
      });
      mockInstallExtension.mockResolvedValue({
        name: 'test-extension',
        version: '1.0.0',
      });

      await installAction(
        mockContext,
        'https://user:token@example.com/test/extension',
      );

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Installing extension from "https://***REDACTED***@example.com/test/extension"...',
        },
        expect.any(Number),
      );
    });

    it('should handle install errors', async () => {
      mockParseInstallSource.mockRejectedValue(
        new Error('Install source not found.'),
      );

      await installAction(mockContext, '/invalid/path');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Failed to install extension from "/invalid/path": Install source not found.',
        },
        expect.any(Number),
      );
    });

    it('should redact URL credentials in install error messages and causes', async () => {
      mockParseInstallSource.mockRejectedValue(
        new Error(
          'Install source not found: https://user:token@example.com/test/extension',
        ),
      );

      await installAction(
        mockContext,
        'https://user:token@example.com/test/extension',
      );

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Failed to install extension from "https://***REDACTED***@example.com/test/extension": Install source not found: https://***REDACTED***@example.com/test/extension',
        },
        expect.any(Number),
      );
    });
  });
});
