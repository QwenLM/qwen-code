/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { updateCommand, handleUpdate } from './update.js';
import yargs from 'yargs';
import { ExtensionUpdateState } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { setLanguageAsync } from '../../i18n/index.js';

const mockGetLoadedExtensions = vi.hoisted(() => vi.fn());
const mockLoadSettings = vi.hoisted(() =>
  vi.fn(() => ({ merged: { general: { language: 'en' } } })),
);
const mockUpdateExtension = vi.hoisted(() => vi.fn());
const mockCheckForAllExtensionUpdates = vi.hoisted(() => vi.fn());
const mockUpdateAllUpdatableExtensions = vi.hoisted(() => vi.fn());
const mockCheckForExtensionUpdate = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: mockLoadSettings,
}));

vi.mock('./utils.js', () => ({
  getExtensionManager: vi.fn().mockResolvedValue({
    getExtensionsForUpdate: mockGetLoadedExtensions,
    updateExtension: mockUpdateExtension,
    checkForAllExtensionUpdates: mockCheckForAllExtensionUpdates,
    updateAllUpdatableExtensions: mockUpdateAllUpdatableExtensions,
  }),
}));

vi.mock('@qwen-code/qwen-code-core/extension/github.js', () => ({
  checkForExtensionUpdate: mockCheckForExtensionUpdate,
}));

vi.mock('@qwen-code/qwen-code-core/extension/extensionManager.js', () => ({
  ExtensionUpdateState: {
    UPDATE_AVAILABLE: 'update available',
    UP_TO_DATE: 'up to date',
    NOT_UPDATABLE: 'not updatable',
    ERROR: 'error',
  },
}));

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions update command', () => {
  it('should fail if neither name nor --all is provided', () => {
    const validationParser = yargs([])
      .command(updateCommand)
      .fail(false)
      .locale('en');
    expect(() => validationParser.parse('update')).toThrow(
      'Either an extension name or --all must be provided',
    );
  });

  it('should fail if both name and --all are provided', () => {
    const validationParser = yargs([])
      .command(updateCommand)
      .fail(false)
      .locale('en');
    expect(() => validationParser.parse('update test-extension --all')).toThrow(
      /Arguments .* are mutually exclusive/,
    );
  });

  it('should accept --all flag', async () => {
    const parser = yargs([]).command(updateCommand).fail(false).locale('en');
    await expect(parser.parseAsync('update --all')).resolves.toMatchObject({
      all: true,
    });
  });

  it('should accept an extension name', async () => {
    const parser = yargs([]).command(updateCommand).fail(false).locale('en');
    await expect(
      parser.parseAsync('update test-extension'),
    ).resolves.toMatchObject({ name: 'test-extension' });
  });
});

describe('handleUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('update by name', () => {
    it('should show message when extension is not found', async () => {
      mockGetLoadedExtensions.mockReturnValueOnce([]);

      await handleUpdate({ name: 'non-existent-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "non-existent-extension" not found.',
      );
    });

    it('should show message when extension has no install metadata', async () => {
      mockGetLoadedExtensions.mockReturnValueOnce([
        { name: 'test-extension', installMetadata: undefined },
      ]);

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Unable to install extension "test-extension" due to missing install metadata',
      );
    });

    it('should show message when extension is already up to date', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.UP_TO_DATE,
      );

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "test-extension" is already up to date.',
      );
    });

    it('reports credential failures in the selected language', async () => {
      mockGetLoadedExtensions.mockReturnValueOnce([
        { name: 'private', installMetadata: { type: 'git' } },
      ]);
      mockCheckForExtensionUpdate.mockRejectedValueOnce(
        Object.assign(new Error('Git authentication failed.'), {
          code: 'extension_credential_unavailable',
        }),
      );
      mockLoadSettings.mockReturnValueOnce({
        merged: { general: { language: 'zh' } },
      });
      try {
        await handleUpdate({ name: 'private' });
        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          '请检查 Git 凭据，然后重试更新。',
        );
      } finally {
        await setLanguageAsync('en');
      }
    });

    it('guides users to switch versions instead of reporting a workspace slot as up to date', async () => {
      mockGetLoadedExtensions.mockReturnValueOnce([
        {
          name: 'test-extension',
          versionSlot: '1.0.0',
          installMetadata: { type: 'npm', source: 'test-extension' },
        },
      ]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.NOT_UPDATABLE,
      );

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledExactlyOnceWith(
        'Install a new version of "test-extension" with --scope workspace to switch this workspace to it.',
      );
    });

    it('should update extension when update is available', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.UPDATE_AVAILABLE,
      );
      mockUpdateExtension.mockResolvedValueOnce({
        name: 'test-extension',
        originalVersion: '1.0.0',
        updatedVersion: '2.0.0',
      });

      await handleUpdate({ name: 'test-extension' });

      expect(mockUpdateExtension).toHaveBeenCalledWith(
        mockExtension,
        ExtensionUpdateState.UPDATE_AVAILABLE,
        expect.any(Function),
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "test-extension" successfully updated: 1.0.0 → 2.0.0.',
      );
    });

    it('should surface committed update warnings', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.UPDATE_AVAILABLE,
      );
      mockUpdateExtension.mockResolvedValueOnce({
        name: 'test-extension',
        originalVersion: '1.0.0',
        updatedVersion: '2.0.0',
        warnings: [
          {
            code: 'extension_settings_legacy_sync_failed',
            error: 'keychain unavailable',
          },
        ],
      });

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Extension "test-extension" updated with warning extension_settings_legacy_sync_failed: keychain unavailable',
      );
    });

    it('should show up to date message when versions are the same after update', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.UPDATE_AVAILABLE,
      );
      mockUpdateExtension.mockResolvedValueOnce({
        name: 'test-extension',
        originalVersion: '1.0.0',
        updatedVersion: '1.0.0',
      });

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "test-extension" is already up to date.',
      );
    });

    it('should handle errors during update', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockRejectedValueOnce(
        new Error('Update check failed'),
      );

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStderrLine).toHaveBeenCalledWith('Update check failed');
    });
  });

  describe('update all', () => {
    it('should show message when no extensions to update', async () => {
      mockCheckForAllExtensionUpdates.mockResolvedValueOnce(undefined);
      mockUpdateAllUpdatableExtensions.mockResolvedValueOnce([]);

      await handleUpdate({ all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'No extensions to update.',
      );
    });

    it('should update all extensions with updates available', async () => {
      mockCheckForAllExtensionUpdates.mockResolvedValueOnce(undefined);
      mockUpdateAllUpdatableExtensions.mockResolvedValueOnce([
        {
          name: 'extension-1',
          originalVersion: '1.0.0',
          updatedVersion: '2.0.0',
        },
        {
          name: 'extension-2',
          originalVersion: '1.0.0',
          updatedVersion: '1.5.0',
        },
      ]);

      await handleUpdate({ all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "extension-1" successfully updated: 1.0.0 → 2.0.0.\n' +
          'Extension "extension-2" successfully updated: 1.0.0 → 1.5.0.',
      );
    });

    it('should filter out extensions with same version after update', async () => {
      mockCheckForAllExtensionUpdates.mockResolvedValueOnce(undefined);
      mockUpdateAllUpdatableExtensions.mockResolvedValueOnce([
        {
          name: 'extension-1',
          originalVersion: '1.0.0',
          updatedVersion: '2.0.0',
        },
        {
          name: 'extension-2',
          originalVersion: '1.0.0',
          updatedVersion: '1.0.0',
        },
      ]);

      await handleUpdate({ all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "extension-1" successfully updated: 1.0.0 → 2.0.0.',
      );
    });

    it('should handle errors during update all', async () => {
      mockCheckForAllExtensionUpdates.mockRejectedValueOnce(
        new Error('Update all failed'),
      );

      await handleUpdate({ all: true });

      expect(mockWriteStderrLine).toHaveBeenCalledWith('Update all failed');
    });
  });
});
