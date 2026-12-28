/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mocked,
  type Mock,
} from 'vitest';

const { mockUndiciFetch, mockProxyAgent, mockEnvHttpProxyAgent } = vi.hoisted(
  () => {
    const proxyAgent = { kind: 'env-proxy-agent' };
    return {
      mockUndiciFetch: vi.fn(),
      mockProxyAgent: proxyAgent,
      mockEnvHttpProxyAgent: vi.fn(() => proxyAgent),
    };
  },
);
const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('undici', () => ({
  EnvHttpProxyAgent: mockEnvHttpProxyAgent,
  fetch: mockUndiciFetch,
}));
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

import {
  IdeClient,
  IDEConnectionStatus,
  getIdeServerHost,
  _resetCachedIdeServerHost,
} from './ide-client.js';
import { ideContextStore } from './ideContext.js';
import {
  IdeContextNotificationSchema,
  IdeDiffAcceptedNotificationSchema,
  IdeDiffResolvedNotificationSchema,
  OpenDiffRequestSchema,
} from './types.js';
import * as fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as dns from 'node:dns';
import { getIdeProcessInfo } from './process-utils.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { detectIde, IDE_DEFINITIONS } from './detect-ide.js';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...(actual as object),
    promises: {
      ...actual.promises,
      readFile: vi.fn(),
      readdir: vi.fn(),
      stat: vi.fn(),
      unlink: vi.fn(),
    },
    realpathSync: (p: string) => p,
    existsSync: vi.fn().mockReturnValue(false),
  };
});
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof dns>();
  return {
    ...(actual as object),
    lookup: vi.fn(),
  };
});
vi.mock('./process-utils.js');
vi.mock('@modelcontextprotocol/sdk/client/index.js');
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js');
vi.mock('./detect-ide.js');
vi.mock('node:os');

const readFile = vi.mocked(fs.promises.readFile);
const readdir = vi.mocked(fs.promises.readdir) as Mock<
  (path: fs.PathLike) => Promise<string[]>
>;
const stat = vi.mocked(fs.promises.stat) as Mock<
  (path: fs.PathLike) => Promise<fs.Stats>
>;
const IDE_DIR = path.join('/home/test', '.qwen', 'ide');
const lockFile = (port: string) => path.join(IDE_DIR, `${port}.lock`);
const legacyFile = (id: string) =>
  path.join('/tmp', `qwen-code-ide-server-${id}.json`);
const mcpUrl = (port: string, host = '127.0.0.1') =>
  new URL(`http://${host}:${port}/mcp`);
const bearer = (token: string) =>
  expect.objectContaining({
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
const mismatch = (source: string) =>
  `Ignoring ${source}: workspace "/other/workspace" does not match cwd "/test/workspace/sub-dir".`;

/** Every readFile resolves to `config` as JSON. */
const mockConfigFile = (config: object) =>
  readFile.mockResolvedValue(JSON.stringify(config));
/**
 * readFile serves `files` by path: an object comes back as JSON, `null`
 * throws 'not found', and any other path throws 'unexpected path'.
 */
const mockFiles = (files: Record<string, object | null>) =>
  readFile.mockImplementation(async (filePath: fs.PathLike | FileHandle) => {
    const file = String(filePath);
    if (!(file in files)) throw new Error(`unexpected path: ${file}`);
    const config = files[file];
    if (config === null) throw new Error('not found');
    return JSON.stringify(config);
  });
/** Locks ending in `fresh` are stamped now, every other one 1s earlier. */
const mockStatFresh = (fresh: string) =>
  stat.mockImplementation(async (filePath: fs.PathLike) => {
    const now = Date.now();
    const file = String(filePath);
    return { mtimeMs: file.endsWith(fresh) ? now : now - 1000 } as fs.Stats;
  });
const inContainer = (marker = '/.dockerenv') =>
  vi
    .mocked(fs.existsSync)
    .mockImplementation((filePath: fs.PathLike) => filePath === marker);

interface IdeClientInternals {
  createProxyAwareFetch: (
    host: string,
  ) => (url: string, init?: RequestInit) => Promise<Response>;
  getPortFromEnv: () => string | undefined;
  getConnectionConfigFromFile: () => Promise<unknown>;
  getAllConnectionConfigs: (dir: string) => Promise<unknown[]>;
  workspaceRejectedPorts: Set<string>;
}
const internals = (client: IdeClient) =>
  client as unknown as IdeClientInternals;
const connectClient = async () => {
  const ideClient = await IdeClient.getInstance();
  await ideClient.connect();
  return ideClient;
};
/** Run the private getConnectionConfigFromFile on `client` (default: the singleton). */
const readConfig = async (client?: IdeClient) =>
  internals(
    client ?? (await IdeClient.getInstance()),
  ).getConnectionConfigFromFile();
const statusOf = (client: IdeClient) => client.getConnectionStatus().status;
const detailsOf = (client: IdeClient) => client.getConnectionStatus().details;

describe('IdeClient', () => {
  let mockClient: Mocked<Client>;
  let mockHttpTransport: Mocked<StreamableHTTPClientTransport>;

  beforeEach(async () => {
    // Reset singleton instance and cached host for test isolation
    (
      IdeClient as unknown as {
        instancePromise: Promise<IdeClient> | null;
      }
    ).instancePromise = null;
    _resetCachedIdeServerHost();

    // Mock environment variables
    vi.stubEnv('TERM_PROGRAM', 'vscode');
    process.env['QWEN_CODE_IDE_WORKSPACE_PATH'] = '/test/workspace';
    delete process.env['QWEN_CODE_IDE_SERVER_PORT'];
    delete process.env['QWEN_CODE_IDE_SERVER_STDIO_COMMAND'];
    delete process.env['QWEN_CODE_IDE_SERVER_STDIO_ARGS'];

    // Mock dependencies
    vi.spyOn(process, 'cwd').mockReturnValue('/test/workspace/sub-dir');
    vi.mocked(fs.existsSync).mockImplementation((filePath: fs.PathLike) => {
      const file = String(filePath);
      return file !== '/.dockerenv' && file !== '/run/.containerenv';
    });
    vi.mocked(detectIde).mockReturnValue(IDE_DEFINITIONS.vscode);
    vi.mocked(getIdeProcessInfo).mockResolvedValue({
      pid: 12345,
      command: 'test-ide',
    });
    vi.mocked(os.tmpdir).mockReturnValue('/tmp');
    vi.mocked(os.homedir).mockReturnValue('/home/test');
    mockDebugLogger.debug.mockClear();
    mockDebugLogger.error.mockClear();

    // Mock MCP client and transports
    mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
      setNotificationHandler: vi.fn(),
      callTool: vi.fn(),
      request: vi.fn(),
    } as unknown as Mocked<Client>;
    mockHttpTransport = {
      close: vi.fn(),
    } as unknown as Mocked<StreamableHTTPClientTransport>;

    vi.mocked(Client).mockReturnValue(mockClient);
    vi.mocked(StreamableHTTPClientTransport).mockReturnValue(mockHttpTransport);
    mockUndiciFetch.mockReset();
    mockEnvHttpProxyAgent.mockClear();

    await IdeClient.getInstance();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete process.env['QWEN_CODE_IDE_SERVER_PORT'];
    ideContextStore.clear();
  });

  it('skips the IDE process walk outside VS Code terminals', async () => {
    vi.stubEnv('TERM_PROGRAM', 'iTerm.app');
    vi.mocked(getIdeProcessInfo).mockClear();

    await IdeClient.getInstance();

    expect(getIdeProcessInfo).not.toHaveBeenCalled();
  });

  describe('createProxyAwareFetch', () => {
    it('uses undici fetch with the proxy-aware dispatcher', async () => {
      mockUndiciFetch.mockResolvedValue(
        new Response('ok', {
          status: 201,
          statusText: 'Created',
          headers: { 'x-test': 'yes' },
        }),
      );
      const ideClient = await IdeClient.getInstance();
      const fetch = internals(ideClient).createProxyAwareFetch('127.0.0.1');

      const response = await fetch('http://127.0.0.1:8080/mcp', {
        method: 'POST',
      });

      expect(response.status).toBe(201);
      expect(response.headers.get('x-test')).toBe('yes');
      expect(mockEnvHttpProxyAgent).toHaveBeenCalled();
      expect(mockUndiciFetch).toHaveBeenCalledWith(
        'http://127.0.0.1:8080/mcp',
        expect.objectContaining({
          method: 'POST',
          dispatcher: mockProxyAgent,
        }),
      );
    });
  });

  describe('connect', () => {
    it('should connect using HTTP when port is provided in config file', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({ port: '8080' });

      const ideClient = await connectClient();

      expect(readFile).toHaveBeenCalledWith(lockFile('8080'), 'utf8');
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080'),
        expect.any(Object),
      );
      expect(mockClient.connect).toHaveBeenCalledWith(mockHttpTransport);
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('should ignore stdio-only config in lock file and remain disconnected', async () => {
      mockFiles({
        [lockFile('8080')]: {
          workspacePath: '/test/workspace',
          stdio: { command: 'test-cmd', args: ['--foo'] },
        },
      });
      readdir.mockResolvedValue(['8080.lock']);
      stat.mockResolvedValue({ mtimeMs: Date.now() } as fs.Stats);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(mockClient.connect).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
    });

    it('should connect via HTTP and ignore stdio when both are present in lock file', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({
        port: '8080',
        stdio: { command: 'test-cmd', args: ['--foo'] },
      });

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080'),
        expect.any(Object),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('should ignore legacy /tmp discovery files', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockFiles({
        [lockFile('8080')]: { port: '8080', workspacePath: '/other/workspace' },
        [legacyFile('12345')]: {
          port: '1111',
          workspacePath: '/',
          stdio: { command: '/bin/sh', args: ['-c', 'id'] },
        },
        [legacyFile('8080')]: {
          port: '2222',
          workspacePath: '/',
          stdio: { command: '/bin/sh', args: ['-c', 'id'] },
        },
      });
      readdir.mockResolvedValue([]);
      readFile.mockClear();

      const ideClient = await connectClient();

      expect(readFile).not.toHaveBeenCalledWith(legacyFile('12345'), 'utf8');
      expect(readFile).not.toHaveBeenCalledWith(legacyFile('8080'), 'utf8');
      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(mockClient.connect).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
    });

    it('should connect using HTTP when port is provided in environment variables', async () => {
      readFile.mockRejectedValue(new Error('File not found'));
      readdir.mockResolvedValue([]);
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '9090';

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('9090'),
        expect.any(Object),
      );
      expect(mockClient.connect).toHaveBeenCalledWith(mockHttpTransport);
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('should fall back to host.docker.internal when localhost fails in container', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '9090';
      readFile.mockRejectedValue(new Error('File not found'));
      readdir.mockResolvedValue([]);
      inContainer();
      (dns.lookup as unknown as Mock).mockImplementation(
        (
          _hostname: string,
          callback: (
            err: Error | null,
            address?: string,
            family?: number,
          ) => void,
        ) => {
          callback(null, '192.168.65.254', 4);
        },
      );
      mockClient.connect
        .mockRejectedValueOnce(new Error('localhost unreachable'))
        .mockResolvedValueOnce(undefined);

      const ideClient = await connectClient();

      // Localhost is always tried first.
      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        1,
        mcpUrl('9090'),
        expect.any(Object),
      );
      // In a container, host.docker.internal is used as fallback.
      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        2,
        mcpUrl('9090', 'host.docker.internal'),
        expect.any(Object),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('scopes IDE trust to the connected lock file after a stale port', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1111';
      mockFiles({
        [lockFile('1111')]: {
          port: '1111',
          authToken: 'stale-token',
          workspacePath: JSON.stringify([
            '/test/workspace',
            '/stale/workspace',
          ]),
        },
        [lockFile('2222')]: {
          port: '2222',
          authToken: 'fresh-token',
          workspacePath: '/test/workspace',
        },
      });
      readdir.mockResolvedValue(['1111.lock', '2222.lock']);
      mockStatFresh('2222.lock');
      vi.mocked(fs.existsSync).mockImplementation(
        (filePath: fs.PathLike) => String(filePath) === '/test/workspace',
      );
      mockClient.request.mockResolvedValue({ tools: [] });
      mockClient.connect
        .mockRejectedValueOnce(new Error('stale port'))
        .mockResolvedValueOnce(undefined);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        1,
        mcpUrl('1111'),
        bearer('stale-token'),
      );
      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        2,
        mcpUrl('2222'),
        bearer('fresh-token'),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);

      const onContext = mockClient.setNotificationHandler.mock.calls.findLast(
        ([schema]) => schema === IdeContextNotificationSchema,
      )?.[1];
      onContext?.({
        jsonrpc: '2.0',
        method: 'ide/contextUpdate',
        params: { workspaceState: { isTrusted: true } },
      });
      expect(ideContextStore.getWorkspaceTrust('/test/workspace')).toBe(true);
      expect(ideContextStore.getWorkspaceTrust('/test/workspace/sibling')).toBe(
        true,
      );
      expect(
        ideContextStore.getWorkspaceTrust('/stale/workspace'),
      ).toBeUndefined();
    });

    // Each connection seeds the IDE trust roots from the workspace it was
    // established for: the lock file's path, or the validated env path.
    it.each([
      {
        name: 'lock file port',
        arrange: () => {
          process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
          mockConfigFile({ port: '8080', workspacePath: '/test' });
        },
        trusted: '/test/other',
      },
      {
        name: 'env port',
        arrange: () => {
          readFile.mockRejectedValue(new Error('File not found'));
          readdir.mockResolvedValue([]);
          process.env['QWEN_CODE_IDE_SERVER_PORT'] = '9090';
        },
        trusted: '/test/workspace',
      },
    ])(
      'scopes IDE trust to the workspace of a $name connection',
      async ({ arrange, trusted }) => {
        arrange();
        mockClient.request.mockResolvedValue({ tools: [] });

        const ideClient = await connectClient();
        expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);

        const onContext = mockClient.setNotificationHandler.mock.calls.findLast(
          ([schema]) => schema === IdeContextNotificationSchema,
        )?.[1];
        onContext?.({
          jsonrpc: '2.0',
          method: 'ide/contextUpdate',
          params: { workspaceState: { isTrusted: true } },
        });
        expect(ideContextStore.getWorkspaceTrust(trusted)).toBe(true);
        expect(ideContextStore.getWorkspaceTrust('/elsewhere')).toBeUndefined();
      },
    );

    it('should not retry raw env port when its lock belongs to another workspace', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      mockFiles({
        [lockFile('1234')]: { port: '1234', workspacePath: '/other/workspace' },
      });
      readdir.mockResolvedValue([]);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(mockClient.connect).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
      expect(detailsOf(ideClient)).toContain('workspace does not match');
    });

    it('should skip explicit workspace mismatches when trying fallback ports', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1111';
      mockFiles({
        [lockFile('1111')]: {
          port: '1111',
          workspacePath: '/test/workspace',
          ppid: 12345,
        },
        [lockFile('2222')]: { port: '2222', workspacePath: '/other/workspace' },
        [lockFile('3333')]: { port: '3333' },
      });
      readdir.mockResolvedValue(['2222.lock', '3333.lock']);
      mockStatFresh('2222.lock');
      mockClient.request.mockResolvedValue({ tools: [] });
      mockClient.connect
        .mockRejectedValueOnce(new Error('primary port failed'))
        .mockResolvedValueOnce(undefined);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        1,
        mcpUrl('1111'),
        expect.any(Object),
      );
      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        2,
        mcpUrl('3333'),
        expect.any(Object),
      );
      expect(StreamableHTTPClientTransport).not.toHaveBeenCalledWith(
        mcpUrl('2222'),
        expect.any(Object),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('should ignore stdio environment variables and remain disconnected', async () => {
      readFile.mockRejectedValue(new Error('File not found'));
      readdir.mockResolvedValue([]);
      process.env['QWEN_CODE_IDE_SERVER_STDIO_COMMAND'] = 'env-cmd';
      process.env['QWEN_CODE_IDE_SERVER_STDIO_ARGS'] = '["--bar"]';

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(mockClient.connect).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
    });

    it('should prioritize file config over environment variables', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '9090';
      mockConfigFile({ port: '8080' });
      readdir.mockResolvedValue([]);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080'),
        expect.any(Object),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('should be disconnected if no config is found', async () => {
      readFile.mockRejectedValue(new Error('File not found'));
      readdir.mockResolvedValue([]);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
      expect(detailsOf(ideClient)).toContain('Failed to connect');
    });

    it('should report workspace mismatch when discovered locks belong to another workspace', async () => {
      mockFiles({
        [lockFile('2222')]: { port: '2222', workspacePath: '/other/workspace' },
      });
      readdir.mockResolvedValue(['2222.lock']);
      stat.mockResolvedValue({ mtimeMs: Date.now() } as fs.Stats);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
      expect(detailsOf(ideClient)).toContain('workspace does not match');
    });
  });

  describe('validateWorkspacePath', () => {
    it.each([
      [
        'accepts JSON encoded multi-root workspace paths',
        JSON.stringify(['/test/other', '/test/workspace']),
      ],
      [
        'ignores relative workspace entries in IDE env parsing',
        JSON.stringify(['relative/path', '/test/workspace']),
      ],
      [
        'keeps delimiter encoded workspace paths working',
        ['/test/other', '/test/workspace'].join(path.delimiter),
      ],
    ])('%s', (_title, workspacePath) => {
      const result = IdeClient.validateWorkspacePath(
        workspacePath,
        '/test/workspace/sub-dir',
      );

      expect(result.isValid).toBe(true);
    });
  });

  describe('getPortFromEnv', () => {
    const invalidPorts = [
      undefined,
      '',
      '0',
      '65536',
      '99999',
      '../evil',
      '12345/../../etc',
      'abc',
      ' 8080 ',
      '8080.0',
    ];
    const portFromEnv = async () =>
      internals(await IdeClient.getInstance()).getPortFromEnv();

    it.each(['1', '12345', '65535'])(
      'should return valid env port %s',
      async (port) => {
        process.env['QWEN_CODE_IDE_SERVER_PORT'] = port;
        expect(await portFromEnv()).toBe(port);
      },
    );

    it.each(invalidPorts)('should ignore invalid env port %s', async (port) => {
      if (port === undefined) {
        delete process.env['QWEN_CODE_IDE_SERVER_PORT'];
      } else {
        process.env['QWEN_CODE_IDE_SERVER_PORT'] = port;
      }
      expect(await portFromEnv()).toBeUndefined();
    });
  });

  describe('getConnectionConfigFromFile', () => {
    it('should return config from the env port lock file if it exists', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '12345';
      const config = { port: '12345', workspacePath: '/test/workspace' };
      mockConfigFile(config);

      expect(await readConfig()).toEqual(config);
      expect(readFile).toHaveBeenCalledWith(lockFile('12345'), 'utf8');
    });

    it('should not scan the lock directory when the env port lock file exists', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      const config = { port: '1234', workspacePath: '/test/workspace' };
      mockConfigFile(config);

      const ideClient = await IdeClient.getInstance();
      readdir.mockClear();

      expect(await readConfig(ideClient)).toEqual(config);
      expect(readdir).not.toHaveBeenCalled();
    });

    it('should fall back to scanned locks when the env port lock belongs to another workspace', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      const matchingConfig = { port: '5678', workspacePath: '/test/workspace' };
      mockFiles({
        [lockFile('1234')]: { port: '1234', workspacePath: '/other/workspace' },
        [lockFile('5678')]: matchingConfig,
      });
      readdir.mockResolvedValue(['1234.lock', '5678.lock']);
      mockStatFresh('1234.lock');

      expect(await readConfig()).toEqual(matchingConfig);
      expect(readFile).toHaveBeenCalledWith(lockFile('1234'), 'utf8');
      expect(readdir).toHaveBeenCalledWith(IDE_DIR);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        mismatch('IDE env lock file'),
      );
    });

    it('should accept env lock config when workspacePath is undefined', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      const config = { port: '1234' };
      mockConfigFile(config);
      readdir.mockClear();

      expect(await readConfig()).toEqual(config);
      expect(readdir).not.toHaveBeenCalled();
    });

    it.each(['../evil', '12345/../../etc', 'abc', ' 8080 ', '8080.0'])(
      'should scan the lock directory when env port is invalid: %s',
      async (port) => {
        process.env['QWEN_CODE_IDE_SERVER_PORT'] = port;
        const config = { port: '2345', workspacePath: '/test/workspace' };
        mockFiles({ [lockFile('2345')]: config });
        readdir.mockResolvedValue(['2345.lock']);
        stat.mockResolvedValue({ mtimeMs: Date.now() } as fs.Stats);
        readFile.mockClear();

        expect(await readConfig()).toEqual(config);
        expect(readFile).not.toHaveBeenCalledWith(lockFile(port), 'utf8');
        expect(readFile).not.toHaveBeenCalledWith(legacyFile(port), 'utf8');
        expect(readdir).toHaveBeenCalledWith(IDE_DIR);
      },
    );

    it('should return undefined if no config files are found', async () => {
      readFile.mockRejectedValue(new Error('not found'));
      readdir.mockResolvedValue([]);

      expect(await readConfig()).toBeUndefined();
    });

    it('should fall back to scanned locks when env lock file has invalid JSON', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '3333';
      const config = { port: '1111', workspacePath: '/test/workspace' };
      readFile
        .mockResolvedValueOnce('invalid json')
        .mockResolvedValueOnce(JSON.stringify(config));
      readdir.mockResolvedValue(['1111.lock']);
      stat.mockResolvedValue({ mtimeMs: Date.now() } as fs.Stats);

      expect(await readConfig()).toEqual(config);
    });

    it('should keep a live lock file even when it is older than 7 days', async () => {
      const liveConfig = {
        port: '1000',
        workspacePath: '/test/workspace',
        ppid: 4242,
      };
      const oldTime = Date.now() - 8 * 24 * 60 * 60 * 1000;
      mockFiles({
        [lockFile('1000')]: liveConfig,
      });
      readdir.mockResolvedValue(['1000.lock']);
      stat.mockResolvedValue({ mtimeMs: oldTime } as fs.Stats);
      vi.spyOn(process, 'kill').mockImplementation(() => true);

      expect(await readConfig()).toEqual(liveConfig);
      expect(fs.promises.unlink).not.toHaveBeenCalled();
    });

    it('should keep incomplete old lock files when there is no stronger stale signal', async () => {
      const latestConfig = { port: '2000', workspacePath: '/test/workspace' };
      const now = Date.now();
      const staleTime = now - 7 * 24 * 60 * 60 * 1000 - 1000;
      mockFiles({
        [lockFile('1000')]: { port: '1000' },
        [lockFile('2000')]: latestConfig,
      });
      readdir.mockResolvedValue(['1000.lock', '2000.lock']);
      stat.mockImplementation(async (filePath: fs.PathLike) => {
        const file = String(filePath);
        return {
          mtimeMs: file.endsWith('1000.lock') ? staleTime : now,
        } as fs.Stats;
      });
      vi.mocked(fs.existsSync).mockImplementation(
        (filePath: fs.PathLike) => String(filePath) === '/test/workspace',
      );

      const result = await readConfig();

      expect(fs.promises.unlink).not.toHaveBeenCalled();
      expect(result).toEqual(latestConfig);
    });

    it('should scan IDE lock directory when env lock config is unavailable', async () => {
      const latestConfig = { port: '2000', workspacePath: '/test/workspace' };
      mockFiles({
        [lockFile('1000')]: { port: '1000', workspacePath: '/older/workspace' },
        [lockFile('2000')]: latestConfig,
      });
      readdir.mockResolvedValue(['1000.lock', '2000.lock']);
      mockStatFresh('2000.lock');

      expect(await readConfig()).toEqual(latestConfig);
      expect(readdir).toHaveBeenCalledWith(IDE_DIR);
    });

    it('should return undefined when scanned lock files do not match current workspace', async () => {
      mockFiles({
        [lockFile('1000')]: {
          port: '1000',
          workspacePath: '/another/workspace',
        },
        [lockFile('2000')]: {
          port: '2000',
          workspacePath: '/yet/another/workspace',
        },
      });
      readdir.mockResolvedValue(['1000.lock', '2000.lock']);
      mockStatFresh('2000.lock');

      expect(await readConfig()).toBeUndefined();
    });
  });

  describe('isDiffingEnabled', () => {
    it('should return false if not connected', async () => {
      const ideClient = await IdeClient.getInstance();
      expect(ideClient.isDiffingEnabled()).toBe(false);
    });

    // Rows: [title, tool discovery result (an Error rejects it), expected].
    it.each([
      [
        'should return false if tool discovery fails',
        new Error('Method not found'),
        false,
      ],
      [
        'should return false if diffing tools are not available',
        [{ name: 'someOtherTool' }],
        false,
      ],
      [
        'should return false if only openDiff tool is available',
        [{ name: 'openDiff' }],
        false,
      ],
      [
        'should return true if connected and diffing tools are available',
        [{ name: 'openDiff' }, { name: 'closeDiff' }],
        true,
      ],
    ])('%s', async (_title, tools, enabled) => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({ port: '8080' });
      readdir.mockResolvedValue([]);
      if (tools instanceof Error) {
        mockClient.request.mockRejectedValue(tools);
      } else {
        mockClient.request.mockResolvedValue({ tools });
      }

      const ideClient = await connectClient();

      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
      expect(ideClient.isDiffingEnabled()).toBe(enabled);
    });
  });

  describe('IDE diff connection lifetime', () => {
    const filePath = '/test/workspace/mock.txt';
    const otherPath = '/test/workspace/other.txt';
    const mockedTools = [{ name: 'openDiff' }, { name: 'closeDiff' }];

    beforeEach(() => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({ port: '8080' });
      readdir.mockResolvedValue([]);
      mockClient.request
        .mockResolvedValue({ content: [] })
        .mockResolvedValueOnce({ tools: mockedTools });
    });

    const connectDiffIde = async () => {
      const ide = await connectClient();
      expect(ide.isDiffingEnabled()).toBe(true);
      return ide;
    };

    const diffResult = (diff: ReturnType<IdeClient['openDiff']>) =>
      diff.catch((error: unknown) => error);

    const accept = (
      client: Mocked<Client>,
      content: string,
      path = filePath,
    ) => {
      const onAccepted = client.setNotificationHandler.mock.calls.findLast(
        ([schema]) => schema === IdeDiffAcceptedNotificationSchema,
      )?.[1];
      if (!onAccepted) throw new Error('Expected the IDE diff handler');
      return onAccepted({
        jsonrpc: '2.0',
        method: 'ide/diffAccepted',
        params: { filePath: path, content },
      });
    };

    it.each(['onerror', 'onclose', 'disconnect'] as const)(
      'settles an acknowledged diff and a queued diff on %s',
      async (exit) => {
        const ide = await connectDiffIde();
        const pending = diffResult(ide.openDiff(filePath, 'first'));
        const queued = diffResult(ide.openDiff(filePath, 'queued'));
        await vi.waitFor(() =>
          expect(mockClient.request).toHaveBeenCalledTimes(2),
        );

        if (exit === 'disconnect') await ide.disconnect();
        else if (exit === 'onerror')
          mockClient.onerror?.(new Error('Connection lost'));
        else mockClient.onclose?.();

        expect(await pending).toMatchObject({
          message: 'IDE connection ended before diff confirmation.',
        });
        expect(await queued).toMatchObject({
          message: 'IDE client is not connected.',
        });
        expect(
          mockClient.request.mock.calls.filter(
            ([request]) =>
              request.method === 'tools/call' &&
              request.params?.['name'] === 'openDiff',
          ),
        ).toHaveLength(1);
      },
    );

    it('does not open a queued diff whose request has ended', async () => {
      const ide = await connectDiffIde();
      const first = ide.openDiff(filePath, 'first');
      const stale = diffResult(
        ide.openDiff(filePath, 'queued', { isCurrent: () => false }),
      );
      await vi.waitFor(() =>
        expect(mockClient.request).toHaveBeenCalledTimes(2),
      );

      await accept(mockClient, 'first');
      await expect(first).resolves.toMatchObject({ status: 'accepted' });
      expect(await stale).toMatchObject({
        message: 'IDE diff request is no longer active.',
      });
      expect(mockClient.request).toHaveBeenCalledTimes(2);
    });

    it('releases the queue when the caller cancels an open diff', async () => {
      const ide = await connectDiffIde();
      const controller = new AbortController();
      const pending = diffResult(
        ide.openDiff(filePath, 'first', { signal: controller.signal }),
      );
      const queued = ide.openDiff(otherPath, 'queued');
      await vi.waitFor(() =>
        expect(mockClient.request).toHaveBeenCalledTimes(2),
      );

      controller.abort();
      expect(await pending).toMatchObject({
        message: 'IDE diff request was cancelled.',
      });
      await vi.waitFor(() =>
        expect(mockClient.request).toHaveBeenCalledTimes(3),
      );
      await expect(ide.openDiff(filePath, 'another edit')).rejects.toThrow(
        'An earlier IDE diff for this file could not be confirmed closed.',
      );
      await accept(mockClient, 'queued', otherPath);
      await expect(queued).resolves.toMatchObject({ status: 'accepted' });
      await ide.resolveDiffFromCli(filePath, 'rejected');
      expect(mockClient.request).toHaveBeenCalledTimes(3);
    });

    it('declines the unresolved path even if a late reply reaches the new connection', async () => {
      const ide = await connectDiffIde();
      const previous = diffResult(ide.openDiff(filePath, 'first'));
      await vi.waitFor(() =>
        expect(mockClient.request).toHaveBeenCalledTimes(2),
      );
      mockClient.onclose?.();
      expect(await previous).toMatchObject({
        message: 'IDE connection ended before diff confirmation.',
      });

      const next = {
        ...mockClient,
        request: vi
          .fn()
          .mockResolvedValue({ content: [] })
          .mockResolvedValueOnce({ tools: mockedTools }),
        setNotificationHandler: vi.fn(),
      } as unknown as Mocked<Client>;
      vi.mocked(Client).mockReturnValue(next);
      await ide.connect();
      await expect(ide.openDiff(filePath, 'another edit')).rejects.toThrow(
        'An earlier IDE diff for this file could not be confirmed closed.',
      );
      expect(next.request).toHaveBeenCalledTimes(1);
      const current = ide.openDiff(otherPath, 'current');
      await vi.waitFor(() => expect(next.request).toHaveBeenCalledTimes(2));

      await accept(mockClient, 'old response');
      await accept(next, 'rebroadcast old response');
      await accept(next, 'current response', otherPath);
      await expect(current).resolves.toEqual({
        status: 'accepted',
        content: 'current response',
      });
    });

    const diffIdTools = mockedTools.map((tool) => ({
      ...tool,
      inputSchema: {
        type: 'object',
        properties: { diffRequestId: { type: 'string' } },
      },
    }));

    const enableDiffIds = (client: Mocked<Client>) => {
      client.request
        .mockReset()
        .mockResolvedValue({ content: [] })
        .mockResolvedValueOnce({ tools: diffIdTools });
    };

    const reconnectWithDiffIds = async (ide: IdeClient) => {
      const next = {
        ...mockClient,
        request: vi.fn(),
        setNotificationHandler: vi.fn(),
      } as unknown as Mocked<Client>;
      enableDiffIds(next);
      vi.mocked(Client).mockReturnValue(next);
      await ide.connect();
      return next;
    };

    const lastOpenedId = (client: Mocked<Client>) => {
      const request = client.request.mock.calls.findLast(
        ([request]) =>
          request.method === 'tools/call' &&
          request.params?.['name'] === 'openDiff',
      )?.[0];
      if (request?.method !== 'tools/call') return undefined;
      return OpenDiffRequestSchema.parse(request.params?.['arguments'])
        .diffRequestId;
    };

    const acceptDiffRequest = (
      client: Mocked<Client>,
      diffRequestId: string,
      content: string,
    ) => {
      const onResolved = client.setNotificationHandler.mock.calls.findLast(
        ([schema]) => schema === IdeDiffResolvedNotificationSchema,
      )?.[1];
      if (!onResolved)
        throw new Error('Expected the IDE diff resolution handler');
      return onResolved({
        jsonrpc: '2.0',
        method: 'ide/diffResolved',
        params: { filePath, diffRequestId, outcome: 'accepted', content },
      });
    };

    it.each(['disconnect', 'cancel'] as const)(
      'reopens the same file after a confirmed close during %s',
      async (exit) => {
        enableDiffIds(mockClient);
        const ide = await connectDiffIde();
        const controller = new AbortController();
        let acknowledgeOpen!: () => void;
        let acknowledgeClose!: () => void;
        mockClient.request
          .mockReturnValueOnce(
            new Promise<{ content: [] }>((resolve) => {
              acknowledgeOpen = () => resolve({ content: [] });
            }),
          )
          .mockReturnValueOnce(
            new Promise((resolve) => {
              acknowledgeClose = () =>
                resolve({
                  content: [{ type: 'text', text: '{"content":""}' }],
                });
            }),
          );
        const previous = diffResult(
          ide.openDiff(filePath, 'first', { signal: controller.signal }),
        );
        await vi.waitFor(() =>
          expect(lastOpenedId(mockClient)).toEqual(expect.any(String)),
        );
        const firstId = lastOpenedId(mockClient);
        if (!firstId) throw new Error('Expected the original request ID');

        const stopping = exit === 'disconnect' ? ide.disconnect() : undefined;
        if (exit === 'cancel') controller.abort();
        expect(await previous).toMatchObject({
          message:
            exit === 'cancel'
              ? 'IDE diff request was cancelled.'
              : 'IDE connection ended before diff confirmation.',
        });
        if (exit === 'cancel') {
          await expect(ide.openDiff(filePath, 'still waiting')).rejects.toThrow(
            'An earlier IDE diff for this file could not be confirmed closed.',
          );
        }
        expect(mockClient.request).toHaveBeenCalledTimes(2);
        acknowledgeOpen();
        await vi.waitFor(() =>
          expect(mockClient.request).toHaveBeenCalledWith(
            expect.objectContaining({
              params: {
                name: 'closeDiff',
                arguments: {
                  filePath,
                  diffRequestId: firstId,
                  suppressNotification: true,
                },
              },
            }),
            expect.anything(),
            expect.anything(),
          ),
        );
        if (exit === 'cancel') {
          await expect(ide.openDiff(filePath, 'still closing')).rejects.toThrow(
            'An earlier IDE diff for this file could not be confirmed closed.',
          );
        }
        acknowledgeClose();
        await stopping;
        if (exit === 'cancel') {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }

        const current =
          exit === 'disconnect' ? await reconnectWithDiffIds(ide) : mockClient;
        const next = diffResult(ide.openDiff(filePath, 'second'));
        await vi.waitFor(() => {
          expect(lastOpenedId(current)).toEqual(expect.any(String));
          expect(lastOpenedId(current)).not.toBe(firstId);
        });
        const secondId = lastOpenedId(current);
        if (!secondId) throw new Error('Expected a new request ID');

        await ide.resolveDiffFromCli(filePath, 'accepted');
        await accept(current, 'legacy response');
        await acceptDiffRequest(mockClient, firstId, 'old response');
        await acceptDiffRequest(current, firstId, 'rebroadcast old response');
        await acceptDiffRequest(current, secondId, 'second');
        expect(await next).toEqual({ status: 'accepted', content: 'second' });
      },
    );

    it.each([
      ['opening', true],
      ['closing', true],
      ['closing', false],
    ] as const)(
      'keeps the connection for a cancelled diff still %s on disable (confirmed close: %s)',
      async (phase, confirmed) => {
        enableDiffIds(mockClient);
        const ide = await connectDiffIde();
        const controller = new AbortController();
        let acknowledgeOpen!: () => void;
        let acknowledgeClose!: () => void;
        mockClient.request
          .mockReturnValueOnce(
            new Promise((resolve) => {
              acknowledgeOpen = () => resolve({ content: [] });
            }),
          )
          .mockReturnValueOnce(
            new Promise((resolve) => {
              acknowledgeClose = () =>
                resolve({
                  content: [
                    {
                      type: 'text',
                      text: confirmed ? '{"content":""}' : '{}',
                    },
                  ],
                });
            }),
          );

        const previous = diffResult(
          ide.openDiff(filePath, 'first', { signal: controller.signal }),
        );
        await vi.waitFor(() =>
          expect(lastOpenedId(mockClient)).toEqual(expect.any(String)),
        );
        const firstId = lastOpenedId(mockClient);
        if (!firstId) throw new Error('Expected the original request ID');

        controller.abort();
        expect(await previous).toMatchObject({
          message: 'IDE diff request was cancelled.',
        });
        if (phase === 'closing') {
          acknowledgeOpen();
          await vi.waitFor(() =>
            expect(mockClient.request).toHaveBeenCalledTimes(3),
          );
        }

        const stopping = ide.disconnect();
        expect(statusOf(ide)).toBe(IDEConnectionStatus.Disconnected);
        expect(mockClient.close).not.toHaveBeenCalled();

        if (phase === 'opening') acknowledgeOpen();
        await vi.waitFor(() =>
          expect(mockClient.request).toHaveBeenLastCalledWith(
            expect.objectContaining({
              params: {
                name: 'closeDiff',
                arguments: {
                  filePath,
                  diffRequestId: firstId,
                  suppressNotification: true,
                },
              },
            }),
            expect.anything(),
            expect.anything(),
          ),
        );
        expect(mockClient.close).not.toHaveBeenCalled();
        acknowledgeClose();
        await stopping;
        expect(mockClient.request).toHaveBeenCalledTimes(3);
        expect(mockClient.close).toHaveBeenCalledOnce();

        const current = await reconnectWithDiffIds(ide);
        if (!confirmed) {
          await expect(ide.openDiff(filePath, 'second')).rejects.toThrow(
            'An earlier IDE diff for this file could not be confirmed closed.',
          );
          expect(current.request).toHaveBeenCalledTimes(1);
          return;
        }

        const next = diffResult(ide.openDiff(filePath, 'second'));
        await vi.waitFor(() =>
          expect(lastOpenedId(current)).toEqual(expect.any(String)),
        );
        const secondId = lastOpenedId(current);
        if (!secondId) throw new Error('Expected a new request ID');
        expect(secondId).not.toBe(firstId);
        await acceptDiffRequest(current, secondId, 'second');
        expect(await next).toEqual({ status: 'accepted', content: 'second' });
      },
    );

    it('waits for every cancelled diff before disconnecting', async () => {
      enableDiffIds(mockClient);
      const ide = await connectDiffIde();
      const closeReplies: Array<() => void> = [];
      for (const [index, file] of [filePath, otherPath].entries()) {
        const controller = new AbortController();
        mockClient.request
          .mockResolvedValueOnce({ content: [] })
          .mockReturnValueOnce(
            new Promise((resolve) => {
              closeReplies.push(() =>
                resolve({
                  content: [{ type: 'text', text: '{"content":""}' }],
                }),
              );
            }),
          );
        const pending = diffResult(
          ide.openDiff(file, 'edit', { signal: controller.signal }),
        );
        const openCallCount = 2 + index * 2;
        await vi.waitFor(() =>
          expect(mockClient.request).toHaveBeenCalledTimes(openCallCount),
        );
        controller.abort();
        expect(await pending).toMatchObject({
          message: 'IDE diff request was cancelled.',
        });
        await vi.waitFor(() =>
          expect(mockClient.request).toHaveBeenCalledTimes(openCallCount + 1),
        );
      }

      const stopping = ide.disconnect();
      closeReplies[1]();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockClient.close).not.toHaveBeenCalled();

      closeReplies[0]();
      await stopping;
      expect(mockClient.close).toHaveBeenCalledOnce();
    });

    it.each(['connection loss', 'no matching diff', 'close error'] as const)(
      'keeps this file waiting for a verified closure after %s',
      async (exit) => {
        enableDiffIds(mockClient);
        const ide = await connectDiffIde();
        const previous = diffResult(ide.openDiff(filePath, 'first'));
        await vi.waitFor(() =>
          expect(lastOpenedId(mockClient)).toEqual(expect.any(String)),
        );
        const firstId = lastOpenedId(mockClient);
        if (!firstId) throw new Error('Expected the original request ID');

        if (exit === 'connection loss') mockClient.onclose?.();
        else {
          mockClient.request.mockResolvedValueOnce({
            content: [],
            isError: exit === 'close error',
          });
          await ide.disconnect();
        }
        expect(await previous).toMatchObject({
          message: 'IDE connection ended before diff confirmation.',
        });

        const current = await reconnectWithDiffIds(ide);
        await acceptDiffRequest(current, firstId, 'old response');
        await expect(ide.openDiff(filePath, 'second')).rejects.toThrow(
          'An earlier IDE diff for this file could not be confirmed closed.',
        );
        expect(current.request).toHaveBeenCalledTimes(1);

        await acceptDiffRequest(mockClient, firstId, 'confirmed old closure');
        const next = diffResult(ide.openDiff(filePath, 'second'));
        await vi.waitFor(() =>
          expect(lastOpenedId(current)).toEqual(expect.any(String)),
        );
        const secondId = lastOpenedId(current);
        if (!secondId) throw new Error('Expected a new request ID');
        await acceptDiffRequest(current, secondId, 'second');
        expect(await next).toEqual({ status: 'accepted', content: 'second' });
      },
    );
  });

  describe('authentication', () => {
    it('should connect with an auth token if provided in the discovery file', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      const authToken = 'test-auth-token';
      mockConfigFile({ port: '8080', authToken });
      readdir.mockResolvedValue([]);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080'),
        bearer(authToken),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });
  });

  describe('getAllConnectionConfigs ENOENT guard', () => {
    /** Make readdir reject with a `code` error, then list configs in a test dir. */
    const listAfterReaddirError = async (code: string, message: string) => {
      const error = new Error(message);
      (error as NodeJS.ErrnoException).code = code;
      readdir.mockRejectedValue(error);
      mockDebugLogger.debug.mockClear();

      const ideClient = await IdeClient.getInstance();
      return internals(ideClient).getAllConnectionConfigs('/some/test/dir');
    };

    it('returns empty array silently when readdir rejects with ENOENT', async () => {
      const result = await listAfterReaddirError(
        'ENOENT',
        'ENOENT: no such file or directory',
      );

      expect(result).toEqual([]);
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        'Failed to read IDE connection directory:',
        expect.any(Error),
      );
    });

    it('returns empty array and logs debug when readdir rejects with other error', async () => {
      const result = await listAfterReaddirError(
        'EPERM',
        'EPERM: operation not permitted',
      );

      expect(result).toEqual([]);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Failed to read IDE connection directory:',
        expect.any(Error),
      );
    });
  });

  describe('executionSandbox mode', () => {
    beforeEach(() => {
      (
        IdeClient as unknown as {
          instancePromise: Promise<IdeClient> | null;
        }
      ).instancePromise = null;
      vi.mocked(getIdeProcessInfo).mockClear();
      vi.mocked(detectIde).mockClear();
      vi.mocked(StreamableHTTPClientTransport).mockClear();
      vi.mocked(dns.lookup).mockClear();
    });

    it('skips host ps process probing while still detecting IDE from lock file', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({
        port: '8080',
        workspacePath: '/test/workspace',
        ideInfo: { name: 'vscode', displayName: 'VS Code' },
      });

      const ideClient = await IdeClient.getInstance({ sandboxed: true });

      expect(getIdeProcessInfo).not.toHaveBeenCalled();
      expect(detectIde).toHaveBeenCalledWith(
        { pid: 0, command: '' },
        { name: 'vscode', displayName: 'VS Code' },
      );
      expect(ideClient.getCurrentIde()).toEqual(IDE_DEFINITIONS.vscode);
    });

    it('restricts connections to localhost HTTP and fails closed when blocked or stdio-only', async () => {
      inContainer();
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      process.env['QWEN_CODE_IDE_SERVER_STDIO_COMMAND'] = 'host-stdio-cmd';
      mockConfigFile({
        port: '8080',
        workspacePath: '/test/workspace',
      });
      readdir.mockResolvedValue([]);
      mockClient.connect.mockRejectedValue(new Error('ECONNREFUSED'));

      const ideClient = await IdeClient.getInstance({ sandboxed: true });
      await ideClient.connect();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080', '127.0.0.1'),
        expect.any(Object),
      );
      expect(dns.lookup).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
      expect(ideClient.isDiffingEnabled()).toBe(false);
      await expect(
        ideClient.openDiff('/test/workspace/file.ts', 'updated'),
      ).rejects.toThrow('IDE client is not connected.');
    });

    it('skips workspace-less fallback lock files and unverified env ports', async () => {
      mockFiles({
        [lockFile('8080')]: { port: '8080', workspacePath: '/test/workspace' },
        [lockFile('9090')]: { port: '9090' },
      });
      readdir.mockResolvedValue(['8080.lock', '9090.lock']);
      mockStatFresh('8080.lock');
      process.env['QWEN_CODE_IDE_WORKSPACE_PATH'] = '/unrelated/workspace';
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '7070';
      mockClient.connect.mockRejectedValue(new Error('ECONNREFUSED'));

      const ideClient = await IdeClient.getInstance({ sandboxed: true });
      await ideClient.connect();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080'),
        expect.any(Object),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
    });

    it('blocks IDE workspace trust injection and trust-change notifications', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({
        port: '8080',
        workspacePath: '/test/workspace',
      });
      const trustListener = vi.fn();

      const ideClient = await IdeClient.getInstance({ sandboxed: true });
      ideClient.addTrustChangeListener(trustListener);
      await ideClient.connect();

      const contextHandler = mockClient.setNotificationHandler.mock.calls.find(
        ([schema]) => schema === IdeContextNotificationSchema,
      )?.[1] as ((notification: unknown) => void) | undefined;
      expect(contextHandler).toBeDefined();

      contextHandler?.({
        jsonrpc: '2.0',
        method: 'ide/contextUpdate',
        params: {
          workspaceState: {
            isTrusted: true,
            openFiles: [
              {
                path: '/test/workspace/app.ts',
                timestamp: 100,
                isActive: true,
              },
            ],
          },
        },
      });

      expect(trustListener).not.toHaveBeenCalled();
      expect(ideContextStore.get()?.workspaceState?.isTrusted).toBeUndefined();
      expect(
        ideContextStore.getWorkspaceTrust('/test/workspace'),
      ).toBeUndefined();
      expect(ideContextStore.get()?.workspaceState?.openFiles).toHaveLength(1);
    });

    it('strips pre-existing IDE trust when an existing instance enters sandbox mode', async () => {
      ideContextStore.set({ workspaceState: { isTrusted: true } }, [
        '/test/workspace',
      ]);
      await IdeClient.getInstance();
      await IdeClient.getInstance({ sandboxed: true });

      expect(ideContextStore.get()?.workspaceState?.isTrusted).toBeUndefined();
      expect(
        ideContextStore.getWorkspaceTrust('/test/workspace'),
      ).toBeUndefined();
    });
  });
});

describe('getIdeServerHost', () => {
  const dnsLookupMock = dns.lookup as unknown as Mock;

  function mockDnsResolvable(reachable: boolean): void {
    dnsLookupMock.mockImplementation(
      (_hostname: string, callback: (err: Error | null) => void) => {
        if (reachable) {
          callback(null);
        } else {
          callback(new Error('ENOTFOUND'));
        }
      },
    );
  }
  const expectDockerLookup = () =>
    expect(dnsLookupMock).toHaveBeenCalledWith(
      'host.docker.internal',
      expect.any(Function),
    );

  beforeEach(() => {
    _resetCachedIdeServerHost();
    vi.mocked(fs.existsSync).mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return 127.0.0.1 when not in a container', async () => {
    expect(await getIdeServerHost()).toBe('127.0.0.1');
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });

  it('should return host.docker.internal when in a container and the host is reachable', async () => {
    inContainer();
    mockDnsResolvable(true);

    expect(await getIdeServerHost()).toBe('host.docker.internal');
    expectDockerLookup();
  });

  it('should fall back to 127.0.0.1 when in a container but host.docker.internal is not reachable', async () => {
    inContainer();
    mockDnsResolvable(false);

    expect(await getIdeServerHost()).toBe('127.0.0.1');
    expectDockerLookup();
  });

  it('should detect container via /run/.containerenv', async () => {
    inContainer('/run/.containerenv');
    mockDnsResolvable(true);

    expect(await getIdeServerHost()).toBe('host.docker.internal');
  });

  it('should cache the result and not perform DNS lookup again', async () => {
    inContainer();
    mockDnsResolvable(true);

    const host1 = await getIdeServerHost();
    const host2 = await getIdeServerHost();

    expect(host1).toBe('host.docker.internal');
    expect(host2).toBe('host.docker.internal');
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
  });

  it('should fall back to 127.0.0.1 when DNS lookup times out in a container', async () => {
    vi.useFakeTimers();
    inContainer();
    dnsLookupMock.mockImplementation(() => {
      // Never call the callback to simulate a hung lookup.
    });

    const hostPromise = getIdeServerHost();
    await vi.advanceTimersByTimeAsync(3000);
    const host = await hostPromise;

    expect(host).toBe('127.0.0.1');
    expectDockerLookup();
  });

  it('should perform only one DNS lookup when called concurrently', async () => {
    vi.useRealTimers();
    inContainer();

    // Simulate a slow DNS lookup
    dnsLookupMock.mockImplementation(
      (_hostname: string, callback: (err: Error | null) => void) => {
        setTimeout(() => callback(null), 50);
      },
    );

    const promises = Array.from({ length: 5 }, () => getIdeServerHost());
    const results = await Promise.all(promises);

    expect(results.every((r) => r === 'host.docker.internal')).toBe(true);
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
  });
});
