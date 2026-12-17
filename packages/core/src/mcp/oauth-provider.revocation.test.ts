/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
import type { MCPOAuthTokenStorage } from './oauth-token-storage.js';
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
  const storage = {
    getCredentials,
    deleteCredentials,
  } as unknown as MCPOAuthTokenStorage;
  return { storage, getCredentials, deleteCredentials };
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

  it('revokes refresh then access token with basic auth and deletes locally', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({ clientId: 'client-1' }),
    );
    const order: string[] = [];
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

    expect(revocationRequests).toHaveLength(2);
    expect(revocationRequests[0].body.get('token')).toBe('refresh-token-1');
    expect(revocationRequests[0].body.get('token_type_hint')).toBe(
      'refresh_token',
    );
    expect(revocationRequests[1].body.get('token')).toBe('access-token-1');
    expect(revocationRequests[1].body.get('token_type_hint')).toBe(
      'access_token',
    );
    for (const { init } of revocationRequests) {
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

  it('discovers revocation endpoint through protected resource metadata', async () => {
    const { storage, deleteCredentials } = createStorage(
      defaultCredentials({
        tokenUrl: undefined,
        mcpServerUrl: 'https://mcp.example.com/mcp',
        token: { accessToken: 'access-token-1', tokenType: 'Bearer' },
      }),
    );
    const protectedResourceUrl =
      'https://mcp.example.com/.well-known/oauth-protected-resource';
    const discoveredMetadataUrl =
      'https://discovered-auth.example/.well-known/oauth-authorization-server';
    const discoveredRevocationUrl = 'https://discovered-auth.example/revoke';
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        requestedUrls.push(url);
        if (url === protectedResourceUrl) {
          return jsonResponse({
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://discovered-auth.example'],
          });
        }
        if (url === discoveredMetadataUrl) {
          return jsonResponse({
            ...defaultMetadata,
            issuer: 'https://discovered-auth.example',
            authorization_endpoint: 'https://discovered-auth.example/authorize',
            token_endpoint: 'https://discovered-auth.example/token',
            revocation_endpoint: discoveredRevocationUrl,
          });
        }
        if (url === discoveredRevocationUrl) {
          expect(parseBody(init).get('client_id')).toBe('stored-client-id');
          return statusResponse(200);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const provider = new MCPOAuthProvider(storage);
    await provider.revokeAndClearCredentials('srv');

    expect(requestedUrls).toContain(protectedResourceUrl);
    expect(requestedUrls).toContain(discoveredMetadataUrl);
    expect(requestedUrls).toContain(discoveredRevocationUrl);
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

    expect(revokedHints).toEqual(['refresh_token', 'access_token']);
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
});
