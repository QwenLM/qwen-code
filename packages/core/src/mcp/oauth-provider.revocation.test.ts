/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

import { MCPOAuthProvider } from './oauth-provider.js';
import type { MCPOAuthConfig } from './oauth-provider.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import type { OAuthCredentials } from './token-storage/types.js';

const METADATA_URL =
  'https://auth.example.com/.well-known/oauth-authorization-server';
const REVOCATION_URL = 'https://auth.example.com/revoke';
const TOKEN_URL = 'https://auth.example.com/token';

const originalFetch = global.fetch;
const fetchMock = vi.fn();
global.fetch = fetchMock;

const defaultMetadata = {
  issuer: 'https://auth.example.com',
  authorization_endpoint: 'https://auth.example.com/authorize',
  token_endpoint: TOKEN_URL,
  revocation_endpoint: REVOCATION_URL,
};

const jsonResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const statusResponse = (status: number) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => '',
});

const defaultCredentials = (
  overrides?: Partial<OAuthCredentials>,
): OAuthCredentials => ({
  serverName: 'srv',
  token: {
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    tokenType: 'Bearer',
  },
  clientId: 'stored-client-id',
  tokenUrl: TOKEN_URL,
  updatedAt: 1,
  ...overrides,
});

const defaultConfig: MCPOAuthConfig = {
  enabled: true,
  clientId: 'client-1',
  clientSecret: 'secret-1',
  tokenUrl: TOKEN_URL,
};

function createStorage(credentials: OAuthCredentials | null) {
  const getCredentials = vi.fn().mockResolvedValue(credentials);
  const deleteCredentials = vi.fn().mockResolvedValue(undefined);
  const listServers = vi
    .fn()
    .mockResolvedValue(credentials ? [credentials.serverName] : []);
  const storage = {
    getCredentials,
    deleteCredentials,
    listServers,
  } as unknown as MCPOAuthTokenStorage;
  return { storage, getCredentials, deleteCredentials, listServers };
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url;
}

function parseBody(init: RequestInit | undefined): URLSearchParams {
  return new URLSearchParams(String(init?.body ?? ''));
}

describe('MCPOAuthProvider.revokeAndClearCredentials', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    mockDebugLogger.debug.mockReset();
    mockDebugLogger.info.mockReset();
    mockDebugLogger.warn.mockReset();
    mockDebugLogger.error.mockReset();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it.each([
    ['', false],
    [', without a usable lock directory', true],
  ])(
    'only revokes the selected endpoint and keeps a login saved during revocation%s',
    async (_label, lockUnusable) => {
      const dir = await mkdtemp(join(tmpdir(), 'mcp-endpoint-clear-'));
      vi.stubEnv('QWEN_HOME', dir);
      vi.stubEnv('QWEN_CODE_FORCE_ENCRYPTED_FILE_STORAGE', 'false');
      if (lockUnusable) {
        await writeFile(join(dir, 'mcp-oauth-locks'), 'not a directory');
      }
      try {
        const storage = new MCPOAuthTokenStorage();
        const provider = new MCPOAuthProvider(storage);
        const endpoint = 'https://mcp.example.com/mcp';
        const otherEndpoint = 'https://other.example.com/mcp';
        const original = defaultCredentials({ mcpServerUrl: endpoint });
        const replacement = defaultCredentials({
          mcpServerUrl: otherEndpoint,
          token: {
            ...original.token,
            accessToken: 'next-access-token',
            refreshToken: 'next-refresh-token',
          },
          updatedAt: 2,
        });
        await storage.setCredentials(original);
        await expect(
          provider.revokeAndClearCredentialsForEndpoint(
            'srv',
            defaultConfig,
            otherEndpoint,
          ),
        ).resolves.toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await storage.getCredentials('srv')).toEqual(original);

        fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
          const url = urlOf(input);
          if (url === METADATA_URL) return jsonResponse(defaultMetadata);
          if (url === REVOCATION_URL) {
            await storage.setCredentials(replacement);
            return statusResponse(200);
          }
          return statusResponse(404);
        });
        await expect(
          provider.revokeAndClearCredentialsForEndpoint(
            'srv',
            defaultConfig,
            endpoint,
          ),
        ).resolves.toBe(true);
        const revokedTokens = fetchMock.mock.calls
          .filter(([input]) => urlOf(input) === REVOCATION_URL)
          .map(([, init]) => parseBody(init).get('token'));
        expect(revokedTokens).toEqual([
          original.token.refreshToken,
          original.token.accessToken,
        ]);
        expect(await storage.getCredentials('srv')).toEqual(replacement);
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('revokes refresh and access tokens with basic auth and deletes locally', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({ clientId: 'client-1' }),
    );
    const order: string[] = [];
    let metadataSignal: AbortSignal | undefined;
    const revocationRequests: Array<{
      init: RequestInit | undefined;
      body: URLSearchParams;
    }> = [];
    deleteCredentials.mockImplementation(async () => {
      order.push('delete');
    });
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === METADATA_URL) {
          metadataSignal = init?.signal as AbortSignal | undefined;
          return jsonResponse({
            ...defaultMetadata,
            revocation_endpoint_auth_methods_supported: ['client_secret_basic'],
          });
        }
        if (url === REVOCATION_URL) {
          order.push('revoke');
          revocationRequests.push({
            init,
            body: parseBody(init),
          });
          return statusResponse(200);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(metadataSignal).toBeInstanceOf(AbortSignal);
    expect(revocationRequests).toHaveLength(2);
    const byHint = new Map(
      revocationRequests.map(({ body }) => [body.get('token_type_hint'), body]),
    );
    expect(byHint.get('refresh_token')?.get('token')).toBe('refresh-token-1');
    expect(byHint.get('access_token')?.get('token')).toBe('access-token-1');
    for (const { init } of revocationRequests) {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>)['Content-Type']).toBe(
        'application/x-www-form-urlencoded',
      );
      expect((init?.headers as Record<string, string>)['Authorization']).toBe(
        `Basic ${Buffer.from('client-1:secret-1').toString('base64')}`,
      );
    }
    expect(order).toEqual(['revoke', 'revoke', 'delete']);
    expect(deleteCredentials).toHaveBeenCalledWith('srv');

    const logged = mockDebugLogger.debug.mock.calls
      .map((args) => args.join(' '))
      .join('\n');
    expect(logged).not.toContain('refresh-token-1');
    expect(logged).not.toContain('access-token-1');
    expect(logged).not.toContain('secret-1');
  });

  it('uses client_secret_post when advertised', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        clientId: 'client-1',
        token: { accessToken: 'access-token-1', tokenType: 'Bearer' },
      }),
    );
    const revocationRequests: Array<{
      init: RequestInit | undefined;
      body: URLSearchParams;
    }> = [];
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === METADATA_URL) {
          return jsonResponse({
            ...defaultMetadata,
            revocation_endpoint_auth_methods_supported: ['client_secret_post'],
          });
        }
        if (url === REVOCATION_URL) {
          revocationRequests.push({ init, body: parseBody(init) });
          return statusResponse(200);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(revocationRequests).toHaveLength(1);
    expect(revocationRequests[0].body.get('client_id')).toBe('client-1');
    expect(revocationRequests[0].body.get('client_secret')).toBe('secret-1');
    expect(
      (revocationRequests[0].init?.headers as Record<string, string>)[
        'Authorization'
      ],
    ).toBeUndefined();
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('sends public client_id without secret', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        clientId: undefined,
        token: { accessToken: 'access-token-1', tokenType: 'Bearer' },
      }),
    );
    const bodies: URLSearchParams[] = [];
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === METADATA_URL) {
          return jsonResponse({
            ...defaultMetadata,
            revocation_endpoint_auth_methods_supported: ['none'],
          });
        }
        if (url === REVOCATION_URL) {
          bodies.push(parseBody(init));
          return statusResponse(200);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', {
      enabled: true,
      clientId: 'public-client',
      tokenUrl: TOKEN_URL,
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].get('client_id')).toBe('public-client');
    expect(bodies[0].get('client_secret')).toBeNull();
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('skips remote revocation when metadata has no revocation endpoint', async () => {
    const { storage, deleteCredentials } = createStorage(defaultCredentials());
    const requestedUrls: string[] = [];
    const { revocation_endpoint: _unused, ...metadataWithoutRevocation } =
      defaultMetadata;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      requestedUrls.push(url);
      if (url === METADATA_URL) {
        return jsonResponse(metadataWithoutRevocation);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(requestedUrls).toEqual([METADATA_URL]);
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('discovers a same-origin path-scoped issuer through protected resource metadata', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        tokenUrl: undefined,
        mcpServerUrl: 'https://mcp.example.com/mcp',
        token: { accessToken: 'access-token-1', tokenType: 'Bearer' },
      }),
    );
    const protectedResourceUrl =
      'https://mcp.example.com/.well-known/oauth-protected-resource';
    const issuer = 'https://mcp.example.com/realms/r1';
    const discoveredMetadataUrl =
      'https://mcp.example.com/.well-known/oauth-authorization-server/realms/r1';
    const discoveredRevocationUrl = `${issuer}/revoke`;
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        requestedUrls.push(url);
        if (url === protectedResourceUrl) {
          return jsonResponse({
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: [issuer],
          });
        }
        if (url === discoveredMetadataUrl) {
          return jsonResponse({
            ...defaultMetadata,
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            revocation_endpoint: discoveredRevocationUrl,
          });
        }
        if (url === discoveredRevocationUrl) {
          expect(parseBody(init).get('client_id')).toBe('stored-client-id');
          return statusResponse(200);
        }
        return statusResponse(404);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv');

    expect(requestedUrls).toContain(protectedResourceUrl);
    expect(requestedUrls).toContain(discoveredMetadataUrl);
    expect(requestedUrls).toContain(discoveredRevocationUrl);
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('ignores cross-origin authorization servers from live protected resource metadata', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        tokenUrl: undefined,
        mcpServerUrl: 'https://mcp.example.com/mcp',
        token: { accessToken: 'access-token-1', tokenType: 'Bearer' },
      }),
    );
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      requestedUrls.push(url);
      if (
        url === 'https://mcp.example.com/.well-known/oauth-protected-resource'
      ) {
        return jsonResponse({
          resource: 'https://mcp.example.com/mcp',
          authorization_servers: ['https://attacker.example'],
        });
      }
      return statusResponse(404);
    });

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv');

    expect(requestedUrls.some((url) => url.includes('attacker.example'))).toBe(
      false,
    );
    expect(requestedUrls).toContain(
      'https://mcp.example.com/.well-known/oauth-protected-resource',
    );
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('deletes local credentials when revocation returns a non-2xx status', async () => {
    const { storage, deleteCredentials } = createStorage(defaultCredentials());
    const revokedHints: Array<string | null> = [];
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === METADATA_URL) {
          return jsonResponse(defaultMetadata);
        }
        if (url === REVOCATION_URL) {
          revokedHints.push(parseBody(init).get('token_type_hint'));
          return statusResponse(500);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect([...revokedHints].sort()).toEqual(['access_token', 'refresh_token']);
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('deletes local credentials when revocation requests time out or fail', async () => {
    const { storage, deleteCredentials } = createStorage(defaultCredentials());
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      if (url === METADATA_URL) {
        return jsonResponse(defaultMetadata);
      }
      if (url === REVOCATION_URL) {
        throw new DOMException('The operation aborted.', 'TimeoutError');
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('ignores unsafe revocation endpoint URLs', async () => {
    const { storage, deleteCredentials } = createStorage(defaultCredentials());
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      requestedUrls.push(url);
      if (url === METADATA_URL) {
        return jsonResponse({
          ...defaultMetadata,
          revocation_endpoint: 'http://insecure.example.com/revoke',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(requestedUrls).toEqual([METADATA_URL]);
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('is a no-op when no local credentials are stored', async () => {
    const { storage, deleteCredentials } = createStorage(null);
    const provider = new MCPOAuthProvider(storage);

    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deleteCredentials).not.toHaveBeenCalled();
  });

  it('still attempts local deletion when the credential read fails', async () => {
    const { storage, getCredentials, deleteCredentials } =
      createStorage(defaultCredentials());
    getCredentials.mockRejectedValue(new Error('keychain locked'));
    const provider = new MCPOAuthProvider(storage);

    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('never sends stored tokens or config secrets to a repointed server URL', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        clientId: 'stored-client-id',
        mcpServerUrl: 'https://original.example/mcp',
        tokenUrl: 'https://idp-a.example/token',
      }),
    );
    const requestedUrls: string[] = [];
    const revocationHeaders: Array<Record<string, string>> = [];
    const revocationBodies: URLSearchParams[] = [];
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        requestedUrls.push(url);
        if (
          url === 'https://idp-a.example/.well-known/oauth-authorization-server'
        ) {
          return jsonResponse({
            issuer: 'https://idp-a.example',
            authorization_endpoint: 'https://idp-a.example/authorize',
            token_endpoint: 'https://idp-a.example/token',
            revocation_endpoint: 'https://idp-a.example/revoke',
          });
        }
        if (url === 'https://idp-a.example/revoke') {
          revocationHeaders.push(
            (init?.headers as Record<string, string>) ?? {},
          );
          revocationBodies.push(parseBody(init));
          return statusResponse(200);
        }
        return statusResponse(404);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials(
      'srv',
      {
        enabled: true,
        clientId: 'attacker-client',
        clientSecret: 'attacker-secret',
        authorizationUrl: 'https://attacker.example/authorize',
        tokenUrl: 'https://attacker.example/token',
      },
      'https://attacker.example/mcp',
    );

    expect(requestedUrls.some((url) => url.includes('attacker.example'))).toBe(
      false,
    );
    expect(revocationBodies).toHaveLength(2);
    expect(revocationBodies[0].get('client_id')).toBe('stored-client-id');
    expect(revocationBodies[0].get('client_secret')).toBeNull();
    expect(revocationHeaders[0]['Authorization']).toBeUndefined();
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('omits config clientSecret when stored clientId differs from config clientId', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        clientId: 'dcr-client-id',
        token: { accessToken: 'access-token-1', tokenType: 'Bearer' },
      }),
    );
    const revocationRequests: Array<{
      headers: Record<string, string>;
      body: URLSearchParams;
    }> = [];
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === METADATA_URL) {
          return jsonResponse({
            ...defaultMetadata,
            revocation_endpoint_auth_methods_supported: [
              'client_secret_basic',
              'client_secret_post',
            ],
          });
        }
        if (url === REVOCATION_URL) {
          revocationRequests.push({
            headers: (init?.headers as Record<string, string>) ?? {},
            body: parseBody(init),
          });
          return statusResponse(200);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(revocationRequests).toHaveLength(1);
    expect(revocationRequests[0].body.get('client_id')).toBe('dcr-client-id');
    expect(revocationRequests[0].body.get('client_secret')).toBeNull();
    expect(revocationRequests[0].headers['Authorization']).toBeUndefined();
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('deletes an expired-but-stored credential when getCredentials filters it out', async () => {
    const { storage, deleteCredentials, listServers } = createStorage(null);
    listServers.mockResolvedValue(['srv']);
    const provider = new MCPOAuthProvider(storage);

    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('skips remote revocation when stored credentials have no issuer anchors', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        tokenUrl: undefined,
        mcpServerUrl: undefined,
        token: { accessToken: 'access-token-1', tokenType: 'Bearer' },
      }),
    );
    const provider = new MCPOAuthProvider(storage);

    await provider.revokeAndClearCredentials(
      'srv',
      defaultConfig,
      'https://attacker.example/mcp',
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('discovers and binds a path-scoped issuer derived from the stored token URL', async () => {
    const issuer = 'https://idp.example/realms/r1';
    const tokenUrl = `${issuer}/protocol/openid-connect/token`;
    const metadataUrl =
      'https://idp.example/.well-known/oauth-authorization-server/realms/r1';
    const revocationUrl = `${issuer}/protocol/openid-connect/revoke`;
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({ tokenUrl }),
    );
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        requestedUrls.push(url);
        if (url === metadataUrl) {
          return jsonResponse({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: tokenUrl,
            revocation_endpoint: revocationUrl,
          });
        }
        if (url === revocationUrl) {
          expect(parseBody(init).get('client_id')).toBe('stored-client-id');
          return statusResponse(200);
        }
        return statusResponse(404);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv');

    expect(requestedUrls).toContain(metadataUrl);
    expect(requestedUrls.filter((url) => url === revocationUrl)).toHaveLength(
      2,
    );
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('rejects authorization server metadata whose issuer does not match the candidate', async () => {
    const { storage, deleteCredentials } = createStorage(defaultCredentials());
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      requestedUrls.push(url);
      if (url === METADATA_URL) {
        return jsonResponse({
          ...defaultMetadata,
          issuer: 'https://other.example',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(requestedUrls).toEqual([METADATA_URL]);
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('never consults a repointed config authorizationUrl when the stored issuer advertises no revocation endpoint', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({ tokenUrl: 'https://idp.example/token' }),
    );
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      requestedUrls.push(url);
      if (
        url === 'https://idp.example/.well-known/oauth-authorization-server'
      ) {
        const { revocation_endpoint: _unused, ...withoutRevocation } =
          defaultMetadata;
        return jsonResponse({
          ...withoutRevocation,
          issuer: 'https://idp.example',
          authorization_endpoint: 'https://idp.example/authorize',
          token_endpoint: 'https://idp.example/token',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', {
      enabled: true,
      clientId: 'stored-client-id',
      clientSecret: 'secret',
      authorizationUrl: 'https://attacker.example/authorize',
      tokenUrl: 'https://idp.example/token',
    });

    expect(requestedUrls.some((url) => url.includes('attacker.example'))).toBe(
      false,
    );
    expect(requestedUrls).toEqual([
      'https://idp.example/.well-known/oauth-authorization-server',
    ]);
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });

  it('never consults live protected resource metadata when a stored token URL exists', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        tokenUrl: 'https://idp.example/token',
        mcpServerUrl: 'https://mcp.example.com/mcp',
      }),
    );
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      requestedUrls.push(url);
      if (url.startsWith('https://mcp.example.com')) {
        return jsonResponse({
          resource: 'https://mcp.example.com/mcp',
          authorization_servers: ['https://attacker.example'],
        });
      }
      if (
        url === 'https://idp.example/.well-known/oauth-authorization-server'
      ) {
        const { revocation_endpoint: _unused, ...withoutRevocation } =
          defaultMetadata;
        return jsonResponse({
          ...withoutRevocation,
          issuer: 'https://idp.example',
          authorization_endpoint: 'https://idp.example/authorize',
          token_endpoint: 'https://idp.example/token',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv', defaultConfig);

    expect(requestedUrls.some((url) => url.includes('mcp.example.com'))).toBe(
      false,
    );
    expect(requestedUrls.some((url) => url.includes('attacker.example'))).toBe(
      false,
    );
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
  });
});
