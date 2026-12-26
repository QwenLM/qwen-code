/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import yargs from 'yargs';
import type { Argv } from 'yargs';
import { addCommand } from './add.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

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

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = vi.fn(() => '/home/user');
  return {
    ...actual,
    default: {
      ...actual,
      homedir,
    },
    homedir,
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

const mockedLoadSettings = loadSettings as Mock;

describe('mcp add command', () => {
  let parser: Argv;
  let mockSetValue: Mock;

  beforeEach(() => {
    vi.resetAllMocks();
    const yargsInstance = yargs([]).command(addCommand);
    parser = yargsInstance;
    mockSetValue = vi.fn();
    mockWriteStderrLine.mockClear();
    mockedLoadSettings.mockReturnValue({
      forScope: () => ({ settings: {} }),
      setValue: mockSetValue,
      workspace: { path: '/path/to/project' },
      user: { path: '/home/user' },
    });
  });

  it('should add a stdio server to user settings by default', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server arg1 arg2 -e FOO=bar',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': {
        command: '/path/to/server',
        args: ['arg1', 'arg2'],
        env: { FOO: 'bar' },
      },
    });
  });

  it('should preserve equals signs in env values', async () => {
    await parser.parseAsync('add my-server /path/to/server -e TOKEN=a=b=c');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        command: '/path/to/server',
        env: { TOKEN: 'a=b=c' },
      }),
    });
  });

  it('should auto-detect http transport when commandOrUrl is an https URL', async () => {
    await parser.parseAsync('add http-server https://example.com/mcp');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'http-server': {
        httpUrl: 'https://example.com/mcp',
      },
    });
  });

  it('should auto-detect http transport when commandOrUrl is an http URL', async () => {
    await parser.parseAsync('add http-server http://localhost:8080/mcp');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'http-server': {
        httpUrl: 'http://localhost:8080/mcp',
      },
    });
  });

  it('should auto-detect http transport when commandOrUrl uses an uppercase URL scheme', async () => {
    await parser.parseAsync('add http-server HTTPS://example.com/mcp');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'http-server': {
        httpUrl: 'HTTPS://example.com/mcp',
      },
    });
  });

  it('should respect explicit transport even when commandOrUrl is a URL', async () => {
    await parser.parseAsync(
      'add --transport sse sse-server https://example.com/sse-endpoint',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'sse-server': {
        url: 'https://example.com/sse-endpoint',
      },
    });
  });

  it('should add an sse server to user settings', async () => {
    await parser.parseAsync(
      'add --transport sse sse-server https://example.com/sse-endpoint --scope user -H "X-API-Key: your-key"',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'sse-server': {
        url: 'https://example.com/sse-endpoint',
        headers: { 'X-API-Key': 'your-key' },
      },
    });
  });

  it('should add an http server to user settings by default', async () => {
    await parser.parseAsync(
      'add --transport http http-server https://example.com/mcp -H "Authorization: Bearer your-token"',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'http-server': {
        httpUrl: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer your-token' },
      },
    });
  });

  it('should handle MCP server args with -- separator', async () => {
    await parser.parseAsync(
      'add my-server npx -- -y http://example.com/some-package',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': {
        command: 'npx',
        args: ['-y', 'http://example.com/some-package'],
      },
    });
  });

  it('should handle unknown options as MCP server args', async () => {
    await parser.parseAsync(
      'add test-server npx -y http://example.com/some-package',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'test-server': {
        command: 'npx',
        args: ['-y', 'http://example.com/some-package'],
      },
    });
  });

  it('should keep dash-prefixed server args in the add tail', async () => {
    // `unknown-options-as-args` means the server command's own flags belong in
    // `args` rather than being claimed by this command's options.
    await parser.parseAsync('add my-server node server.js --inspect');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': {
        command: 'node',
        args: ['server.js', '--inspect'],
      },
    });
  });

  it('should keep a -v token in the add tail when this parser is reached', async () => {
    // Parser-level only: a real `qwen mcp add my-server node server.js -v`
    // never gets here. resolveBootstrapRoute intercepts every exact version
    // token before `--` and prints the version instead (base parity — see the
    // version intercept in cli.ts and its cli.test.ts coverage). Pinned so the
    // tail's behavior is already known if that intercept is ever narrowed.
    await parser.parseAsync('add my-server node server.js -v');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': {
        command: 'node',
        args: ['server.js', '-v'],
      },
    });
  });

  it('should split comma-separated include and exclude tools', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server ' +
        '--include-tools "read_text_file, list_directory" ' +
        '--exclude-tools write_file,edit_file',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        includeTools: ['read_text_file', 'list_directory'],
        excludeTools: ['write_file', 'edit_file'],
      }),
    });
  });

  it('should keep accepting repeated include-tools flags', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server ' +
        '--include-tools read_text_file --include-tools list_directory',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        includeTools: ['read_text_file', 'list_directory'],
      }),
    });
  });

  it('should split comma-separated values given across repeated flags', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server ' +
        '--exclude-tools write_file,edit_file --exclude-tools move_file',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        excludeTools: ['write_file', 'edit_file', 'move_file'],
      }),
    });
  });

  it('should treat negated tool flags as unset instead of crashing', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server --no-include-tools --no-exclude-tools',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.not.objectContaining({
        includeTools: expect.anything(),
      }),
    });
    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.not.objectContaining({
        excludeTools: expect.anything(),
      }),
    });
  });

  it.each([
    '--include-tools a --no-include-tools',
    '--no-include-tools --include-tools a',
  ])(
    'should keep values given alongside a negated tool flag (%s)',
    async (flags) => {
      await parser.parseAsync(`add my-server /path/to/server ${flags}`);

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        { 'my-server': expect.objectContaining({ includeTools: ['a'] }) },
      );
    },
  );

  it('should drop empty segments from comma-separated tool lists', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server --include-tools "a,,b" --exclude-tools write_file,',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        includeTools: ['a', 'b'],
        excludeTools: ['write_file'],
      }),
    });
  });

  it('should keep a present-but-empty tool list as an empty array', async () => {
    await parser.parseAsync('add my-server /path/to/server --include-tools ""');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({ includeTools: [] }),
    });
  });

  it.each(['--include-tools', '--include-tools='])(
    'should keep a valueless %s as an empty array',
    async (flag) => {
      await parser.parseAsync(`add my-server /path/to/server ${flag}`);

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        { 'my-server': expect.objectContaining({ includeTools: [] }) },
      );
    },
  );

  describe('when handling scope and directory', () => {
    const serverName = 'test-server';
    const command = 'echo';

    const setupMocks = (cwd: string, workspacePath: string) => {
      vi.spyOn(process, 'cwd').mockReturnValue(cwd);
      mockedLoadSettings.mockReturnValue({
        forScope: () => ({ settings: {} }),
        setValue: mockSetValue,
        workspace: { path: workspacePath },
        user: { path: '/home/user' },
      });
    };

    describe('when in a project directory', () => {
      beforeEach(() => {
        setupMocks('/path/to/project', '/path/to/project');
      });

      it('should use user scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });

      it('should use project scope when --scope=project is used', async () => {
        await parser.parseAsync(`add --scope project ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.Workspace,
          'mcpServers',
          expect.any(Object),
        );
      });

      it('should use user scope when --scope=user is used', async () => {
        await parser.parseAsync(`add --scope user ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });
    });

    describe('when in a subdirectory of a project', () => {
      beforeEach(() => {
        setupMocks('/path/to/project/subdir', '/path/to/project');
      });

      it('should use user scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });
    });

    describe('when in the home directory', () => {
      beforeEach(() => {
        setupMocks('/home/user', '/home/user');
      });

      it('should use user scope by default without error', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
        expect(mockWriteStderrLine).not.toHaveBeenCalled();
      });

      it('should show an error when --scope=project is used explicitly', async () => {
        const mockProcessExit = vi
          .spyOn(process, 'exit')
          .mockImplementation((() => {
            throw new Error('process.exit called');
          }) as typeof process.exit);

        await expect(
          parser.parseAsync(`add --scope project ${serverName} ${command}`),
        ).rejects.toThrow('process.exit called');

        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          'Error: Please use --scope user to edit settings in the home directory.',
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      });

      it('should use user scope when --scope=user is used', async () => {
        await parser.parseAsync(`add --scope user ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
        expect(mockWriteStderrLine).not.toHaveBeenCalled();
      });
    });

    describe('when in a subdirectory of home (not a project)', () => {
      beforeEach(() => {
        setupMocks('/home/user/some/dir', '/home/user/some/dir');
      });

      it('should use user scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledTimes(1);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });
    });

    describe('when outside of home (not a project)', () => {
      beforeEach(() => {
        setupMocks('/tmp/foo', '/tmp/foo');
      });

      it('should use user scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });
    });
  });

  describe('when updating an existing server', () => {
    const serverName = 'existing-server';
    const initialCommand = 'echo old';
    const updatedCommand = 'echo';
    const updatedArgs = ['new'];

    beforeEach(() => {
      mockedLoadSettings.mockReturnValue({
        forScope: () => ({
          settings: {
            mcpServers: {
              [serverName]: {
                command: initialCommand,
              },
            },
          },
        }),
        setValue: mockSetValue,
        workspace: { path: '/path/to/project' },
        user: { path: '/home/user' },
      });
    });

    it('should update the existing server in the user scope by default', async () => {
      await parser.parseAsync(
        `add ${serverName} ${updatedCommand} ${updatedArgs.join(' ')}`,
      );
      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          [serverName]: expect.objectContaining({
            command: updatedCommand,
            args: updatedArgs,
          }),
        }),
      );
    });

    it('should update the existing server in the user scope', async () => {
      await parser.parseAsync(
        `add --scope user ${serverName} ${updatedCommand} ${updatedArgs.join(' ')}`,
      );
      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          [serverName]: expect.objectContaining({
            command: updatedCommand,
            args: updatedArgs,
          }),
        }),
      );
    });
  });

  describe('OAuth configuration', () => {
    it('should add OAuth config when OAuth options are provided', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http ' +
          '--oauth-client-id test-client-id ' +
          '--oauth-client-secret test-client-secret ' +
          '--oauth-redirect-uri https://example.com/oauth/callback ' +
          '--oauth-authorization-url https://provider.example.com/authorize ' +
          '--oauth-token-url https://provider.example.com/token ' +
          '--oauth-scopes read,write',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            httpUrl: 'https://example.com/mcp',
            oauth: {
              enabled: true,
              clientId: 'test-client-id',
              clientSecret: 'test-client-secret',
              redirectUri: 'https://example.com/oauth/callback',
              authorizationUrl: 'https://provider.example.com/authorize',
              tokenUrl: 'https://provider.example.com/token',
              scopes: ['read', 'write'],
            },
          }),
        }),
      );
    });

    it('should add OAuth config with only redirect URI', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport sse ' +
          '--oauth-redirect-uri https://example.com/oauth/callback',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            url: 'https://example.com/mcp',
            oauth: {
              enabled: true,
              redirectUri: 'https://example.com/oauth/callback',
            },
          }),
        }),
      );
    });

    it('should not include oauth field when no OAuth options are provided', async () => {
      await parser.parseAsync(
        'add my-server https://example.com/mcp --transport http',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'my-server': expect.objectContaining({
            httpUrl: 'https://example.com/mcp',
          }),
        }),
      );
    });

    it('should reject OAuth options when transport is stdio', async () => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as typeof process.exit);

      await expect(
        parser.parseAsync(
          'add stdio-server /usr/bin/my-server --transport stdio ' +
            '--oauth-client-id id',
        ),
      ).rejects.toThrow('process.exit called');

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'OAuth options (--oauth-*) are only supported with --transport sse or --transport http.',
        ),
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockSetValue).not.toHaveBeenCalled();
    });

    it('should enable OAuth discovery with only --oauth-enabled', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http --oauth-enabled',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            oauth: { enabled: true },
          }),
        }),
      );
    });

    it('should map comma-separated and repeated --oauth-audience flags', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http ' +
          '--oauth-audience "read, write" --oauth-audience admin,',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            oauth: expect.objectContaining({
              audiences: ['read', 'write', 'admin'],
            }),
          }),
        }),
      );
    });

    it('should map --oauth-registration-url to oauth.registrationUrl', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport sse ' +
          '--oauth-registration-url https://auth.example.com/register',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            oauth: {
              enabled: true,
              registrationUrl: 'https://auth.example.com/register',
            },
          }),
        }),
      );
    });

    it.each([
      '--oauth-enabled',
      '--oauth-audience read',
      '--oauth-registration-url https://auth.example.com/register',
    ])('should reject %s when transport is stdio', async (oauthFlag) => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as typeof process.exit);

      await expect(
        parser.parseAsync(
          `add stdio-server /usr/bin/my-server --transport stdio ${oauthFlag}`,
        ),
      ).rejects.toThrow('process.exit called');

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'OAuth options (--oauth-*) are only supported with --transport sse or --transport http.',
        ),
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockSetValue).not.toHaveBeenCalled();
    });

    it('should treat --no-oauth-enabled as unset', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http --no-oauth-enabled',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        {
          'oauth-server': expect.not.objectContaining({
            oauth: expect.anything(),
          }),
        },
      );
    });

    it('should split comma-separated scopes and trim whitespace', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http ' +
          '--oauth-scopes "read, write , admin"',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            oauth: expect.objectContaining({
              scopes: ['read', 'write', 'admin'],
            }),
          }),
        }),
      );
    });

    it('should treat --no-oauth-scopes as unset instead of crashing', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http --no-oauth-scopes',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        {
          'oauth-server': expect.not.objectContaining({
            oauth: expect.anything(),
          }),
        },
      );
    });
  });

  describe('input validation', () => {
    it.each([
      [
        'unknown flag before command',
        ['add', 'srvA', '--command', '/bin/echo'],
      ],
      [
        'unknown flag with value before command',
        ['add', 'srvB', '--bogusflag', 'somevalue', '/bin/echo'],
      ],
      ['unknown flag alone after name', ['add', 'srvY', '--foo']],
      ['explicit empty commandOrUrl', ['add', 'srvE', '']],
      ['whitespace-only commandOrUrl', ['add', 'srvW', '   ']],
      [
        'http transport with unknown flag before URL',
        ['add', 'srvH', '--transport', 'http', '--command', 'x'],
      ],
      [
        'sse transport with unknown flag before URL',
        ['add', 'srvS', '--transport', 'sse', '--command', 'x'],
      ],
    ])('should reject empty commandOrUrl when %s', async (_label, argv) => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as typeof process.exit);

      try {
        await expect(parser.parseAsync(argv)).rejects.toThrow(
          'process.exit called',
        );

        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('command or URL'),
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      } finally {
        mockProcessExit.mockRestore();
      }
    });

    it.each([
      ['unknown flag before name', ['add', '--bogus', 'srvC', '/bin/echo']],
      ['whitespace-only name', ['add', '   ', '/bin/echo']],
    ])('should reject empty server name when %s', async (_label, argv) => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as typeof process.exit);

      try {
        await expect(parser.parseAsync(argv)).rejects.toThrow(
          'process.exit called',
        );

        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('Server name'),
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      } finally {
        mockProcessExit.mockRestore();
      }
    });

    it.each([
      'abc',
      '-5',
      '0',
      '1.5',
      'Infinity',
      '2147483648',
      '9007199254740992',
    ])('should reject invalid --timeout value (%s)', async (badTimeout) => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as typeof process.exit);

      try {
        await expect(
          parser.parseAsync([
            'add',
            'my-server',
            '/bin/echo',
            '--timeout',
            badTimeout,
          ]),
        ).rejects.toThrow('process.exit called');

        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('2147483647'),
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      } finally {
        mockProcessExit.mockRestore();
      }
    });

    it.each([
      [
        'valueless --timeout at end',
        ['add', 'my-server', '/bin/echo', '--timeout'],
      ],
      [
        'valueless --timeout before another flag',
        ['add', 'my-server', '/bin/echo', '--timeout', '--trust'],
      ],
    ])('should reject %s', async (_label, argv) => {
      await expect(async () =>
        parser
          .exitProcess(false)
          .fail((msg) => {
            throw new Error(msg);
          })
          .parseAsync(argv),
      ).rejects.toThrow(/Not enough arguments following: timeout/);

      expect(mockSetValue).not.toHaveBeenCalled();
    });

    it('should reject repeated --timeout flags with a duplicate-flag error', async () => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as typeof process.exit);

      try {
        await expect(
          parser.parseAsync([
            'add',
            'my-server',
            '/bin/echo',
            '--timeout',
            '5000',
            '--timeout',
            '6000',
          ]),
        ).rejects.toThrow('process.exit called');

        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('pass --timeout once.'),
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      } finally {
        mockProcessExit.mockRestore();
      }
    });

    it.each([
      ['5000', 5000],
      ['2147483647', 2147483647],
    ])(
      'should accept a positive integer --timeout value (%s)',
      async (rawTimeout, expectedTimeout) => {
        await parser.parseAsync([
          'add',
          'my-server',
          '/bin/echo',
          '--timeout',
          rawTimeout,
        ]);

        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          {
            'my-server': expect.objectContaining({
              command: '/bin/echo',
              timeout: expectedTimeout,
            }),
          },
        );
      },
    );
  });
});
