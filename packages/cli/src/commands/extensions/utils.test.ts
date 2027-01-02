/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getExtensionManager, extensionToOutputString } from './utils.js';
import { getCurrentLanguage, initializeI18n, t } from '../../i18n/index.js';
import type { Extension, ExtensionManager } from '@qwen-code/qwen-code-core';

const mockRefreshCache = vi.fn();
const mockExtensionManagerInstance = {
  refreshCache: mockRefreshCache,
};
const mockLoadSettings = vi.hoisted(() => vi.fn());

vi.mock(
  '@qwen-code/qwen-code-core/extension/extensionManager.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/extension/extensionManager.js')
      >();
    return {
      ...actual,
      ExtensionManager: vi
        .fn()
        .mockImplementation(() => mockExtensionManagerInstance),
    };
  },
);

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  SettingScope: {
    User: 'User',
    Workspace: 'Workspace',
    System: 'System',
    SystemDefaults: 'SystemDefaults',
  },
  loadSettings: mockLoadSettings,
}));

vi.mock('./consent.js', () => ({
  requestConsentOrFail: vi.fn(),
  requestConsentNonInteractive: vi.fn(),
  requestChoicePluginNonInteractive: vi.fn(),
}));

describe('getExtensionManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('QWEN_CODE_LANG', 'en');
    mockRefreshCache.mockResolvedValue(undefined);
    mockLoadSettings.mockReturnValue({ merged: {}, isTrusted: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should return an ExtensionManager instance', async () => {
    const manager = await getExtensionManager();

    expect(manager).toBeDefined();
    expect(manager).toBe(mockExtensionManagerInstance);
  });

  it('should call refreshCache on the ExtensionManager', async () => {
    await getExtensionManager();

    expect(mockRefreshCache).toHaveBeenCalled();
  });

  it('initializes i18n from the language setting before building the manager', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');
    mockLoadSettings.mockReturnValue({
      merged: { general: { language: 'zh' } },
    });
    // Empty so the setting, not the environment, decides the locale.
    vi.stubEnv('QWEN_CODE_LANG', '');
    try {
      await getExtensionManager();

      // The manager captures the locale at construction, so standalone
      // extension subcommands only localize if i18n is initialized first.
      expect(ExtensionManager).toHaveBeenCalledWith(
        expect.objectContaining({ locale: 'zh' }),
      );
    } finally {
      await initializeI18n('en');
    }
  });

  it('should use current working directory as workspace', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');

    await getExtensionManager();

    expect(ExtensionManager).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDir: process.cwd(),
      }),
    );
  });

  it('uses an explicit workspace directory when provided', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');

    await getExtensionManager('/workspace');

    expect(mockLoadSettings).toHaveBeenCalledWith('/workspace');
    expect(ExtensionManager).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDir: '/workspace',
      }),
    );
  });

  it('forwards the resolved telemetry opt-out and proxy to the ExtensionManager', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');
    mockLoadSettings.mockReturnValue({
      merged: {
        privacy: { usageStatisticsEnabled: false },
        proxy: 'http://settings-proxy:8080',
      },
    });
    // The real resolvers consult the ambient env; pin it out of the
    // assertion so the test decides the outcome, not the runner's env.
    const envKeys = [
      'QWEN_USAGE_STATISTICS_ENABLED',
      'HTTPS_PROXY',
      'https_proxy',
      'HTTP_PROXY',
      'http_proxy',
    ];
    const saved = envKeys.map(
      (key) => [key, process.env[key]] as [string, string | undefined],
    );
    for (const key of envKeys) delete process.env[key];
    try {
      await getExtensionManager();

      expect(ExtensionManager).toHaveBeenCalledWith(
        expect.objectContaining({
          usageStatisticsEnabled: false,
          proxy: 'http://settings-proxy:8080',
        }),
      );
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('resolves consent from the env term and the proxy from the env fallback at this call site', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');
    // Settings alone would opt out and declare no proxy, so only the env terms
    // can produce the expected values: replacing the two resolver calls in
    // `utils.ts` with raw `settings.privacy?.usageStatisticsEnabled ?? true` /
    // `settings.proxy` reads reds this case, which is what re-opens the
    // `QwenLogger.getInstance` gate for enable/disable/link/update. The
    // winners are opposite on purpose — consent is env-then-settings, proxy
    // settings-then-env.
    mockLoadSettings.mockReturnValue({
      merged: { privacy: { usageStatisticsEnabled: false } },
    });
    const envKeys = [
      'QWEN_USAGE_STATISTICS_ENABLED',
      'HTTPS_PROXY',
      'https_proxy',
      'HTTP_PROXY',
      'http_proxy',
    ];
    const saved = envKeys.map(
      (key) => [key, process.env[key]] as [string, string | undefined],
    );
    for (const key of envKeys) delete process.env[key];
    process.env['QWEN_USAGE_STATISTICS_ENABLED'] = 'true';
    process.env['HTTPS_PROXY'] = 'http://env-proxy:3128';
    try {
      await getExtensionManager();

      expect(ExtensionManager).toHaveBeenCalledWith(
        expect.objectContaining({
          usageStatisticsEnabled: true,
          proxy: 'http://env-proxy:3128',
        }),
      );
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('uses the requested workspace trust rather than the launch directory trust', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');
    mockLoadSettings.mockImplementation((dir: string) => ({
      merged: {},
      isTrusted: dir === '/trusted',
    }));

    await getExtensionManager('/untrusted');
    expect(ExtensionManager).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceDir: '/untrusted',
        isWorkspaceTrusted: false,
      }),
    );
    await getExtensionManager('/trusted');
    expect(ExtensionManager).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceDir: '/trusted',
        isWorkspaceTrusted: true,
      }),
    );
    expect(mockLoadSettings).toHaveBeenNthCalledWith(1, '/untrusted');
    expect(mockLoadSettings).toHaveBeenNthCalledWith(2, '/trusted');
  });
});

describe('extensionToOutputString', () => {
  const mockIsEnabled = vi.fn();
  const mockExtensionManager = {
    isEnabled: mockIsEnabled,
  } as unknown as ExtensionManager;

  const createMockExtension = (overrides = {}): Extension => ({
    id: 'test-ext-id',
    name: 'test-extension',
    version: '1.0.0',
    isActive: true,
    path: '/path/to/extension',
    contextFiles: [],
    config: { name: 'test-extension', version: '1.0.0' },
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsEnabled.mockReturnValue(true);
  });

  it('should include status icon when inline is false', () => {
    const extension = createMockExtension();
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
      false,
    );

    // Should contain either ✓ or ✗ (with ANSI color codes)
    expect(result).toMatch(/test-extension/);
    expect(result).toContain('(1.0.0)');
  });

  it('compares the resolved title with the command name in each locale', async () => {
    const previousLanguage = getCurrentLanguage();
    const extension = createMockExtension({
      displayName: 'test-extension',
      config: {
        name: 'test-extension',
        version: '1.0.0',
        _rawLocalizable: {
          displayName: { en: 'test-extension', zh: '示例工具' },
        },
      },
    });
    const render = () =>
      extensionToOutputString(extension, mockExtensionManager, '/workspace');
    try {
      await initializeI18n('en');
      expect(render()).not.toContain('Name:');

      await initializeI18n('zh');
      expect(render()).toContain(
        `示例工具 (1.0.0)\n ${t('Name:')} test-extension\n`,
      );
    } finally {
      await initializeI18n(previousLanguage);
    }
  });

  it('shows the exact command name for a case-only display name difference', () => {
    const result = extensionToOutputString(
      createMockExtension({ displayName: 'Test-Extension' }),
      mockExtensionManager,
      '/workspace',
    );

    expect(result).toContain(
      `Test-Extension (1.0.0)\n ${t('Name:')} test-extension\n`,
    );
  });

  it.each([undefined, 'test-extension'])(
    'omits a redundant name when displayName is %s',
    (displayName) => {
      const result = extensionToOutputString(
        createMockExtension({ displayName }),
        mockExtensionManager,
        '/workspace',
      );

      expect(result).toContain('test-extension (1.0.0)');
      expect(result).not.toContain(t('Name:'));
    },
  );

  it('should exclude status icon when inline is true', () => {
    const extension = createMockExtension();
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
      true,
    );

    // Should start with extension name (after stripping potential whitespace)
    expect(result.trim()).toMatch(/^test-extension/);
  });

  it('should default inline to false', () => {
    const extension = createMockExtension();
    const resultWithoutInline = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );
    const resultWithInlineFalse = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
      false,
    );

    expect(resultWithoutInline).toEqual(resultWithInlineFalse);
  });

  it('should include description when present', () => {
    const extension = createMockExtension({
      config: {
        name: 'test-extension',
        version: '1.0.0',
        description: 'A helpful test extension',
      },
    });
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).toContain('Description:');
    expect(result).toContain('A helpful test extension');
  });

  it('should strip ANSI escape codes from description', () => {
    const extension = createMockExtension({
      config: {
        name: 'test-extension',
        version: '1.0.0',
        description: '\x1b[31mMalicious\x1b[0m description',
      },
    });
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).toContain('Malicious description');
    expect(result).not.toContain('\x1b[31m');
  });

  it('should handle non-string description gracefully', () => {
    const extension = createMockExtension({
      config: {
        name: 'test-extension',
        version: '1.0.0',
        description: 42,
      },
    });
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).not.toContain('Description:');
  });

  it('should not include description line when absent', () => {
    const extension = createMockExtension();
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).not.toContain('Description:');
  });

  it('should redact URL credentials in install source output', () => {
    const extension = createMockExtension({
      installMetadata: {
        type: 'git',
        source: 'https://user:token@example.com/owner/repo.git',
      },
    });

    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
      true,
    );

    expect(result).toContain(
      'https://***REDACTED***@example.com/owner/repo.git',
    );
    expect(result).not.toContain('user');
    expect(result).not.toContain('token');
  });

  it('should display the native Agent Plugins origin', () => {
    const extension = createMockExtension({
      installMetadata: {
        type: 'local',
        source: '/path/to/portable-plugin',
        originSource: 'AgentPlugins',
      },
    });

    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).toContain('Origin: AgentPlugins');
  });

  it('renders the version slot tag, user enablement, and bound workspaces for versioned installs', () => {
    const extension = createMockExtension({
      version: '2.0.0',
      versionSlot: '2.0.0-a1b2c3d4',
      isActive: true,
      config: { name: 'test-extension', version: '2.0.0' },
    });

    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace/a',
      false,
      ['/workspace/a', '/workspace/b'],
    );

    expect(result).toContain('test-extension (2.0.0) [slot: 2.0.0-a1b2c3d4]');
    expect(result).toContain('Enabled (User): false');
    expect(result).toContain('Enabled (Workspace): true');
    expect(result).toContain('Workspaces: /workspace/a, /workspace/b');
  });
});
