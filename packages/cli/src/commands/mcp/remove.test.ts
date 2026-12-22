/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import yargs from 'yargs';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { removeCommand } from './remove.js';

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockRevokeAndClearCredentials = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(),
    writeFile: vi.fn(),
  };
});

vi.mock('@qwen-code/settings/config/settings.js', async () => {
  const actual = await vi.importActual(
    '@qwen-code/settings/config/settings.js',
  );
  return {
    ...actual,
    loadSettings: vi.fn(),
  };
});

vi.mock('@qwen-code/qwen-code-core/mcp/oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(() => ({})),
}));

vi.mock('@qwen-code/qwen-code-core/mcp/oauth-provider.js', () => ({
  MCPOAuthProvider: vi.fn(() => ({
    revokeAndClearCredentials: mockRevokeAndClearCredentials,
  })),
}));

const mockedLoadSettings = loadSettings as vi.Mock;

describe('mcp remove command', () => {
  let parser: yargs.Argv;
  let mockSetValue: vi.Mock;
  let mockSettings: Record<string, unknown>;

  beforeEach(() => {
    vi.resetAllMocks();
    const yargsInstance = yargs([]).command(removeCommand);
    parser = yargsInstance;
    mockSetValue = vi.fn();
    mockSettings = {
      mcpServers: {
        'test-server': {
          command: 'echo "hello"',
        },
      },
    };
    mockedLoadSettings.mockReturnValue({
      forScope: () => ({ settings: mockSettings }),
      setValue: mockSetValue,
    });
    mockWriteStdoutLine.mockClear();
    mockRevokeAndClearCredentials.mockClear();
  });

  it('should remove a server from user settings by default', async () => {
    await parser.parseAsync('remove test-server');

    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      {},
    );
  });

  it('should clean up OAuth tokens when removing a server', async () => {
    await parser.parseAsync('remove test-server');

    expect(mockRevokeAndClearCredentials).toHaveBeenCalledWith(
      'test-server',
      undefined,
      undefined,
    );
  });

  it('should revoke remote tokens with server oauth config and url', async () => {
    mockSettings = {
      mcpServers: {
        'remote-server': {
          httpUrl: 'https://mcp.example.com/mcp',
          oauth: { enabled: true, clientId: 'client-id' },
        },
      },
    };
    mockedLoadSettings.mockReturnValue({
      forScope: () => ({ settings: mockSettings }),
      setValue: mockSetValue,
    });

    await parser.parseAsync('remove remote-server');

    expect(mockRevokeAndClearCredentials).toHaveBeenCalledWith(
      'remote-server',
      { enabled: true, clientId: 'client-id' },
      'https://mcp.example.com/mcp',
    );
  });

  it('should revoke remote tokens for an SSE url-only server config', async () => {
    mockSettings = {
      mcpServers: {
        'sse-server': {
          url: 'https://mcp.example.com/sse',
          oauth: { enabled: true },
        },
      },
    };
    mockedLoadSettings.mockReturnValue({
      forScope: () => ({ settings: mockSettings }),
      setValue: mockSetValue,
    });

    await parser.parseAsync('remove sse-server');

    expect(mockRevokeAndClearCredentials).toHaveBeenCalledWith(
      'sse-server',
      { enabled: true },
      'https://mcp.example.com/sse',
    );
  });

  it('should not fail if OAuth token cleanup fails', async () => {
    mockRevokeAndClearCredentials.mockRejectedValue(
      new Error('cleanup failed'),
    );

    await parser.parseAsync('remove test-server');

    // Server should still be removed from settings despite token cleanup failure
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      {},
    );
  });

  it('should not clean up OAuth tokens if server not found', async () => {
    await parser.parseAsync('remove non-existent-server');

    expect(mockSetValue).not.toHaveBeenCalled();
    expect(mockRevokeAndClearCredentials).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Server "non-existent-server" not found in user settings.',
    );
  });
});
