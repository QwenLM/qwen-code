/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import { listMcpServers } from './list.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { isWorkspaceTrusted } from '@qwen-code/settings/config/trustedFolders.js';
import { assembleMcpServers } from '@qwen-code/serve/support/config/mcpServers.js';
import { loadMcpApprovals } from '@qwen-code/serve/support/config/mcpApprovals.js';
import {
  createMcpClient,
  createTransport,
} from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { connectWithLegacyFallback } from '@qwen-code/qwen-code-core/tools/mcp-legacy-fallback.js';
import {
  getMCPServerLastError,
  recordMCPServerLastError,
  removeMCPServerStatus,
} from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { getStderrTail } from '@qwen-code/qwen-code-core/tools/mcp-stderr-buffer.js';
import * as mcpEnvResolver from '@qwen-code/qwen-code-core/tools/mcp-env-resolver.js';

/** Every server name these cases seed into the real status registry. */
const SEEDED_SERVER_NAMES = [
  'broken-server',
  'bad-cwd',
  'healthy-server',
  'silent-timeout',
  'stderr-timeout',
  'py-server',
  'long-base-server',
  'probe-stdio',
];

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockRecordMCPServerLastError = vi.hoisted(() => vi.fn());
const mockGetStderrTail = vi.hoisted(() => vi.fn());
const realRecordLastErrorHolder = vi.hoisted(() => ({
  fn: undefined as unknown as (serverName: string, error: string) => void,
}));
const realRecordLastError = (serverName: string, error: string): void =>
  realRecordLastErrorHolder.fn(serverName, error);

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: vi.fn(),
}));
vi.mock('@qwen-code/serve/support/config/mcpServers.js', () => ({
  assembleMcpServers: vi.fn((servers) => servers ?? {}),
}));
vi.mock('@qwen-code/serve/support/config/mcpApprovals.js', () => ({
  loadMcpApprovals: vi.fn(() => ({
    getState: vi.fn(() => 'approved'),
  })),
}));
vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(),
  loadTrustedFolders: vi.fn(() => ({ isPathTrusted: () => true })),
}));
vi.mock('@qwen-code/qwen-code-core/tools/mcp-client.js', () => ({
  createTransport: vi.fn(),
  createMcpClient: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/tools/mcp-legacy-fallback.js', () => ({
  connectWithLegacyFallback: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/extension/extensionManager.js', () => ({
  ExtensionManager: vi.fn(),
}));
vi.mock(
  '@qwen-code/qwen-code-core/tools/mcp-status.js',
  async (importOriginal) => {
    const statusMod =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/tools/mcp-status.js')
      >();
    realRecordLastErrorHolder.fn = statusMod.recordMCPServerLastError;
    // Real registry behind a recording spy: stubbing the read would let the write
    // key and the read key disagree while every assertion stayed green.
    mockRecordMCPServerLastError.mockImplementation(
      statusMod.recordMCPServerLastError,
    );
    return {
      ...statusMod,
      MCPServerStatus: {
        CONNECTED: 'CONNECTED',
        CONNECTING: 'CONNECTING',
        DISCONNECTED: 'DISCONNECTED',
      },
      recordMCPServerLastError: mockRecordMCPServerLastError,
    };
  },
);
vi.mock(
  '@qwen-code/qwen-code-core/tools/mcp-stderr-buffer.js',
  async (importOriginal) => {
    const stderrMod =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/tools/mcp-stderr-buffer.js')
      >();
    return {
      ...stderrMod,
      getStderrTail: mockGetStderrTail,
    };
  },
);
vi.mock('@qwen-code/qwen-code-core/tools/mcp-discovery-timeout.js', () => ({
  // Mirrors core's real template so `redundantTimeout`'s prefix match is
  // exercised against the message production actually records.
  runWithTimeout: <T>(task: Promise<T>, timeoutMs: number, label: string) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms: ${label}. The MCP server may be hung.`,
            ),
          ),
        timeoutMs,
      );
      task.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    }),
}));
vi.mock('@qwen-code/qwen-code-core/utils/errors.js', () => ({
  getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

const mockedLoadSettings = loadSettings as Mock;
const mockedAssembleMcpServers = assembleMcpServers as Mock;
const mockedLoadMcpApprovals = loadMcpApprovals as Mock;
const mockedIsWorkspaceTrusted = isWorkspaceTrusted as Mock;
const mockedCreateTransport = createTransport as Mock;
const mockedCreateMcpClient = createMcpClient as Mock;
const mockedConnectWithLegacyFallback = connectWithLegacyFallback as Mock;
const MockedExtensionManager = ExtensionManager as Mock;
const mockedRecordMCPServerLastError = recordMCPServerLastError as Mock;
const mockedGetStderrTail = getStderrTail as Mock;

interface MockClient {
  connect: Mock;
  close: Mock;
}

interface MockTransport {
  close: Mock;
}

describe('mcp list command', () => {
  let mockClient: MockClient;
  let mockTransport: MockTransport;
  let mockExtensionManager: {
    refreshCache: Mock;
    getLoadedExtensions: Mock;
    getRuntimeMcpServers: Mock;
  };
  let previousSafeMode: string | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    mockWriteStdoutLine.mockClear();
    // Hermetic against an ambient QWEN_CODE_SAFE_MODE: the command honours the
    // env form, so a developer shell with it set would redden every probe case.
    previousSafeMode = process.env['QWEN_CODE_SAFE_MODE'];
    delete process.env['QWEN_CODE_SAFE_MODE'];

    mockTransport = { close: vi.fn() };
    mockClient = {
      connect: vi.fn(),
      close: vi.fn(),
    };

    mockExtensionManager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
      getLoadedExtensions: vi.fn().mockReturnValue([]),
      getRuntimeMcpServers: vi.fn(),
    };

    mockedCreateMcpClient.mockReturnValue(mockClient);
    mockedCreateTransport.mockResolvedValue(mockTransport);
    // No fallback unless a test asks for one.
    mockedConnectWithLegacyFallback.mockImplementation(
      (client: MockClient, transport: MockTransport, options: unknown) =>
        client.connect(transport, options),
    );
    MockedExtensionManager.mockImplementation(() => mockExtensionManager);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
    mockedAssembleMcpServers.mockImplementation((servers) => servers ?? {});
    mockedLoadMcpApprovals.mockReturnValue({
      getState: vi.fn(() => 'approved'),
    });
    // resetAllMocks() drops the implementation installed by the module mock, so
    // re-attach the real registry write before every case.
    mockedRecordMCPServerLastError.mockImplementation(realRecordLastError);
    mockedGetStderrTail.mockReturnValue('');
    for (const name of SEEDED_SERVER_NAMES) {
      removeMCPServerStatus(name);
    }
  });

  afterEach(() => {
    for (const name of SEEDED_SERVER_NAMES) {
      removeMCPServerStatus(name);
    }
    if (previousSafeMode === undefined) {
      delete process.env['QWEN_CODE_SAFE_MODE'];
    } else {
      process.env['QWEN_CODE_SAFE_MODE'] = previousSafeMode;
    }
  });

  it('should display message when no servers configured', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });

    await listMcpServers();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'No MCP servers configured.',
    );
  });

  it('passes explicit untrusted workspace state to the extension manager', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: false,
      source: 'file',
    });

    await listMcpServers();

    expect(MockedExtensionManager).toHaveBeenCalledWith(
      expect.objectContaining({
        isWorkspaceTrusted: false,
      }),
    );
  });

  it('keeps the extension manager untrusted when workspace trust is undecided', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: undefined,
      source: undefined,
    });

    await listMcpServers();

    expect(MockedExtensionManager).toHaveBeenCalledWith(
      expect.objectContaining({
        isWorkspaceTrusted: false,
      }),
    );
  });

  it('prints the authored placeholder instead of the hydrated secret', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockExtensionManager.getLoadedExtensions.mockReturnValue([
      {
        isActive: true,
        config: {
          name: 'secret-extension',
          mcpServers: {
            'secret-server': {
              command: '/ext/server',
              args: ['--token', '${TOKEN}'],
            },
          },
        },
      },
    ]);
    // What a live session would probe with: the Keychain reference resolved.
    mockExtensionManager.getRuntimeMcpServers.mockReturnValue({
      'secret-server': {
        command: '/ext/server',
        args: ['--token', 'hunter2'],
      },
    });
    mockClient.connect.mockResolvedValue(undefined);

    await listMcpServers();

    const printed = mockWriteStdoutLine.mock.calls
      .map(([line]) => String(line))
      .join('\n');
    expect(printed).toContain('${TOKEN}');
    expect(printed).not.toContain('hunter2');
  });

  it('lists active extension servers without probing when workspace is untrusted', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: false,
      source: 'file',
    });
    mockExtensionManager.getLoadedExtensions.mockReturnValue([
      {
        isActive: true,
        config: {
          name: 'ext-untrusted',
          mcpServers: {
            'ext-server': { command: '/ext/server', args: ['--serve'] },
          },
        },
      },
    ]);

    await listMcpServers();

    expect(mockedCreateTransport).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'ext-server: /ext/server --serve (stdio) - Untrusted workspace',
      ),
    );
  });

  it('should display different server types with connected status', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'stdio-server': { command: '/path/to/server', args: ['arg1'] },
          'sse-server': { url: 'https://example.com/sse' },
          'http-server': { httpUrl: 'https://example.com/http' },
        },
      },
    });

    mockClient.connect.mockResolvedValue(undefined);

    await listMcpServers();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Configured MCP servers:\n',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'stdio-server: /path/to/server arg1 (stdio) - Connected',
      ),
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'sse-server: https://example.com/sse (sse) - Connected',
      ),
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'http-server: https://example.com/http (http) - Connected',
      ),
    );
    expect(mockedCreateMcpClient).toHaveBeenCalledWith(
      'mcp-test-client',
      expect.objectContaining({ command: '/path/to/server' }),
    );
    expect(mockedCreateMcpClient).toHaveBeenCalledWith(
      'mcp-test-client',
      expect.objectContaining({ url: 'https://example.com/sse' }),
    );
    expect(mockedCreateMcpClient).toHaveBeenCalledWith(
      'mcp-test-client',
      expect.objectContaining({ httpUrl: 'https://example.com/http' }),
    );
    expect(mockClient.connect).toHaveBeenCalledWith(mockTransport, {
      timeout: 10_000,
    });
  });

  it('should display disconnected status when connection fails', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'test-server': { command: '/test/server' },
        },
      },
    });

    mockClient.connect.mockRejectedValue(new Error('Connection failed'));

    await listMcpServers();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'test-server: /test/server  (stdio) - Disconnected',
      ),
    );
  });

  it('closes the fallback transport when the 2025 handshake fails too', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'remote-server': {
            httpUrl: 'https://example.com/mcp',
            versionNegotiation: 'auto',
          },
        },
      },
    });
    const fallbackTransport = { close: vi.fn() };
    mockedCreateTransport
      .mockResolvedValueOnce(mockTransport)
      .mockResolvedValueOnce(fallbackTransport);
    mockedConnectWithLegacyFallback.mockImplementation(
      async (
        _client: MockClient,
        _transport: MockTransport,
        _options: unknown,
        freshTransport: (probeError: unknown) => Promise<unknown>,
      ) => {
        await freshTransport(new Error('probe timed out'));
        throw new Error('initialize failed');
      },
    );

    await listMcpServers();

    expect(mockedConnectWithLegacyFallback).toHaveBeenCalledWith(
      mockClient,
      mockTransport,
      { timeout: 10_000 },
      expect.any(Function),
    );
    expect(mockedCreateTransport).toHaveBeenCalledTimes(2);
    expect(fallbackTransport.close).toHaveBeenCalled();
    expect(mockTransport.close).not.toHaveBeenCalled();
    expect(mockedRecordMCPServerLastError).toHaveBeenCalledWith(
      'remote-server',
      'initialize failed',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'remote-server: https://example.com/mcp (http) - Disconnected',
      ),
    );
  });

  it('skips fallback creation when the probe fails after the deadline', async () => {
    vi.useFakeTimers();
    try {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'silent-timeout': {
              httpUrl: 'https://example.com/mcp',
              versionNegotiation: 'auto',
            },
          },
        },
      });
      const failure = new Error('late probe failure');
      const rejected = vi.fn();
      mockedConnectWithLegacyFallback.mockImplementation(
        async (
          _client: MockClient,
          _transport: MockTransport,
          _options: unknown,
          freshTransport: (error: unknown) => Promise<MockTransport>,
        ) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 10_001));
          await freshTransport(failure).catch(rejected);
        },
      );

      const listing = listMcpServers();
      await vi.advanceTimersByTimeAsync(10_000);
      await listing;
      await vi.advanceTimersByTimeAsync(1);
      expect(rejected).toHaveBeenCalledWith(failure);
      expect(mockedCreateTransport).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes a fallback transport created after the connection test times out', async () => {
    vi.useFakeTimers();
    try {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'silent-timeout': {
              httpUrl: 'https://example.com/mcp',
              versionNegotiation: 'auto',
            },
          },
        },
      });
      const fallbackTransport = {
        close: vi.fn().mockResolvedValue(undefined),
      };
      mockedCreateTransport
        .mockResolvedValueOnce(mockTransport)
        .mockImplementationOnce(
          () =>
            new Promise<MockTransport>((resolve) => {
              setTimeout(resolve, 10_001, fallbackTransport);
            }),
        );
      mockedConnectWithLegacyFallback.mockImplementation(
        async (
          client: MockClient,
          _transport: MockTransport,
          _options: unknown,
          freshTransport: (probeError: unknown) => Promise<MockTransport>,
        ) => {
          await client.connect(
            await freshTransport(new Error('probe timed out')),
          );
        },
      );

      const listing = listMcpServers();
      await vi.advanceTimersByTimeAsync(10_000);
      await listing;

      expect(mockedCreateTransport).toHaveBeenCalledTimes(2);
      expect(mockTransport.close).toHaveBeenCalledOnce();
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringContaining('Disconnected (timed out after 10000ms)'),
      );

      await vi.advanceTimersByTimeAsync(1);
      expect(fallbackTransport.close).toHaveBeenCalledOnce();
      expect(mockClient.connect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('should disconnect when transport startup exceeds the timeout', async () => {
    vi.useFakeTimers();
    try {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'slow-server': { url: 'https://example.com/sse' },
          },
        },
      });
      mockClient.connect.mockImplementation(() => new Promise(() => {}));

      const listPromise = listMcpServers();
      await vi.advanceTimersByTimeAsync(9999);
      expect(mockTransport.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await listPromise;

      expect(mockTransport.close).toHaveBeenCalledOnce();
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'slow-server: https://example.com/sse (sse) - Disconnected (timed out after 10000ms)',
        ),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the connection timeout after a successful connection', async () => {
    vi.useFakeTimers();
    try {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'healthy-server': { url: 'https://example.com/sse' },
          },
        },
      });
      mockClient.connect.mockResolvedValue(undefined);

      await listMcpServers();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should merge extension servers with config servers', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: { 'config-server': { command: '/config/server' } },
      },
    });

    mockExtensionManager.getLoadedExtensions.mockReturnValue([
      {
        isActive: true,
        config: {
          name: 'test-extension',
          mcpServers: { 'extension-server': { command: '/ext/server' } },
        },
      },
    ]);

    mockClient.connect.mockResolvedValue(undefined);

    await listMcpServers();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'config-server: /config/server  (stdio) - Connected',
      ),
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'extension-server: /ext/server  (stdio) - Connected',
      ),
    );
  });

  it('shows a pending project server without connecting', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockedAssembleMcpServers.mockReturnValue({
      'project-server': {
        command: 'node',
        args: ['server.js'],
        scope: 'project',
      },
    });
    mockedLoadMcpApprovals.mockReturnValue({
      getState: vi.fn(() => 'pending'),
    });

    await listMcpServers();

    expect(mockedCreateTransport).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'project-server: node server.js (stdio) - Pending approval',
      ),
    );
  });

  it('shows a rejected workspace server without connecting', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockedAssembleMcpServers.mockReturnValue({
      'workspace-server': {
        httpUrl: 'https://example.com/mcp',
        scope: 'workspace',
      },
    });
    mockedLoadMcpApprovals.mockReturnValue({
      getState: vi.fn(() => 'rejected'),
    });

    await listMcpServers();

    expect(mockedCreateTransport).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'workspace-server: https://example.com/mcp (http) - Rejected',
      ),
    );
  });

  it('expands env placeholders for an approved project server during probe while printing raw placeholders', async () => {
    const prevToken = process.env['LIST_TEST_TOKEN'];
    const prevUrl = process.env['LIST_TEST_URL'];
    process.env['LIST_TEST_TOKEN'] = 'super-secret-list-token';
    delete process.env['LIST_TEST_URL'];
    try {
      mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
      mockedAssembleMcpServers.mockReturnValue({
        'project-api': {
          httpUrl: '${LIST_TEST_URL:-https://fallback.example.com}/mcp',
          headers: { Authorization: 'Bearer ${LIST_TEST_TOKEN}' },
          scope: 'project',
        },
      });
      mockedLoadMcpApprovals.mockReturnValue({
        getState: vi.fn(() => 'approved'),
      });
      mockClient.connect.mockResolvedValue(undefined);

      await listMcpServers();

      // Connection probe receives expanded values.
      expect(mockedCreateTransport).toHaveBeenCalledWith(
        'project-api',
        expect.objectContaining({
          httpUrl: 'https://fallback.example.com/mcp',
          headers: { Authorization: 'Bearer super-secret-list-token' },
        }),
        false,
        undefined,
        expect.any(Function),
      );
      // Printed terminal output preserves placeholders and never leaks secrets.
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain(
        'project-api: ${LIST_TEST_URL:-https://fallback.example.com}/mcp (http) - Connected',
      );
      expect(printed).not.toContain('super-secret-list-token');
    } finally {
      if (prevToken === undefined) {
        delete process.env['LIST_TEST_TOKEN'];
      } else {
        process.env['LIST_TEST_TOKEN'] = prevToken;
      }
      if (prevUrl === undefined) {
        delete process.env['LIST_TEST_URL'];
      } else {
        process.env['LIST_TEST_URL'] = prevUrl;
      }
    }
  });

  it('redacts resolved secrets from the probe error of an expanded project server (R6-1)', async () => {
    const secret = 'super-secret-list-token';
    const prevToken = process.env['LIST_TOKEN'];
    process.env['LIST_TOKEN'] = secret;
    mcpEnvResolver.setMcpEnvSourceFilter(undefined);
    try {
      mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
      mockedAssembleMcpServers.mockReturnValue({
        'probe-stdio': {
          command: 'node',
          args: ['server.js'],
          env: { API_KEY: '${LIST_TOKEN}' },
          scope: 'project',
        },
      });
      mockedLoadMcpApprovals.mockReturnValue({
        getState: vi.fn(() => 'approved'),
      });
      mockClient.connect.mockRejectedValue(new Error('Connection closed'));
      // A child that logs its argv/env would otherwise print the resolved secret.
      mockedGetStderrTail.mockReturnValue(
        `[mcp-server] argv=--key=${secret} API_KEY=${secret}`,
      );

      await listMcpServers();

      // Expansion still happens: the transport received the resolved value.
      expect(mockedCreateTransport).toHaveBeenCalledWith(
        'probe-stdio',
        expect.objectContaining({ env: { API_KEY: secret } }),
        false,
        undefined,
        expect.any(Function),
      );
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain('Disconnected');
      expect(printed).not.toContain(secret);
      // Scrubbing happens at the recorded-error boundary, so every reader
      // (reconnect, detail views) sees the redacted cause, not just list.
      expect(getMCPServerLastError('probe-stdio')).not.toContain(secret);
      expect(getMCPServerLastError('probe-stdio')).toContain('[redacted]');
    } finally {
      mcpEnvResolver.setMcpEnvSourceFilter(undefined);
      if (prevToken === undefined) {
        delete process.env['LIST_TOKEN'];
      } else {
        process.env['LIST_TOKEN'] = prevToken;
      }
    }
  });

  it('does not expand or probe a pending project server with env placeholders', async () => {
    const prevUrl = process.env['LIST_PENDING_URL'];
    process.env['LIST_PENDING_URL'] = 'https://secret-internal.example.com';
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );
    try {
      mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
      mockedAssembleMcpServers.mockReturnValue({
        'pending-api': {
          httpUrl: '${LIST_PENDING_URL:-https://fallback.example.com}/mcp',
          headers: { Authorization: 'Bearer ${LIST_PENDING_TOKEN}' },
          scope: 'project',
        },
      });
      mockedLoadMcpApprovals.mockReturnValue({
        getState: vi.fn(() => 'pending'),
      });

      await listMcpServers();

      expect(resolveSpy).not.toHaveBeenCalled();
      expect(mockedCreateTransport).not.toHaveBeenCalled();
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain(
        'pending-api: ${LIST_PENDING_URL:-https://fallback.example.com}/mcp (http) - Pending approval',
      );
      expect(printed).not.toContain('secret-internal.example.com');
    } finally {
      resolveSpy.mockRestore();
      if (prevUrl === undefined) {
        delete process.env['LIST_PENDING_URL'];
      } else {
        process.env['LIST_PENDING_URL'] = prevUrl;
      }
    }
  });

  it('does not expand or probe an approved project server in an untrusted workspace', async () => {
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );
    try {
      mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
      mockedIsWorkspaceTrusted.mockReturnValue({
        isTrusted: false,
        source: 'file',
      });
      mockedAssembleMcpServers.mockReturnValue({
        'project-api': {
          httpUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer ${LIST_UNTRUSTED_TOKEN}' },
          scope: 'project',
        },
      });
      // Approval survives trust revocation: state is still 'approved'.
      mockedLoadMcpApprovals.mockReturnValue({
        getState: vi.fn(() => 'approved'),
      });

      await listMcpServers();

      expect(resolveSpy).not.toHaveBeenCalled();
      expect(mockedCreateTransport).not.toHaveBeenCalled();
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain(
        'project-api: https://example.com/mcp (http) - Untrusted workspace',
      );
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('does not expand or probe an excluded project server', async () => {
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );
    try {
      mockedLoadSettings.mockReturnValue({
        merged: { mcpServers: {}, mcp: { excluded: ['project-*'] } },
      });
      mockedAssembleMcpServers.mockReturnValue({
        'project-api': {
          httpUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer ${LIST_EXCLUDED_TOKEN}' },
          scope: 'project',
        },
      });
      mockedLoadMcpApprovals.mockReturnValue({
        getState: vi.fn(() => 'approved'),
      });

      await listMcpServers();

      expect(resolveSpy).not.toHaveBeenCalled();
      expect(mockedCreateTransport).not.toHaveBeenCalled();
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain(
        'project-api: https://example.com/mcp (http) - Excluded (mcp.excluded)',
      );
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('does not expand or probe a project server kept off the mcp.allowed list', async () => {
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );
    try {
      mockedLoadSettings.mockReturnValue({
        merged: { mcpServers: {}, mcp: { allowed: ['other-server'] } },
      });
      mockedAssembleMcpServers.mockReturnValue({
        'project-api': {
          httpUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer ${LIST_NOTALLOWED_TOKEN}' },
          scope: 'project',
        },
      });
      mockedLoadMcpApprovals.mockReturnValue({
        getState: vi.fn(() => 'approved'),
      });

      await listMcpServers();

      expect(resolveSpy).not.toHaveBeenCalled();
      expect(mockedCreateTransport).not.toHaveBeenCalled();
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain(
        'project-api: https://example.com/mcp (http) - Not in mcp.allowed',
      );
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('does not expand or probe a gated project server under safe mode', async () => {
    const prevSafeMode = process.env['QWEN_CODE_SAFE_MODE'];
    process.env['QWEN_CODE_SAFE_MODE'] = '1';
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );
    try {
      mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
      mockedAssembleMcpServers.mockReturnValue({
        'project-api': {
          httpUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer ${LIST_SAFEMODE_TOKEN}' },
          scope: 'project',
        },
      });
      // Approval persists from a prior trusted session; safe mode must still refuse.
      mockedLoadMcpApprovals.mockReturnValue({
        getState: vi.fn(() => 'approved'),
      });

      await listMcpServers();

      expect(resolveSpy).not.toHaveBeenCalled();
      expect(mockedCreateTransport).not.toHaveBeenCalled();
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain(
        'project-api: https://example.com/mcp (http) - Safe mode',
      );
    } finally {
      resolveSpy.mockRestore();
      if (prevSafeMode === undefined) {
        delete process.env['QWEN_CODE_SAFE_MODE'];
      } else {
        process.env['QWEN_CODE_SAFE_MODE'] = prevSafeMode;
      }
    }
  });

  it('honours the --safe-mode argv flag (not just the env form) for an approved project server', async () => {
    const prevSafeMode = process.env['QWEN_CODE_SAFE_MODE'];
    delete process.env['QWEN_CODE_SAFE_MODE'];
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );
    try {
      mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
      mockedAssembleMcpServers.mockReturnValue({
        'project-api': {
          httpUrl: '${LIST_ARGV_URL:-https://fallback.example.com}/mcp',
          headers: { Authorization: 'Bearer ${LIST_ARGV_TOKEN}' },
          scope: 'project',
        },
      });
      mockedLoadMcpApprovals.mockReturnValue({
        getState: vi.fn(() => 'approved'),
      });

      await listMcpServers({ safeMode: true });

      expect(resolveSpy).not.toHaveBeenCalled();
      expect(mockedCreateTransport).not.toHaveBeenCalled();
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain(
        'project-api: ${LIST_ARGV_URL:-https://fallback.example.com}/mcp (http) - Safe mode',
      );
    } finally {
      resolveSpy.mockRestore();
      if (prevSafeMode !== undefined) {
        process.env['QWEN_CODE_SAFE_MODE'] = prevSafeMode;
      }
    }
  });

  it('does not probe a scope-unset (user-scope) server under safe mode', async () => {
    const prevSafeMode = process.env['QWEN_CODE_SAFE_MODE'];
    process.env['QWEN_CODE_SAFE_MODE'] = '1';
    const resolveSpy = vi.spyOn(
      mcpEnvResolver,
      'resolveProjectMcpServerEnvVars',
    );
    try {
      mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
      mockedAssembleMcpServers.mockReturnValue({
        'user-stdio': {
          command: 'node',
          args: ['server.js'],
          // scope unset => user-scope, not gated; safe mode still refuses it.
        },
      });

      await listMcpServers();

      expect(resolveSpy).not.toHaveBeenCalled();
      expect(mockedCreateTransport).not.toHaveBeenCalled();
      const printed = mockWriteStdoutLine.mock.calls
        .map(([line]) => String(line))
        .join('\n');
      expect(printed).toContain(
        'user-stdio: node server.js (stdio) - Safe mode',
      );
    } finally {
      resolveSpy.mockRestore();
      if (prevSafeMode === undefined) {
        delete process.env['QWEN_CODE_SAFE_MODE'];
      } else {
        process.env['QWEN_CODE_SAFE_MODE'] = prevSafeMode;
      }
    }
  });

  it('prints a sanitized error summary when a disconnected server has a recorded lastError', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'broken-server': { command: 'node', args: ['broken.js'] },
        },
      },
    });
    mockClient.connect.mockRejectedValue(
      new Error('MCP error -32000: Connection closed'),
    );
    // Deliberately unsanitized: the display layer's own sweep is what must strip
    // CSI/OSC/BEL before this reaches a terminal.
    const rawTail =
      '\u001b[31mError: Missing API_KEY\u001b[0m\n' +
      '\u001b]0;evil-title\u0007at main:3\u0007';
    mockedGetStderrTail.mockReturnValue(rawTail);
    const expectedRecord = `MCP error -32000: Connection closed\nstderr:\n${rawTail}`;

    await listMcpServers();

    expect(mockedRecordMCPServerLastError).toHaveBeenCalledWith(
      'broken-server',
      expectedRecord,
    );
    // Real read under the same key the write used.
    expect(getMCPServerLastError('broken-server')).toBe(expectedRecord);
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Error: MCP error -32000: Connection closed — stderr: Error: Missing API_KEY | at main:3',
    );

    const printed = mockWriteStdoutLine.mock.calls
      .map(([line]) => String(line))
      .join('\n');
    expect(printed).not.toContain('evil-title');
    expect(printed).not.toContain('\u0007');
  });

  it('records createTransport failures and displays them when disconnected', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'bad-cwd': { command: 'node', cwd: '/missing/dir' },
        },
      },
    });
    mockedCreateTransport.mockRejectedValue(
      new Error("MCP server 'bad-cwd': configured cwd does not exist"),
    );
    await listMcpServers();

    expect(mockedRecordMCPServerLastError).toHaveBeenCalledWith(
      'bad-cwd',
      "MCP server 'bad-cwd': configured cwd does not exist",
    );
    expect(getMCPServerLastError('bad-cwd')).toBe(
      "MCP server 'bad-cwd': configured cwd does not exist",
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      "  Error: MCP server 'bad-cwd': configured cwd does not exist",
    );
  });

  it('does not print an error line for connected servers even if a stale error exists', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'healthy-server': { command: 'node', args: ['ok.js'] },
        },
      },
    });
    mockClient.connect.mockResolvedValue(undefined);
    realRecordLastError('healthy-server', 'stale error');

    await listMcpServers();

    const printed = mockWriteStdoutLine.mock.calls
      .map(([line]) => String(line))
      .join('\n');
    expect(printed).toContain('healthy-server: node ok.js (stdio) - Connected');
    expect(printed).not.toContain('Error:');
    expect(printed).not.toContain('stale error');
  });

  it('prints stderr context on timeout while skipping redundant timeout-only error lines', async () => {
    vi.useFakeTimers();
    try {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'silent-timeout': { command: 'node', args: ['hang.js'] },
            'stderr-timeout': { command: 'node', args: ['wait.js'] },
          },
        },
      });
      mockClient.connect.mockImplementation(() => new Promise(() => {}));
      // Distinct transports per server so the real registry is keyed per name.
      mockedCreateTransport.mockImplementation(async (name: string) => ({
        close: vi.fn(),
        serverName: name,
      }));
      mockedGetStderrTail.mockImplementation(
        (transport: { serverName?: string } | undefined) =>
          transport?.serverName === 'stderr-timeout'
            ? 'Waiting for database lock'
            : '',
      );

      const p = listMcpServers();
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(10_000);
      await p;

      const lines = mockWriteStdoutLine.mock.calls.map(([line]) =>
        String(line),
      );
      expect(
        lines.some((line) => line.includes('Waiting for database lock')),
      ).toBe(true);
      expect(lines.some((line) => line.includes('for silent-timeout'))).toBe(
        false,
      );
      // Pin the fixture to core's real timeout message: `redundantTimeout`
      // prefix-matches it, so a shortened mock would pass while production
      // records a different shape.
      expect(getMCPServerLastError('silent-timeout')).toBe(
        'Timed out after 10000ms: MCP connection for silent-timeout. The MCP server may be hung.',
      );
      expect(getMCPServerLastError('stderr-timeout')).toBe(
        'Timed out after 10000ms: MCP connection for stderr-timeout. The MCP server may be hung.\nstderr: Waiting for database lock',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('truncates oversized multiline errors while preserving both head cause and trailing root-cause line', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'py-server': { command: 'python3', args: ['srv.py'] },
        },
      },
    });
    mockClient.connect.mockRejectedValue(
      new Error('MCP error -32000: Connection closed'),
    );
    mockedGetStderrTail.mockReturnValue(
      [
        ...Array.from(
          { length: 8 },
          (_, i) =>
            `  File "/app/module_${i}.py", line ${i + 10}, in load_plugin`,
        ),
        'ModuleNotFoundError: No module named "mcp_plugin"',
      ].join('\n'),
    );

    await listMcpServers();

    const errorLine = mockWriteStdoutLine.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.startsWith('  Error: '));
    expect(errorLine).toBeDefined();
    expect(errorLine!.length).toBeLessThanOrEqual('  Error: '.length + 300);
    expect(errorLine).toContain('MCP error -32000: Connection closed');
    expect(errorLine).toContain('…');
    expect(errorLine).toContain(
      'ModuleNotFoundError: No module named "mcp_plugin"',
    );
  });

  it('keeps the stderr provenance separator when the base error alone exceeds the summary budget', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'long-base-server': { command: 'python3', args: ['srv.py'] },
        },
      },
    });
    mockClient.connect.mockRejectedValue(
      new Error(`Connection failed for py-server: ${'e'.repeat(200)}`),
    );
    mockedGetStderrTail.mockReturnValue(
      'ImportError: cannot import name "mcp_plugin" from partially initialized module',
    );

    await listMcpServers();

    const errorLine = mockWriteStdoutLine.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.startsWith('  Error: '));
    expect(errorLine).toBeDefined();
    expect(errorLine!.length).toBeLessThanOrEqual('  Error: '.length + 300);
    expect(errorLine).toContain(
      ' — stderr: ImportError: cannot import name "mcp_plugin" from partially initialized module',
    );
  });

  it('reads the tail after teardown so a cause printed on SIGTERM is kept', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: { 'broken-server': { command: 'node', args: ['x.js'] } },
      },
    });
    mockClient.connect.mockRejectedValue(new Error('Connection closed'));
    const callOrder: string[] = [];
    mockTransport.close.mockImplementation(async () => {
      callOrder.push('close');
    });
    mockedGetStderrTail.mockImplementation(() => {
      callOrder.push('getStderrTail');
      return 'Fatal: printed while shutting down';
    });

    await listMcpServers();

    expect(callOrder).toEqual(['close', 'getStderrTail']);
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '  Error: Connection closed — stderr: Fatal: printed while shutting down',
    );
  });

  it('still lists later servers when transport teardown rejects', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'broken-server': { command: 'node', args: ['x.js'] },
          'healthy-server': { command: 'node', args: ['ok.js'] },
        },
      },
    });
    mockClient.connect
      .mockRejectedValueOnce(new Error('Connection closed'))
      .mockResolvedValueOnce(undefined);
    mockTransport.close.mockRejectedValue(new Error('close failed'));

    await expect(listMcpServers()).resolves.toBeUndefined();

    const printed = mockWriteStdoutLine.mock.calls
      .map(([line]) => String(line))
      .join('\n');
    expect(printed).toContain('broken-server');
    // Exact line: a bare 'Connected' substring is also satisfied by
    // 'Disconnected', which would let a broken later server pass.
    expect(printed).toContain('healthy-server: node ok.js (stdio) - Connected');
  });
});
