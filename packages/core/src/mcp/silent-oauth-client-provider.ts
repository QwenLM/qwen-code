/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AuthProvider } from '@modelcontextprotocol/client';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { MCPServerConfig } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { MCPOAuthProvider, type MCPOAuthConfig } from './oauth-provider.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import type { OAuthCredentials } from './token-storage/types.js';

export type SilentOAuthUnauthorizedContext = Parameters<
  NonNullable<AuthProvider['onUnauthorized']>
>[0];

const debugLogger = createDebugLogger('MCP_SILENT_OAUTH');

/**
 * Normalizes an MCP endpoint URL for credential binding. Stored OAuth
 * credentials are recorded against the endpoint they were issued for
 * (`OAuthCredentials.mcpServerUrl`); only that exact endpoint may read, refresh
 * or delete them, because the credential store is keyed by the bare server
 * name and an agent-declared spec can shadow a session spec under that name.
 */
function normalizeMcpEndpointUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * True when the stored credentials were issued for the endpoint this server
 * config currently points at. Credentials with no recorded URL cannot be
 * verified and are treated as unbound (fail closed).
 */
export function credentialsBindToConfiguredUrl(
  credentials: Pick<OAuthCredentials, 'mcpServerUrl'>,
  config: MCPServerConfig,
): boolean {
  const configured = normalizeMcpEndpointUrl(config.httpUrl ?? config.url);
  const issued = normalizeMcpEndpointUrl(credentials.mcpServerUrl);
  return (
    configured !== undefined && issued !== undefined && configured === issued
  );
}

export class McpOAuthReauthRequiredError extends Error {
  readonly serverName: string;
  readonly wwwAuthenticate: string;

  constructor(serverName: string, wwwAuthenticate = '') {
    super(
      `MCP server '${serverName}' requires OAuth re-authentication: silent token refresh did not yield a usable access token and interactive browser authorization is disabled during runtime requests.`,
    );
    this.name = 'McpOAuthReauthRequiredError';
    this.serverName = serverName;
    this.wwwAuthenticate = wwwAuthenticate;
  }
}

export interface SilentMcpOAuthClientProviderOptions {
  serverName: string;
  mcpServerConfig: MCPServerConfig;
  oauthConfig?: MCPOAuthConfig;
  tokenStorage?: MCPOAuthTokenStorage;
  oauthProvider?: MCPOAuthProvider;
  onAuthRequired?: (wwwAuthenticate: string) => void;
  onAuthRecovered?: () => void;
}

/**
 * Runtime MCP transport auth provider that transparently supplies and refreshes
 * stored OAuth access tokens through {@link MCPOAuthProvider} (with in-process
 * deduplication and cross-process file locking) without launching a browser.
 *
 * Intentionally implements `@modelcontextprotocol/client` v2's `AuthProvider`
 * rather than `OAuthClientProvider` (no `clientInformation()` method): v2
 * transports wrap `OAuthClientProvider` with `adaptOAuthProvider()`, which
 * invokes SDK-internal discovery and token refresh directly, bypassing our
 * cross-process file lock, URL-binding check, and persisted `tokenUrl`.
 */
export class SilentMcpOAuthClientProvider implements AuthProvider {
  private readonly serverName: string;
  private readonly mcpServerConfig: MCPServerConfig;
  private readonly oauthConfig?: MCPOAuthConfig;
  private readonly tokenStorage: MCPOAuthTokenStorage;
  private readonly oauthProvider: MCPOAuthProvider;
  private readonly onAuthRequired?: (wwwAuthenticate: string) => void;
  private readonly onAuthRecovered?: () => void;
  private lastIssuedAccessToken?: string;

  constructor(options: SilentMcpOAuthClientProviderOptions) {
    this.serverName = options.serverName;
    this.mcpServerConfig = options.mcpServerConfig;
    this.oauthConfig = options.oauthConfig;
    this.tokenStorage = options.tokenStorage ?? new MCPOAuthTokenStorage();
    this.oauthProvider =
      options.oauthProvider ?? new MCPOAuthProvider(this.tokenStorage);
    this.onAuthRequired = options.onAuthRequired;
    this.onAuthRecovered = options.onAuthRecovered;
  }

  private resolveOAuthConfig(
    credentials: OAuthCredentials | null,
  ): MCPOAuthConfig | undefined {
    if (this.oauthConfig) {
      if (!this.oauthConfig.clientId && credentials?.clientId) {
        return {
          ...this.oauthConfig,
          clientId: credentials.clientId,
        };
      }
      return this.oauthConfig;
    }
    if (credentials) {
      return {
        clientId: credentials.clientId,
      };
    }
    return undefined;
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const credentials = await this.tokenStorage.getCredentials(this.serverName);
    if (
      credentials &&
      !credentialsBindToConfiguredUrl(credentials, this.mcpServerConfig)
    ) {
      debugLogger.warn(
        `Stored OAuth credentials for MCP server '${this.serverName}' were issued for ${
          credentials.mcpServerUrl ?? 'an unknown URL'
        }, not ${this.mcpServerConfig.httpUrl ?? this.mcpServerConfig.url ?? 'this configuration'}; refusing to reuse them.`,
      );
      return undefined;
    }

    const effectiveOAuthConfig = this.resolveOAuthConfig(credentials);
    if (!effectiveOAuthConfig) {
      return undefined;
    }

    const accessToken = await this.oauthProvider.getValidToken(
      this.serverName,
      effectiveOAuthConfig,
    );
    if (!accessToken) {
      return undefined;
    }

    this.lastIssuedAccessToken = accessToken;
    return {
      access_token: accessToken,
      token_type: credentials?.token?.tokenType || 'Bearer',
    };
  }

  async token(): Promise<string | undefined> {
    const resolved = await this.tokens();
    return resolved?.access_token;
  }

  async onUnauthorized(ctx: SilentOAuthUnauthorizedContext): Promise<void> {
    const wwwAuthenticate = ctx.response.headers.get('www-authenticate') ?? '';
    const credentials = await this.tokenStorage.getCredentials(this.serverName);

    if (
      credentials &&
      !credentialsBindToConfiguredUrl(credentials, this.mcpServerConfig)
    ) {
      this.redirectToAuthorization(ctx.serverUrl, wwwAuthenticate);
    }

    const effectiveOAuthConfig = this.resolveOAuthConfig(credentials);
    if (!effectiveOAuthConfig) {
      this.redirectToAuthorization(ctx.serverUrl, wwwAuthenticate);
    }

    const rejectedToken =
      this.lastIssuedAccessToken ?? credentials?.token?.accessToken;

    const refreshedToken = await this.oauthProvider.getValidToken(
      this.serverName,
      effectiveOAuthConfig,
      rejectedToken ? { forceRefreshIfTokenMatches: rejectedToken } : undefined,
    );

    if (
      !refreshedToken ||
      (rejectedToken !== undefined && refreshedToken === rejectedToken)
    ) {
      this.redirectToAuthorization(ctx.serverUrl, wwwAuthenticate);
    }

    // Do not overwrite lastIssuedAccessToken until token() actually issues the
    // refreshed token on the retry request, so a concurrent sibling request
    // arriving with a delayed 401 for the old token still compares against the
    // old token and reuses the fresh credential without triggering a second refresh.
    this.onAuthRecovered?.();
  }

  redirectToAuthorization(
    _authorizationUrl?: URL,
    wwwAuthenticate = '',
  ): never {
    this.onAuthRequired?.(wwwAuthenticate);
    throw new McpOAuthReauthRequiredError(this.serverName, wwwAuthenticate);
  }
}
