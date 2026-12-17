/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest';
import { handleSync } from './sync.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { isWorkspaceTrusted } from '@qwen-code/settings/config/trustedFolders.js';
import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockIsExtensionCommittedWithWarningsError = vi.hoisted(() => vi.fn());
const mockInitializeI18n = vi.hoisted(() => vi.fn());
const mockResolveLanguageSetting = vi.hoisted(() =>
  vi.fn((language?: string) => language || 'auto'),
);

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: vi.fn(),
}));

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/extension/extensionManager.js', () => ({
  ExtensionManager: vi.fn(),
  isExtensionCommittedWithWarningsError:
    mockIsExtensionCommittedWithWarningsError,
}));

vi.mock('@qwen-code/qwen-code-core/telemetry/config.js', () => ({
  resolveExtensionTelemetryProxy: vi.fn(() => undefined),
  resolveUsageStatisticsEnabled: vi.fn(() => false),
}));

vi.mock('../../i18n/index.js', () => ({
  getCurrentLanguage: () => 'en',
  initializeI18n: mockInitializeI18n,
  resolveLanguageSetting: mockResolveLanguageSetting,
  t: (text: string, params?: Record<string, string>) =>
    params
      ? Object.entries(params).reduce(
          (acc, [key, value]) => acc.replace(`{{${key}}}`, value),
          text,
        )
      : text,
}));

describe('extensions sync command', () => {
  const mockedLoadSettings = loadSettings as Mock;
  const mockedIsWorkspaceTrusted = isWorkspaceTrusted as Mock;
  const MockedExtensionManager = ExtensionManager as unknown as Mock;
  let mockSyncWorkspaceExtensions: Mock;
  let exitSpy: MockInstance;

  beforeEach(() => {
    vi.resetAllMocks();
    mockWriteStdoutLine.mockClear();
    mockWriteStderrLine.mockClear();
    mockSyncWorkspaceExtensions = vi.fn().mockResolvedValue({
      installed: [],
      alreadyPresent: [],
    });
    MockedExtensionManager.mockImplementation(() => ({
      syncWorkspaceExtensions: mockSyncWorkspaceExtensions,
    }));
    mockedLoadSettings.mockReturnValue({ merged: {} });
    mockedIsWorkspaceTrusted.mockReturnValue({ isTrusted: true });
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
  });

  it.each([false, undefined])(
    'fails closed when workspace trust is %s',
    async (isTrusted) => {
      mockedIsWorkspaceTrusted.mockReturnValue({ isTrusted });

      await handleSync({ consent: true });

      expect(MockedExtensionManager).not.toHaveBeenCalled();
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        expect.stringMatching(/untrusted workspace/i),
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    },
  );

  it('initializes i18n from the loaded language setting', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: { general: { language: 'zh' } },
    });

    await handleSync({ consent: true });

    expect(mockResolveLanguageSetting).toHaveBeenCalledWith('zh');
    expect(mockInitializeI18n).toHaveBeenCalledWith('zh');
  });

  it('syncs declared workspace extensions in a trusted workspace', async () => {
    mockSyncWorkspaceExtensions.mockResolvedValue({
      installed: [{ name: 'my-ext', version: '2.0.0' }],
      alreadyPresent: [],
      disabledCount: 0,
    });

    await handleSync({ consent: true });

    expect(MockedExtensionManager).toHaveBeenCalledWith(
      expect.objectContaining({ isWorkspaceTrusted: true }),
    );
    expect(mockSyncWorkspaceExtensions).toHaveBeenCalledOnce();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Synced workspace extension "my-ext" (2.0.0).',
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('reports no enabled extensions require sync when every declaration is disabled', async () => {
    mockSyncWorkspaceExtensions.mockResolvedValue({
      installed: [],
      alreadyPresent: [],
      disabledCount: 1,
    });

    await handleSync({ consent: true });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'No enabled workspace extensions require synchronization.',
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('treats a committed-with-warnings error as a warning, not a hard failure', async () => {
    mockSyncWorkspaceExtensions.mockRejectedValue(
      new Error('Extension "foo" committed with warnings'),
    );
    mockIsExtensionCommittedWithWarningsError.mockReturnValue(true);

    await handleSync({ consent: true });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringMatching(/^Warning: Extension "foo"/),
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('prints warnings returned by a sync that still installed every declaration', async () => {
    mockSyncWorkspaceExtensions.mockResolvedValue({
      installed: [{ name: 'bar', version: '1.0.0' }],
      alreadyPresent: [],
      disabledCount: 0,
      warnings: [
        { code: 'extension_reload_failed', error: 'simulated reload failure' },
      ],
    });

    await handleSync({ consent: true });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Warning: extension_reload_failed: simulated reload failure',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Synced workspace extension "bar" (1.0.0).',
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
