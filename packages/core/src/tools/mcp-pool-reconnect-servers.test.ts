/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Which failures of a real server end the attempts to connect it again, and
// which leave a connection usable: the real pool and the real MCP SDK against
// local servers.

import { once } from 'node:events';
import {
  createServer,
  STATUS_CODES,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  mcpServerRequiresOAuth,
  MCPServerStatus,
  McpClient,
} from './mcp-client.js';
import { defaultPoolEntryOptions } from './mcp-pool-entry.js';
import { removeMCPServerStatus } from './mcp-status.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';

const tokens = vi.hoisted(() => ({
  credentials: null as unknown,
  valid: null as string | null,
  failure: undefined as 'transient' | 'revoked' | undefined,
}));
vi.mock('../mcp/oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(() => ({
    getCredentials: async () => tokens.credentials,
    isTokenExpired: () =>
      tokens.failure === 'transient' && tokens.valid === null,
  })),
}));
vi.mock('../mcp/oauth-provider.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  MCPOAuthProvider: vi.fn(() => ({
    getValidToken: async (
      _name: string,
      _config: unknown,
      options?: { onRefreshFailure?: (kind: string) => void },
    ) => {
      if (tokens.failure) options?.onRefreshFailure?.(tokens.failure);
      return tokens.valid;
    },
  })),
}));

const DELAY = 20;
/** Longer than any test takes. */
const NEVER = 60_000;
const LISTS: Record<string, object> = {
  'tools/list': { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] },
  'prompts/list': { prompts: [] },
  'resources/list': { resources: [{ uri: 'x://y', name: 'y' }] },
};
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  removeMCPServerStatus('srv');
  Object.assign(tokens, { credentials: null, valid: null, failure: undefined });
  vi.restoreAllMocks();
});

type Refusal = number | { status: number; headers: Record<string, string> };

/** An MCP server on the 2025 or the 2026-07-28 protocol. */
async function serve(era: '2025' | '2026') {
  const state = {
    /** Connections that were opened. */
    opened: 0,
    requests: [] as string[],
    capabilities: { tools: {}, resources: {} } as Record<string, object>,
    list: (method: string, _cursor?: string) => LISTS[method],
    /** Override the response to a POSTed MCP method or the HEAD probe. */
    refuse: (
      _method: string,
      _authorization?: string,
      _cursor?: string,
    ): Refusal | undefined => undefined,
  };
  const reply = (response: ServerResponse, id: unknown, body: object) =>
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
  const server: Server = createServer(async (request, response) => {
    const authorization = request.headers.authorization;
    if (request.method === 'HEAD') {
      const refusal = state.refuse('HEAD', authorization);
      const status = typeof refusal === 'number' ? refusal : refusal?.status;
      response.writeHead(status ?? 405).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(request.method === 'DELETE' ? 200 : 405).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body) as {
      id?: number;
      method: string;
      params?: { cursor?: string };
    };
    state.requests.push(method);
    const first = era === '2025' ? 'initialize' : 'server/discover';
    if (method === first) state.opened += 1;
    const refusal = state.refuse(method, authorization, params?.cursor);
    if (refusal !== undefined) {
      const { status, headers } =
        typeof refusal === 'number'
          ? { status: refusal, headers: {} }
          : refusal;
      response
        .writeHead(status, headers)
        .end(`${status} ${STATUS_CODES[status]}`);
    } else if (id === undefined) response.writeHead(202).end();
    else if (method === first) {
      reply(response, id, {
        result:
          era === '2025'
            ? {
                protocolVersion: '2025-06-18',
                capabilities: state.capabilities,
                serverInfo: { name: 'test', version: '1' },
              }
            : {
                resultType: 'complete',
                supportedVersions: ['2026-07-28'],
                capabilities: state.capabilities,
                ttlMs: 0,
                cacheScope: 'private',
              },
      });
    } else if (LISTS[method]) {
      reply(response, id, {
        result: {
          ...state.list(method, params?.cursor),
          ...(era === '2026' && {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
          }),
        },
      });
    } else {
      reply(response, id, {
        error: { code: -32601, message: 'Method not found' },
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as AddressInfo;
  return { state, url: `http://127.0.0.1:${port}/mcp` };
}

function session(
  server: Partial<MCPServerConfig>,
  delayMs = DELAY,
  name = 'srv',
) {
  const pool = new McpTransportPool(
    { isTrustedFolder: () => true } as unknown as Config,
    {
      workspaceContext: {
        getDirectories: () => [],
        onDirectoriesChanged: () => () => {},
      } as unknown as WorkspaceContext,
      debugMode: false,
      entryOptions: (transport) => ({
        ...defaultPoolEntryOptions(transport),
        reconnectStrategy: { kind: 'fixed', delayMs },
      }),
    },
  );
  cleanups.push(() => pool.drainAll({ force: true }));
  return openSession(server, pool, 's', name);
}

function openSession(
  server: Partial<MCPServerConfig>,
  pool: McpTransportPool,
  sessionId: string,
  name = 'srv',
) {
  const config = makeFakeConfig({
    mcpServers: { [name]: server as MCPServerConfig },
    sessionId,
  });
  config.setMcpTransportPool(pool);
  const registry = new ToolRegistry(config, undefined, vi.fn());
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
  const resources = new ResourceRegistry();
  vi.spyOn(config, 'getResourceRegistry').mockReturnValue(resources);
  const manager = registry.getMcpClientManager();
  cleanups.push(() => manager.stop());
  return {
    pool,
    connect: () => manager.discoverAllMcpToolsIncremental(config),
    readResource: () => registry.readMcpResource(name, 'x://y'),
    status: () => manager.getServerStatus(name),
    tools: () => registry.getAllTools().map((tool) => tool.name),
    resources: () =>
      resources.getResourcesByServer(name).map((resource) => resource.name),
    /** Ends the connection as a lost network does. */
    lose: async () => {
      const [entry] = (
        pool as unknown as { entries: Map<string, { client: unknown }> }
      ).entries.values();
      const connection = (entry!.client as McpClient).getDirectClient();
      connection.onerror?.(new Error('ECONNRESET'));
      // A 2026-07-28 connection ends when its transport closes.
      await connection.close();
    },
  };
}

const attempts = () => new Promise((resolve) => setTimeout(resolve, 8 * DELAY));
const CONNECTED = MCPServerStatus.CONNECTED;

describe.each(['2025', '2026'] as const)('a %s HTTP server', (era) => {
  const configOf = (url: string) =>
    ({
      httpUrl: url,
      ...(era === '2026' && { versionNegotiation: 'auto' }),
    }) as MCPServerConfig;

  it('retries a temporary error with a valid login, whatever a request without it gets', async () => {
    const { state, url } = await serve(era);
    Object.assign(tokens, {
      credentials: { mcpServerUrl: url, token: { accessToken: 't' } },
      valid: 't',
    });
    const refuse = vi.fn((method: string, authorization?: string) =>
      method === 'HEAD' || authorization !== 'Bearer t' ? 401 : 503,
    );
    state.refuse = refuse;
    const s = session({ ...configOf(url), oauth: { enabled: true } });
    await s.connect();

    expect(refuse).toHaveBeenCalledWith(
      era === '2025' ? 'initialize' : 'server/discover',
      'Bearer t',
      undefined,
    );
    expect(refuse).not.toHaveBeenCalledWith('HEAD', undefined);
    state.refuse = (method, authorization) =>
      method === 'HEAD' || authorization !== 'Bearer t' ? 401 : undefined;

    await vi.waitFor(() => expect(s.tools()).toEqual(['mcp__srv__ping']));
  });

  it.each([
    ['on a live entry', 401, false],
    ['on a live entry', 403, false],
    ['during backoff', 401, true],
    ['during backoff', 403, true],
  ] as const)(
    'stops automatic attempts after Reconnect %s receives %s',
    async (_, status, lost) => {
      const { state, url } = await serve(era);
      const s = session(configOf(url), 100);
      await s.connect();
      if (lost) await s.lose();

      state.refuse = (method) => (method === 'HEAD' ? undefined : status);
      if (lost) await s.connect();
      else {
        await expect(s.pool.restartByName('srv')).resolves.toMatchObject([
          { restarted: false },
        ]);
      }
      expect(s.tools()).toEqual([]);
      expect(state.opened).toBe(2);

      state.refuse = () => undefined;
      await attempts();
      expect(state.opened).toBe(2);
      expect(s.tools()).toEqual([]);

      await s.connect();
      expect(s.tools()).toEqual(['mcp__srv__ping']);
    },
  );

  it.each([401, 403])(
    'keeps another session waiting when a live resource read returns %s',
    async (status) => {
      const { state, url } = await serve(era);
      const config = configOf(url);
      const live = session(config, 600);
      const waiting = openSession(config, live.pool, 'waiting');
      await live.connect();

      const first = era === '2025' ? 'initialize' : 'server/discover';
      state.refuse = (method) => {
        if (method === first && state.opened === 2) return 503;
        if (method === 'resources/read') return status;
        return undefined;
      };
      const reconnects = vi.spyOn(live.pool, 'reconnectLater');
      await waiting.connect();
      const pending = reconnects.mock.results[0]?.value;
      expect(pending?.waiting).toBe(true);
      expect(waiting.tools()).toEqual([]);

      await expect(live.readResource()).rejects.toThrow();

      expect(pending?.waiting).toBe(true);
      await vi.waitFor(() => {
        expect(live.tools()).toEqual(['mcp__srv__ping']);
        expect(waiting.tools()).toEqual(['mcp__srv__ping']);
      }, 5000);
      expect(
        state.requests.filter((method) => method === 'resources/read'),
      ).toHaveLength(1);
    },
  );

  it.each<[string, string, Refusal]>([
    ['any request with a 401', '*', 401],
    ['any request with a 403', '*', 403],
    ['every list with a 403', 'list', 403],
    [
      'every list for want of a scope',
      'list',
      {
        status: 403,
        headers: {
          'www-authenticate': 'Bearer error="insufficient_scope", scope="read"',
        },
      },
    ],
  ])('that refuses %s is tried once more', async (_, method, refusal) => {
    const { state, url } = await serve(era);
    const s = session(configOf(url));
    await s.connect();
    expect(s.tools()).toEqual(['mcp__srv__ping']);

    state.refuse = (asked) =>
      method === '*' || asked.endsWith('/list') ? refusal : undefined;
    state.requests.length = 0;
    await s.lose();
    await vi.waitFor(() => expect(state.requests).not.toEqual([]), 5000);
    await attempts();
    const asked = state.requests.length;
    await attempts();

    expect(state.requests).toHaveLength(asked);
    expect(s.tools()).toEqual([]);
  });

  it('that answers 503 for a while is connected afterwards', async () => {
    const { state, url } = await serve(era);
    const s = session(configOf(url));
    await s.connect();

    state.refuse = () => 503;
    await s.lose();
    await attempts();
    expect(s.tools()).toEqual([]);
    state.refuse = () => undefined;

    await vi.waitFor(() => expect(s.tools()).toEqual(['mcp__srv__ping']), 5000);
    expect(s.status()).toBe(CONNECTED);
  });

  it.each([
    ['prompts', 401],
    ['prompts', 403],
    ['resources', 401],
    ['resources', 403],
  ] as const)(
    'stops retrying after a later %s page returns %s and the catalog is empty',
    async (catalog, status) => {
      const { state, url } = await serve(era);
      const s = session(configOf(url));
      await s.connect();
      expect(s.tools()).toEqual(['mcp__srv__ping']);

      // When the server leaves the capability out, both protocols use raw
      // requests and follow the cursor themselves.
      state.capabilities = { tools: {} };
      const method = `${catalog}/list`;
      const cursor = 'second-page';
      state.list = (asked) => ({
        [asked.replace('/list', '')]: [],
        ...(asked === method && { nextCursor: cursor }),
      });
      let refused = 0;
      state.refuse = (asked, _authorization, requestedCursor) => {
        if (asked !== method || requestedCursor !== cursor) return undefined;
        refused += 1;
        return status;
      };

      const initial = state.opened;
      await s.lose();
      await vi.waitFor(() => expect(refused).toBeGreaterThan(0), 5000);
      await attempts();
      expect(refused).toBe(1);
      expect(state.opened).toBe(initial + 1);
      expect(s.tools()).toEqual([]);

      const pagedList = state.list;
      state.list = (asked) =>
        asked === method ? pagedList(asked) : LISTS[asked];
      await s.connect();
      expect(refused).toBe(2);
      expect(s.tools()).toEqual(['mcp__srv__ping']);
    },
  );

  it.each([
    ['first', 401],
    ['first', 403],
    ['later', 401],
    ['later', 403],
  ] as const)(
    'retries the %s page after a refresh outage when an anonymous request would return %s',
    async (page, status) => {
      const { state, url } = await serve(era);
      Object.assign(tokens, {
        credentials: { mcpServerUrl: url, token: { accessToken: 'old' } },
        valid: 'old',
      });
      const expireToken = () =>
        Object.assign(tokens, { valid: null, failure: 'transient' });
      const discover = McpClient.prototype.discoverAndReturn;
      const discovery = vi
        .spyOn(McpClient.prototype, 'discoverAndReturn')
        .mockImplementation(function (this: McpClient, ...args) {
          if (page === 'first' && tokens.valid === 'old') expireToken();
          return discover.apply(this, args);
        });
      const cursor = page === 'later' ? 'second-page' : undefined;
      state.list = (asked, requestedCursor) => {
        if (asked !== 'prompts/list')
          return { [asked.replace('/list', '')]: [] };
        if (cursor && requestedCursor === undefined) {
          if (tokens.valid === 'old') expireToken();
          return { prompts: [], nextCursor: cursor };
        }
        return { prompts: [{ name: 'ready' }] };
      };
      const refuse = vi.fn(
        (asked: string, authorization?: string, requestedCursor?: string) =>
          asked === 'prompts/list' &&
          requestedCursor === cursor &&
          authorization !== 'Bearer t'
            ? status
            : undefined,
      );
      state.refuse = refuse;

      const s = session(configOf(url));
      await s.connect();
      expect(refuse).not.toHaveBeenCalledWith(
        'prompts/list',
        undefined,
        cursor,
      );
      if (cursor) {
        expect(refuse).toHaveBeenCalledWith(
          'prompts/list',
          'Bearer old',
          undefined,
        );
      }
      expect(s.status()).toBe(MCPServerStatus.DISCONNECTED);
      await expect(discovery.mock.results[0]?.value).rejects.toMatchObject({
        name: 'McpOAuthRefreshUnavailableError',
      });

      Object.assign(tokens, { valid: 't', failure: undefined });
      await vi.waitFor(() => expect(s.status()).toBe(CONNECTED), 5000);
      expect(refuse).toHaveBeenCalledWith('prompts/list', 'Bearer t', cursor);
    },
  );

  it.each([
    ['resources', ['mcp__srv__ping'], []],
    ['tools', [], ['y']],
  ])(
    'that refuses only its %s keeps the rest, also when it reconnects',
    async (refused, tools, resources) => {
      const { state, url } = await serve(era);
      state.refuse = (method) =>
        method === `${refused}/list` ? 403 : undefined;
      const s = session(configOf(url));
      await s.connect();
      const offers = () => [s.status(), s.tools(), s.resources()];
      expect(offers()).toEqual([CONNECTED, tools, resources]);

      await s.lose();
      expect([s.tools(), s.resources()]).toEqual([[], []]);
      await vi.waitFor(
        () => expect(offers()).toEqual([CONNECTED, tools, resources]),
        5000,
      );
      expect(state.opened).toBe(2);
    },
  );

  it('that fails one request during a restart by hand keeps its tools', async () => {
    const { state, url } = await serve(era);
    const s = session(configOf(url));
    await s.connect();

    let failures = 1;
    state.refuse = (method) =>
      method === 'tools/list' && failures-- > 0 ? 503 : undefined;
    const [result] = await s.pool.restartByName('srv');

    expect(result).toMatchObject({ restarted: true });
    expect(s.tools()).toEqual(['mcp__srv__ping']);
  });
});

describe('a server with a stored login', () => {
  it('for another address is not tried again', async () => {
    const { state, url } = await serve('2025');
    const token = { accessToken: 't' };
    const login = { credentials: { mcpServerUrl: url, token }, valid: 't' };
    Object.assign(tokens, login);
    const s = session({ httpUrl: url, oauth: { enabled: true } });
    await s.connect();
    expect(s.tools()).toEqual(['mcp__srv__ping']);

    tokens.credentials = { mcpServerUrl: 'http://elsewhere.test/mcp', token };
    await s.lose();
    await attempts();
    expect(state.opened).toBe(1);

    Object.assign(tokens, login);
    await attempts();
    expect(s.tools()).toEqual([]);
  });

  it.each([
    ['transient', true],
    ['revoked', false],
  ] as const)(
    'whose token cannot be refreshed (%s) is tried again: %s',
    async (failure, again) => {
      const { state, url } = await serve('2025');
      for (const oauth of [{ enabled: true }, undefined]) {
        Object.assign(tokens, {
          credentials: { mcpServerUrl: url, token: { accessToken: 't' } },
          valid: null,
          failure: undefined,
        });
        state.refuse = () => undefined;
        const s = session({ httpUrl: url, ...(oauth && { oauth }) });
        if (oauth) tokens.valid = 't';
        await s.connect();
        expect(s.tools()).toEqual(['mcp__srv__ping']);

        Object.assign(tokens, { valid: null, failure });
        state.refuse = () => 401;
        await s.lose();
        await attempts();
        expect(s.tools()).toEqual([]);

        Object.assign(tokens, { valid: 't', failure: undefined });
        state.refuse = () => undefined;
        if (again) {
          await vi.waitFor(
            () => expect(s.tools()).toEqual(['mcp__srv__ping']),
            5000,
          );
        }
        await attempts();
        expect(s.tools()).toEqual(again ? ['mcp__srv__ping'] : []);
      }
    },
  );

  // The need for a login is kept by server name, and an earlier test's probe
  // can still report one: these servers have names of their own. Another
  // attempt would start over, so none follows.
  it.each([
    ['the sign-in service is down', { valid: null, failure: 'transient' }, 401],
    ['the server is down', { valid: 't', failure: undefined }, 503],
  ] as const)(
    'does not ask for a login that is intact while %s',
    async (name, login, status) => {
      const { state, url } = await serve('2025');
      Object.assign(tokens, {
        credentials: { mcpServerUrl: url, token: { accessToken: 't' } },
        ...login,
      });
      // Without a token the server always asks for one.
      state.refuse = (_method, authorization) =>
        authorization === 'Bearer t' ? status : 401;
      for (const oauth of [{ enabled: true }, undefined]) {
        const s = session(
          { httpUrl: url, ...(oauth && { oauth }) },
          NEVER,
          name,
        );
        await s.connect();

        expect(s.status()).toBe(MCPServerStatus.DISCONNECTED);
        expect(mcpServerRequiresOAuth.get(name)).toBeUndefined();
        await s.pool.drainAll({ force: true });
      }
    },
  );

  it.each([
    ['was revoked', { accessToken: 't' }, 'revoked'],
    ['never happened', undefined, undefined],
  ] as const)('asks for a login that %s', async (name, token, failure) => {
    const { state, url } = await serve('2025');
    Object.assign(tokens, {
      credentials: token ? { mcpServerUrl: url, token } : null,
      valid: null,
      failure,
    });
    state.refuse = () => 401;
    for (const oauth of [{ enabled: true }, undefined]) {
      mcpServerRequiresOAuth.delete(name);
      const s = session({ httpUrl: url, ...(oauth && { oauth }) }, NEVER, name);
      await s.connect();

      expect(mcpServerRequiresOAuth.get(name)).toBe(true);
      await s.pool.drainAll({ force: true });
    }
  });

  it('that starts to refuse even a renewed login while it is connected asks for a new one', async () => {
    const name = 'refuses later';
    const { state, url } = await serve('2025');
    Object.assign(tokens, {
      credentials: { mcpServerUrl: url, token: { accessToken: 't' } },
      valid: 't',
    });
    const s = session({ httpUrl: url }, NEVER, name);
    await s.connect();
    expect(s.status()).toBe(CONNECTED);
    expect(mcpServerRequiresOAuth.get(name)).toBeUndefined();

    tokens.valid = 'renewed';
    state.refuse = () => 401;
    await expect(s.readResource()).rejects.toThrow();
    expect(mcpServerRequiresOAuth.get(name)).toBe(true);
  });

  it('whose token cannot be refreshed when a session starts is connected later', async () => {
    const { state, url } = await serve('2025');
    Object.assign(tokens, {
      credentials: { mcpServerUrl: url, token: { accessToken: 't' } },
      valid: null,
      failure: 'transient',
    });
    state.refuse = () => 401;
    const s = session({ httpUrl: url });
    await s.connect();
    expect(state.requests).toEqual([]);
    expect(s.status()).toBe(MCPServerStatus.DISCONNECTED);
    await attempts();
    expect(s.tools()).toEqual([]);

    Object.assign(tokens, { valid: 't', failure: undefined });
    state.refuse = () => undefined;
    await vi.waitFor(() => expect(s.tools()).toEqual(['mcp__srv__ping']), 5000);
  });
});

/**
 * A process on the 2025 protocol that also writes a line which is no message
 * while it is asked for its lists. The one that finds the marker file sends
 * its tools and exits while the other lists are still open. A file that says
 * "refuses" makes it refuse its resources before that.
 */
const STDIO_SERVER = `
  import { existsSync, readFileSync, unlinkSync } from 'node:fs';
  import { createInterface } from 'node:readline';
  const lists = ${JSON.stringify(LISTS)};
  const marker = process.argv[1];
  const exits = existsSync(marker);
  const refuses = exits && readFileSync(marker, 'utf8') === 'refuses';
  if (exits) unlinkSync(marker);
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    if (refuses && method === 'resources/list') {
      const error = { code: 403, message: 'Forbidden' };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error }) + '\\n');
      continue;
    }
    if (exits && method !== 'initialize' && method !== 'tools/list') continue;
    const result = method === 'initialize'
      ? {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'test', version: '1' },
        }
      : lists[method];
    if (method === 'tools/list') process.stdout.write('{"listing":"tools"}\\n');
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n',
      () => {
        if (exits && method === 'tools/list') setTimeout(() => process.exit(0), 50);
      },
    );
  }
`;

describe('a local server on the 2025 protocol', () => {
  it.each([
    ['exits', ''],
    ['refuses one list and exits', 'refuses'],
  ])(
    'is started again when it is killed, and when it %s while it lists',
    async (_, how) => {
      const dir = await mkdtemp(join(tmpdir(), 'mcp-reconnect-'));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const marker = join(dir, 'exits');
      const s = session({
        command: process.execPath,
        args: ['--input-type=module', '--eval', STDIO_SERVER, marker],
      });
      await s.connect();
      expect(s.tools()).toEqual(['mcp__srv__ping']);
      const pid = () => {
        const [entry] = (
          s.pool as unknown as {
            entries: Map<string, { client: { getTransportPid(): number } }>;
          }
        ).entries.values();
        return entry?.client.getTransportPid();
      };
      const first = pid()!;

      await writeFile(marker, how);
      process.kill(first);
      await vi.waitFor(() => expect(s.tools()).toEqual([]), 5000);
      await vi.waitFor(
        () => expect(s.tools()).toEqual(['mcp__srv__ping']),
        9000,
      );

      expect(s.status()).toBe(CONNECTED);
      expect(pid()).not.toBe(first);
      expect(() => process.kill(pid()!, 0)).not.toThrow();
    },
    20_000,
  );
});
