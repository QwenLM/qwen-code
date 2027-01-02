/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  attemptAutomaticMcpOAuth,
  createTransport,
  McpClient,
  mcpServerRequiresOAuth,
  probeMcpServerForOAuth,
} from './mcp-client.js';
import type { ToolRegistry } from './tool-registry.js';

const login = vi.hoisted(() => ({
  mcpServerUrl: '',
  saved: true,
  token: null as string | null,
  expired: false,
  failure: undefined as 'transient' | 'revoked' | undefined,
  beforeRefresh: undefined as (() => Promise<void>) | undefined,
  forcedRefresh: undefined as (() => Promise<string | null>) | undefined,
  started: 0,
}));
vi.mock('../mcp/oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(() => ({
    getCredentials: async () =>
      login.saved
        ? {
            mcpServerUrl: login.mcpServerUrl,
            token: { accessToken: 'stored' },
          }
        : null,
    isTokenExpired: () => login.expired,
  })),
}));
vi.mock('../mcp/oauth-provider.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  MCPOAuthProvider: vi.fn(() => ({
    getValidToken: async (
      _name: string,
      _config: unknown,
      options?: {
        onRefreshFailure?: (kind: string) => void;
        forceRefreshIfTokenMatches?: string;
      },
    ) => {
      if (options?.forceRefreshIfTokenMatches && login.forcedRefresh) {
        const token = await login.forcedRefresh();
        if (!token) options.onRefreshFailure?.('transient');
        return token;
      }
      const { beforeRefresh, failure, token } = login;
      await beforeRefresh?.();
      if (failure === 'revoked') login.saved = false;
      if (failure) options?.onRefreshFailure?.(failure);
      return token;
    },
    authenticate: async () => {
      login.started += 1;
    },
  })),
}));

/** Answers `status` to a request with the stored login, 401 to all others. */
let status: number;
let unauthenticatedStatus: number;
let server: Server;
const requests = vi.fn();

beforeEach(async () => {
  requests.mockClear();
  unauthenticatedStatus = 401;
  server = createServer((request, response) => {
    const authorization =
      request.headers.authorization ?? request.headers['x-api-key'];
    requests(request.method, authorization);
    const signedIn =
      authorization === 'Bearer stored' ||
      authorization === 'Bearer configured' ||
      authorization === 'configured-key';
    response
      .writeHead(
        signedIn
          ? status
          : request.method === 'HEAD'
            ? 401
            : unauthenticatedStatus,
      )
      .end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  Object.assign(login, {
    mcpServerUrl: `http://127.0.0.1:${port}/mcp`,
    saved: true,
    token: null,
    expired: false,
    failure: undefined,
    beforeRefresh: undefined,
    forcedRefresh: undefined,
    started: 0,
  });
  vi.spyOn(OAuthUtils, 'discoverOAuthConfig').mockResolvedValue({
    authorizationUrl: 'https://auth.test/authorize',
    tokenUrl: 'https://auth.test/token',
  });
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
});

function makeClient(name: string, config: MCPServerConfig, pooled = false) {
  return new McpClient(
    name,
    config,
    { registerTool: vi.fn() } as unknown as ToolRegistry,
    { registerPrompt: vi.fn() } as unknown as PromptRegistry,
    {
      getDirectories: () => [],
      onDirectoriesChanged: () => () => {},
    } as unknown as WorkspaceContext,
    false,
    undefined,
    undefined,
    pooled,
  );
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.each([
  ['HTTP', 'httpUrl', true],
  ['HTTP, without login settings', 'httpUrl', false],
  ['SSE', 'url', true],
  ['SSE, without login settings', 'url', false],
] as const)('a stored login (%s)', (transport, key, configured) => {
  /** Connects as the terminal does, which signs in when that is needed. */
  async function connect(name: string) {
    const config = {
      [key]: login.mcpServerUrl,
      ...(configured && { oauth: { enabled: true } }),
    } as MCPServerConfig;
    const client = makeClient(name, config);
    const error = await client.connect().catch((e: Error) => e);
    await probeMcpServerForOAuth(name, config);
    const needed = mcpServerRequiresOAuth.get(name) === true;
    // Only streamable HTTP or explicit settings start a login by themselves.
    await attemptAutomaticMcpOAuth(name, config, true);
    return { error, needed, started: login.started };
  }

  it('is not asked for again while the server is down', async () => {
    login.token = 'stored';
    status = 503;
    const result = await connect(`down ${transport}`);
    expect(result).toMatchObject({ needed: false, started: 0 });
  });

  it('is not asked for again while it cannot be renewed', async () => {
    login.failure = 'transient';
    const result = await connect(`unavailable ${transport} 401`);
    expect(result).toMatchObject({
      error: { name: 'McpOAuthRefreshUnavailableError' },
      needed: false,
      started: 0,
    });
    expect(requests).not.toHaveBeenCalled();
  });

  it('leaves the server retryable if renewal starts after transport creation', async () => {
    login.token = 'stored';
    login.beforeRefresh = async () => {
      login.beforeRefresh = undefined;
      login.token = null;
      login.failure = 'transient';
    };
    const result = await connect(`transport renewal ${transport} 401`);
    expect(result).toMatchObject({ needed: false, started: 0 });
    expect(result.error).toHaveProperty(
      'message',
      expect.stringMatching(/temporarily unavailable/i),
    );
    expect(requests).not.toHaveBeenCalled();
  });

  it.each([
    ['was revoked', 'revoked', null, 401],
    ['is refused', undefined, 'stored', 401],
    ['does not give access', undefined, 'stored', 403],
  ] as const)(
    'is asked for again when it %s',
    async (how, failure, token, answer) => {
      Object.assign(login, { failure, token });
      status = answer;
      const { needed } = await connect(`${how} ${transport}`);
      expect(needed).toBe(true);
    },
  );
});

describe.each(['httpUrl', 'url'] as const)('reactive renewal (%s)', (key) => {
  it('keeps a newer login requirement when a 401-triggered refresh fails temporarily', async () => {
    const config = { [key]: login.mcpServerUrl } as MCPServerConfig;
    const name = `reactive overlap ${key}`;
    const refreshing = deferred();
    const finishRefresh = deferred();
    status = 401;
    login.token = 'stored';
    login.forcedRefresh = async () => {
      refreshing.resolve();
      await finishRefresh.promise;
      return null;
    };
    const older = makeClient(name, config, true)
      .connect()
      .catch((error: unknown) => error);
    await refreshing.promise;
    try {
      expect(mcpServerRequiresOAuth.has(name)).toBe(false);
      login.saved = false;
      await expect(makeClient(name, config, true).connect()).rejects.toThrow();
      expect(mcpServerRequiresOAuth.get(name)).toBe(true);
    } finally {
      finishRefresh.resolve();
      await older;
    }
    expect(await older).toMatchObject({
      name: 'McpOAuthRefreshUnavailableError',
    });
    expect(mcpServerRequiresOAuth.get(name)).toBe(true);
  });

  it('marks authentication required if the server also rejects the renewed token', async () => {
    const config = { [key]: login.mcpServerUrl } as MCPServerConfig;
    const name = `rejected renewal ${key}`;
    status = 401;
    login.token = 'stored';
    login.forcedRefresh = async () => (login.token = 'renewed');
    await expect(makeClient(name, config).connect()).rejects.toMatchObject({
      status: 401,
    });
    expect(requests).toHaveBeenCalledWith(expect.any(String), 'Bearer renewed');
    expect(mcpServerRequiresOAuth.get(name)).toBe(true);
  });
});

it.each([
  ['Authorization', 'Bearer configured'],
  ['X-Api-Key', 'configured-key'],
])('can still use %s when automatic renewal is down', async (header, value) => {
  login.failure = 'transient';
  status = 503;
  const client = makeClient('configured header', {
    httpUrl: login.mcpServerUrl,
    headers: { [header]: value },
  } as MCPServerConfig);
  await expect(client.connect()).rejects.toMatchObject({ status: 503 });
  expect(requests).toHaveBeenCalledWith('POST', value);
});

it.each([
  ['httpUrl', 401, 'POST', 'legacy'],
  ['httpUrl', 403, 'POST', 'legacy'],
  ['url', 403, 'GET', 'legacy'],
  ['httpUrl', 401, 'POST', 'auto'],
] as const)(
  'keeps a stored login retryable when %s gets %s (%s with %s negotiation)',
  async (transport, refusal, method, versionNegotiation) => {
    login.failure = 'transient';
    unauthenticatedStatus = refusal;
    const name = `configured metadata ${transport} ${refusal} ${versionNegotiation}`;
    const config = {
      [transport]: login.mcpServerUrl,
      headers: { 'X-Trace-Id': 'mcp-discovery' },
      versionNegotiation,
    } as MCPServerConfig;
    await expect(makeClient(name, config).connect()).rejects.toMatchObject({
      name: 'McpOAuthRefreshUnavailableError',
    });
    expect(requests.mock.calls).toEqual([[method, undefined]]);
    await expect(probeMcpServerForOAuth(name, config)).resolves.toBe(false);
    expect(mcpServerRequiresOAuth.has(name)).toBe(false);
  },
);

it.each([
  ['httpUrl', 'POST'],
  ['url', 'GET'],
] as const)(
  'keeps a configured-header refusal retryable after an OAuth retry on %s',
  async (transport, method) => {
    login.token = 'stored';
    status = 401;
    unauthenticatedStatus = 403;
    login.forcedRefresh = async () => {
      // The renewed token is already in the renewal window. The next token
      // read hits the outage before the SDK sends its one authentication retry.
      login.token = null;
      login.failure = 'transient';
      return 'short-lived-token';
    };
    const name = `configured metadata after OAuth retry ${transport}`;
    const config = {
      [transport]: login.mcpServerUrl,
      headers: { 'X-Trace-Id': 'mcp-discovery' },
    } as MCPServerConfig;
    await expect(makeClient(name, config).connect()).rejects.toMatchObject({
      name: 'McpOAuthRefreshUnavailableError',
    });
    await expect(probeMcpServerForOAuth(name, config)).resolves.toBe(false);
    expect(requests.mock.calls).toEqual([
      [method, 'Bearer stored'],
      [method, undefined],
    ]);
    expect(mcpServerRequiresOAuth.has(name)).toBe(false);
  },
);

it.each([false, true])(
  'sends the configured API key when runtime renewal fails (explicit OAuth: %s)',
  async (explicitOAuth) => {
    login.token = 'stored';
    status = 202;
    const transport = await createTransport(
      'runtime configured header',
      {
        httpUrl: login.mcpServerUrl,
        headers: { 'X-Api-Key': 'configured-key' },
        ...(explicitOAuth ? { oauth: { enabled: true } } : {}),
      },
      false,
    );
    await transport.start();
    const send = (id: number) =>
      transport.send({ jsonrpc: '2.0', id, method: 'tools/list' });
    try {
      await send(1);
      login.expired = true;
      login.token = null;
      login.failure = 'transient';
      await send(2);
      expect(requests.mock.calls).toEqual([
        ['POST', 'Bearer stored'],
        ['POST', 'configured-key'],
      ]);

      status = 403;
      await expect(send(3)).rejects.toMatchObject({
        name: 'McpOAuthRefreshUnavailableError',
      });
    } finally {
      await transport.close();
    }
  },
);

it('preserves the login requirement set by another session during a failed refresh', async () => {
  const config = { httpUrl: login.mcpServerUrl } as MCPServerConfig;
  const name = 'overlapping login';
  const refreshing = deferred();
  const finishRefresh = deferred();
  login.failure = 'transient';
  login.beforeRefresh = () => {
    refreshing.resolve();
    return finishRefresh.promise;
  };
  const older = makeClient(name, config, true)
    .connect()
    .catch((error: unknown) => error);
  await refreshing.promise;
  try {
    login.beforeRefresh = undefined;
    login.failure = 'revoked';
    await expect(
      makeClient(name, config, true).connect(),
    ).rejects.toMatchObject({
      status: 401,
    });
    expect(login.saved).toBe(false);
    expect(mcpServerRequiresOAuth.get(name)).toBe(true);
  } finally {
    finishRefresh.resolve();
    await older;
  }
  expect(await older).toMatchObject({
    name: 'McpOAuthRefreshUnavailableError',
  });
  expect(mcpServerRequiresOAuth.get(name)).toBe(true);
  expect(requests.mock.calls).toEqual([['POST', undefined]]);
});
