/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';
import { listMcpServers } from './list.js';
import { loadSettings } from '../../config/settings.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { assembleMcpServers } from '../../config/mcpServers.js';
import { loadMcpApprovals } from '../../config/mcpApprovals.js';
import {
  createMcpClient,
  createTransport,
  ExtensionManager,
} from '@qwen-code/qwen-code-core';
import * as mcpEnvResolver from '@qwen-code/qwen-code-core/tools/mcp-env-resolver.js';

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

vi.mock('../../config/settings.js', () => ({
  loadSettings: vi.fn(),
}));
vi.mock('../../config/mcpServers.js', () => ({
  assembleMcpServers: vi.fn((servers) => servers ?? {}),
}));
vi.mock('../../config/mcpApprovals.js', () => ({
  loadMcpApprovals: vi.fn(() => ({
    getState: vi.fn(() => 'approved'),
  })),
}));
vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core', () => ({
  createTransport: vi.fn(),
  createMcpClient: vi.fn(),
  MCPServerStatus: {
    CONNECTED: 'CONNECTED',
    CONNECTING: 'CONNECTING',
    DISCONNECTED: 'DISCONNECTED',
  },
  ExtensionManager: vi.fn(),
  runWithTimeout: <T>(task: Promise<T>, timeoutMs: number, _label: string) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out after ${timeoutMs}ms`)),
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
  getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  isGatedMcpScope: (scope: string | undefined) =>
    scope === 'project' || scope === 'workspace',
}));

const mockedLoadSettings = loadSettings as Mock;
const mockedAssembleMcpServers = assembleMcpServers as Mock;
const mockedLoadMcpApprovals = loadMcpApprovals as Mock;
const mockedIsWorkspaceTrusted = isWorkspaceTrusted as Mock;
const mockedCreateTransport = createTransport as Mock;
const mockedCreateMcpClient = createMcpClient as Mock;
const MockedExtensionManager = ExtensionManager as Mock;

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

  beforeEach(() => {
    vi.resetAllMocks();
    mockWriteStdoutLine.mockClear();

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
    MockedExtensionManager.mockImplementation(() => mockExtensionManager);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
    mockedAssembleMcpServers.mockImplementation((servers) => servers ?? {});
    mockedLoadMcpApprovals.mockReturnValue({
      getState: vi.fn(() => 'approved'),
    });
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
});
