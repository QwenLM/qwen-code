/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AuthProvider } from '@modelcontextprotocol/client';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { MCPServerConfig } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  MCPOAuthProvider,
  type MCPOAuthConfig,
  type OAuthRefreshFailureKind,
} from './oauth-provider.js';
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

/**
 * A refresh could not be completed because the authorization server or the
 * lock infrastructure was temporarily unavailable. Credentials are intact, so
 * this must stay retryable and must not mark the server as needing interactive
 * re-authentication.
 */
export class McpOAuthRefreshUnavailableError extends Error {
  readonly serverName: string;
  readonly retryable = true as const;

  constructor(serverName: string) {
    super(
      `MCP server '${serverName}' could not refresh its OAuth access token because the authorization server is temporarily unavailable; stored credentials were preserved, retry once it recovers.`,
    );
    this.name = 'McpOAuthRefreshUnavailableError';
    this.serverName = serverName;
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
  /** Access token produced by the most recent 401-triggered refresh. */
  private lastRefreshedTo?: string;
  /** Whether a 401 arrived after that refreshed token became current. */
  private sawUnauthorizedSinceRefresh = false;
  /** A token we could not renew before trying the configured headers alone. */
  private refreshFailedForToken?: string;
  /**
   * Last resolved generation, so a steady-state request does not re-read (and
   * on encrypted storage re-decrypt) the whole token file. Only cached when no
   * rotation happened, so the snapshot's expiry is authoritative. Cleared on
   * every 401 and every failure, which is also how a peer's rotation or a
   * revocation is picked up.
   */
  private cachedCredentials?: OAuthCredentials;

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

  get tryingConfiguredHeaders(): boolean {
    return this.refreshFailedForToken !== undefined;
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
    const cached = this.cachedCredentials;
    if (
      cached &&
      !this.tokenStorage.isTokenExpired(cached.token) &&
      credentialsBindToConfiguredUrl(cached, this.mcpServerConfig)
    ) {
      this.lastIssuedAccessToken = cached.token.accessToken;
      return {
        access_token: cached.token.accessToken,
        token_type: cached.token.tokenType || 'Bearer',
      };
    }
    const credentials = await this.tokenStorage.getCredentials(this.serverName);
    if (
      credentials &&
      !credentialsBindToConfiguredUrl(credentials, this.mcpServerConfig)
    ) {
      this.refreshFailedForToken = undefined;
      debugLogger.warn(
        `Stored OAuth credentials for MCP server '${this.serverName}' were issued for ${
          credentials.mcpServerUrl ?? 'an unknown URL'
        }, not ${this.mcpServerConfig.httpUrl ?? this.mcpServerConfig.url ?? 'this configuration'}; refusing to reuse them.`,
      );
      return undefined;
    }

    const effectiveOAuthConfig = this.resolveOAuthConfig(credentials);
    if (!effectiveOAuthConfig) {
      this.refreshFailedForToken = undefined;
      return undefined;
    }

    let failureKind: OAuthRefreshFailureKind | undefined;
    const accessToken = await this.oauthProvider.getValidToken(
      this.serverName,
      effectiveOAuthConfig,
      {
        // Reuse the snapshot so a per-request call reads the store (and on
        // macOS the keychain) once instead of twice.
        credentials,
        onRefreshFailure: (kind) => {
          failureKind = kind;
        },
      },
    );
    this.refreshFailedForToken = undefined;
    if (!accessToken) {
      this.cachedCredentials = undefined;
      if (failureKind === 'transient') {
        const hasCustomHeaders = Object.keys(
          this.mcpServerConfig.headers ?? {},
        ).some((header) => header.toLowerCase() !== 'authorization');
        if (this.mcpServerConfig.oauth?.enabled || !hasCustomHeaders) {
          throw new McpOAuthRefreshUnavailableError(this.serverName);
        }
        this.refreshFailedForToken = credentials?.token.accessToken;
      }
      return undefined;
    }

    // Only when nothing rotated: then the snapshot's expiry is authoritative.
    this.cachedCredentials =
      credentials && credentials.token.accessToken === accessToken
        ? credentials
        : undefined;
    if (credentials?.token?.accessToken !== accessToken) {
      // A proactive refresh rotated the token before any request presented it.
      // Arm the same window onUnauthorized arms, or a sibling still in flight
      // with the pre-refresh token would force a second rotation of a token no
      // request ever used.
      this.lastRefreshedTo = accessToken;
      this.sawUnauthorizedSinceRefresh = false;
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
    // A 401 invalidates the cached generation: the token may have been revoked
    // or rotated by a peer since it was read.
    this.cachedCredentials = undefined;
    const wwwAuthenticate = ctx.response.headers.get('www-authenticate') ?? '';
    let credentials: OAuthCredentials | null;
    try {
      credentials = await this.tokenStorage.getCredentials(this.serverName);
    } catch (error) {
      // The store is unreadable, so no silent refresh can be attempted; tell
      // the user to re-authenticate instead of surfacing a raw store error
      // with no requirement marker.
      debugLogger.warn(
        `Could not read stored OAuth credentials for MCP server '${this.serverName}' after 401: ${getErrorMessage(error)}`,
      );
      this.redirectToAuthorization(ctx.serverUrl, wwwAuthenticate);
    }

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

    const storedAccessToken = credentials?.token?.accessToken;
    if (
      this.refreshFailedForToken !== undefined &&
      this.refreshFailedForToken === storedAccessToken
    ) {
      throw new McpOAuthRefreshUnavailableError(this.serverName);
    }

    // A refresh already produced the token that is current now. The SDK retries
    // once per request, so a sibling request that was still in flight with the
    // old token reports its 401 after that retry; forcing another refresh here
    // would cost one rotation per sibling. Let the retry use the fresh token
    // first, and only force a refresh if a 401 arrives for it again.
    const staleSiblingWindow =
      this.lastRefreshedTo !== undefined &&
      storedAccessToken === this.lastRefreshedTo &&
      !this.sawUnauthorizedSinceRefresh;

    const rejectedToken = this.lastIssuedAccessToken ?? storedAccessToken;
    let failureKind: OAuthRefreshFailureKind | undefined;
    const refreshedToken = await this.oauthProvider.getValidToken(
      this.serverName,
      effectiveOAuthConfig,
      {
        credentials,
        onRefreshFailure: (kind) => {
          failureKind = kind;
        },
        ...(staleSiblingWindow || rejectedToken === undefined
          ? {}
          : { forceRefreshIfTokenMatches: rejectedToken }),
      },
    );

    if (!refreshedToken) {
      if (failureKind === 'transient') {
        throw new McpOAuthRefreshUnavailableError(this.serverName);
      }
      this.redirectToAuthorization(ctx.serverUrl, wwwAuthenticate);
    }

    if (staleSiblingWindow) {
      this.sawUnauthorizedSinceRefresh = true;
      this.onAuthRecovered?.();
      return;
    }

    if (rejectedToken !== undefined && refreshedToken === rejectedToken) {
      this.redirectToAuthorization(ctx.serverUrl, wwwAuthenticate);
    }

    this.lastRefreshedTo = refreshedToken;
    this.sawUnauthorizedSinceRefresh = false;
    // Leave lastIssuedAccessToken untouched until token() actually issues the
    // refreshed token on the retry request.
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
