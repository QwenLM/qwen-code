/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AuthProvider,
  OAuthClientInformationContext,
  OAuthClientMetadata,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import {
  auth,
  extractWWWAuthenticateParams,
  OAuthError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { McpOAuthReauthenticationError } from '../../authError.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/client';
import {
  MCPOAuthProvider,
  missingIssuerReauthenticationError,
  type MCPOAuthConfig,
} from './provider.js';
import { MCPOAuthTokenStorage } from '../../oauth-token-storage.js';
import type { OAuthToken } from '../../token-storage/types.js';
import { buildMcpClientMetadata } from './utils.js';
import { runLogger } from '../../../utils/runLogger.js';
import { BRAND_PROTOCOL_NAMESPACE } from '../../../config/brand.js';

/**
 * Dynamically provides OAuth tokens to the SDK transport on every request,
 * enabling automatic token refresh when tokens expire mid-session.
 */
export class McpOAuthTokenProvider implements OAuthClientProvider {
  private readonly mcpAuthProvider: MCPOAuthProvider;
  private readonly tokenStorage: MCPOAuthTokenStorage;
  private authenticatedTransport = false;
  private cachedToken?: StoredOAuthTokens;
  private cacheExpiresAt = 0;
  private cachedClientId?: string;
  private cachedClientIssuer?: string;
  /** Bumped by every save and clear; see {@link fetchTokens}. */
  private generation = 0;
  /** The fetch in progress, shared by concurrent callers. */
  private pending?: Promise<StoredOAuthTokens | undefined>;
  /**
   * The token behind what {@link tokens} last handed out, taken as the one
   * an SDK refresh started from. The SDK may run two refreshes at once; a
   * late one can then be matched to a token handed out after it began. The
   * stored-state check bounds the damage: only a token this instance handed
   * out can be replaced or removed.
   */
  private handedOut?: OAuthToken;

  // Must be truthy so the SDK treats this as an interactive-flow provider
  // and reaches the refresh_token path in authInternal(). Never used for
  // actual redirection (redirectToAuthorization is a no-op).
  readonly redirectUrl = `urn:${BRAND_PROTOCOL_NAMESPACE}:oauth:token-provider`;

  readonly clientMetadata: OAuthClientMetadata;

  constructor(
    private readonly serverName: string,
    private readonly oauthConfig: MCPOAuthConfig,
    tokenStorage: MCPOAuthTokenStorage = new MCPOAuthTokenStorage(),
    private readonly signal?: AbortSignal,
  ) {
    this.tokenStorage = tokenStorage;
    this.mcpAuthProvider = new MCPOAuthProvider(this.tokenStorage);
    this.clientMetadata = buildMcpClientMetadata(serverName);
  }

  /**
   * The tokens to use now. Concurrent callers share one fetch, so a token
   * expiring under several requests is refreshed once. A token only counts
   * when no save or clear came in while it was fetched; after a change the
   * fetch reads storage again, and gives up — no token rather than a stale
   * one — if changes keep coming.
   *
   * The result is also kept briefly because every transport request asks for
   * tokens and reading the OS keychain each time is costly. Every save and
   * clear drops it. An access-only token must not outlive its actual expiry.
   */
  async tokens(
    ctx?: OAuthClientInformationContext,
  ): Promise<StoredOAuthTokens | undefined> {
    this.signal?.throwIfAborted();
    const token =
      this.cachedToken && Date.now() < this.cacheExpiresAt
        ? this.cachedToken
        : await (this.pending ??= this.readTokens());
    // Discovery cannot establish who issued a pre-existing token.
    return ctx && !token?.issuer ? undefined : token;
  }

  /** Unstamped credentials can use their access token, but never refresh. */
  forTransport(
    initialToken: StoredOAuthTokens,
  ): AuthProvider | OAuthClientProvider {
    this.authenticatedTransport = true;
    if (initialToken.issuer) return this;
    return {
      token: async () => (await this.tokens())?.access_token,
      onUnauthorized: async (ctx) => {
        this.invalidateCache();
        const credentials = await this.tokenStorage.getCredentials(
          this.serverName,
        );
        if (!credentials?.token.issuer) {
          throw missingIssuerReauthenticationError(
            this.serverName,
            'unauthorized',
          );
        }
        // Another process may have completed migration since this transport
        // was created. Let the SDK refresh the now issuer-bound credentials.
        const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(
          ctx.response,
        );
        const result = await auth(this, {
          serverUrl: ctx.serverUrl,
          resourceMetadataUrl,
          scope,
          fetchFn: ctx.fetchFn,
        });
        if (result !== 'AUTHORIZED') throw new UnauthorizedError();
      },
    };
  }

  private readTokens(): Promise<StoredOAuthTokens | undefined> {
    const pending = this.fetchTokens().finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    return pending;
  }

  /** One fetch: a preemptive refresh on the first attempt, then storage. */
  private async fetchTokens(): Promise<StoredOAuthTokens | undefined> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const generation = this.generation;
      const token =
        (attempt === 0 ? await this.refreshedToken() : undefined) ??
        (await this.tokenStorage.getCredentials(this.serverName))?.token;
      // No await from this check on: nothing can change before it is used.
      this.signal?.throwIfAborted();
      if (generation === this.generation) return this.handOut(token);
    }
    runLogger.warn(
      `McpOAuthTokenProvider: token lookup for '${this.serverName}' abandoned after 3 concurrent credential changes`,
    );
    return this.handOut(undefined);
  }

  /**
   * A preemptive refresh (cross-process-safe via the refresh lock), used as
   * returned: it may not have been saved. Undefined when there is no valid
   * token; issuer-bound tokens with a refresh token can still go to the SDK
   * for refresh. Legacy credentials never take that discovery fallback.
   */
  private async refreshedToken(): Promise<OAuthToken | undefined> {
    try {
      return (
        (await this.mcpAuthProvider.getValidOAuthToken(
          this.serverName,
          this.oauthConfig,
          ...(this.signal ? [this.signal] : []),
        )) ?? undefined
      );
    } catch (error) {
      this.signal?.throwIfAborted();
      if (error instanceof McpOAuthReauthenticationError) throw error;
      runLogger.log(
        `McpOAuthTokenProvider: proactive refresh failed for '${this.serverName}': ${error}`,
      );
      return undefined;
    }
  }

  /** Converts, caches and records `token` as handed out. Synchronous. */
  private handOut(
    token: OAuthToken | undefined,
  ): StoredOAuthTokens | undefined {
    // Also guard storage fallback if a refresh was overtaken by a credential change.
    if (token && !token.issuer && this.tokenStorage.isTokenExpired(token)) {
      this.invalidateCache();
      throw missingIssuerReauthenticationError(this.serverName, 'expired');
    }
    if (!token) {
      // An SSE refresh can clear the cache while the transport stays signed in.
      if (this.authenticatedTransport) throw this.reauthenticationRequired();
      this.invalidateCache();
      return undefined;
    }
    const now = Date.now();
    if (!token.refreshToken && token.expiresAt && token.expiresAt <= now) {
      throw this.reauthenticationRequired();
    }

    const sdkTokens: StoredOAuthTokens = {
      access_token: token.accessToken,
      token_type: token.tokenType || 'Bearer',
    };

    // Never expose unstamped refresh tokens to SDK discovery or refresh.
    if (token.refreshToken && token.issuer) {
      sdkTokens.refresh_token = token.refreshToken;
    }

    if (token.expiresAt) {
      sdkTokens.expires_in = Math.max(
        0,
        Math.floor((token.expiresAt - now) / 1000),
      );
    }

    if (token.scope) {
      sdkTokens.scope = token.scope;
    }

    if (token.issuer) {
      sdkTokens.issuer = token.issuer;
    }

    this.handedOut = token;
    this.cachedToken = sdkTokens;
    // Keep the SDK fallback for an expired refreshable token on the same
    // request from triggering a second proactive refresh.
    this.cacheExpiresAt =
      token.expiresAt && token.expiresAt > now
        ? Math.min(now + 60_000, token.expiresAt)
        : now + 60_000;
    return sdkTokens;
  }

  private matchesStorage(
    token: OAuthToken,
    current: OAuthToken | undefined,
  ): boolean {
    const expected = this.mcpAuthProvider.expectedStoredToken(token);
    return (
      current?.accessToken === expected.accessToken &&
      current.refreshToken === expected.refreshToken
    );
  }

  async clientInformation(
    _ctx?: OAuthClientInformationContext,
  ): Promise<StoredOAuthClientInformation | undefined> {
    if (this.cachedClientId && this.cachedClientIssuer) {
      return {
        client_id: this.cachedClientId,
        issuer: this.cachedClientIssuer,
      };
    }
    const credentials = await this.tokenStorage.getCredentials(this.serverName);
    // The SDK reads client information before tokens. A new sign-in can
    // replace both while the previous token is still cached.
    if (
      this.cachedToken &&
      this.handedOut &&
      !this.matchesStorage(this.handedOut, credentials?.token)
    ) {
      this.invalidateCache();
    }
    const clientId = credentials?.clientId ?? this.oauthConfig.clientId;
    // Only explicit configuration can bind a preconfigured client. Discovery
    // context must not assign a new issuer to old persisted client information.
    const issuer = credentials?.clientId
      ? credentials.issuer
      : this.oauthConfig.issuer;
    if (clientId && issuer) {
      this.cachedClientId = clientId;
      this.cachedClientIssuer = issuer;
      return {
        client_id: clientId,
        issuer,
      };
    }
    return undefined;
  }

  saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    if (!clientInformation.client_id) return Promise.resolve();
    this.cachedClientId = clientInformation.client_id;
    this.cachedClientIssuer = clientInformation.issuer ?? ctx?.issuer;
    return this.tokenStorage.saveClientInformation(
      this.serverName,
      clientInformation.client_id,
      clientInformation.issuer ?? ctx?.issuer,
    );
  }

  async saveTokens(
    tokens: StoredOAuthTokens,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    this.signal?.throwIfAborted();
    const oauthToken: OAuthToken = {
      accessToken: tokens.access_token,
      tokenType: tokens.token_type || 'Bearer',
    };

    if (tokens.refresh_token) {
      oauthToken.refreshToken = tokens.refresh_token;
    }

    if (tokens.expires_in !== undefined) {
      oauthToken.expiresAt = Date.now() + tokens.expires_in * 1000;
    }

    if (tokens.scope) {
      oauthToken.scope = tokens.scope;
    }

    // The SDK refreshed the token it was handed, so that is the one these
    // replace: when the stored one is no longer it — cleared or signed in
    // again meanwhile — that is the newer state and nothing is saved.
    const refreshedFrom = this.handedOut;
    if (!refreshedFrom?.issuer) {
      runLogger.debug(
        `McpOAuthTokenProvider: SDK token save for '${this.serverName}' skipped because no issuer-bound token was handed out`,
      );
      this.invalidateCache();
      return;
    }
    const expected = this.mcpAuthProvider.expectedStoredToken(refreshedFrom);
    const existing = await this.tokenStorage.getCredentials(this.serverName);
    const issuer =
      tokens.issuer ??
      ctx?.issuer ??
      this.handedOut?.issuer ??
      existing?.issuer;
    if (issuer) {
      oauthToken.issuer = issuer;
    }

    try {
      await this.tokenStorage.saveRefreshedToken(
        this.serverName,
        expected,
        oauthToken,
        existing?.clientId ?? this.oauthConfig.clientId,
        existing?.tokenUrl ?? this.oauthConfig.tokenUrl,
        existing?.mcpServerUrl,
        existing?.resource ?? this.oauthConfig.resource,
        ...(this.signal ? [() => this.signal!.throwIfAborted()] : []),
      );
    } finally {
      // The SDK refreshed because the cached token was rejected; it is no
      // use whether or not the new one was stored.
      this.invalidateCache();
    }
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): Promise<void> {
    // The SDK calls this when the server rejected the credentials it was
    // handed, so those are what go — not a sign-in made since.
    const rejected = this.handedOut;
    try {
      if ((scope === 'all' || scope === 'tokens') && rejected) {
        await this.tokenStorage.deleteInvalidToken(this.serverName, rejected);
      }
    } finally {
      // A clear that failed still ends what this instance hands out.
      if (scope === 'all' || scope === 'client') {
        this.cachedClientId = undefined;
        this.cachedClientIssuer = undefined;
      }
      this.invalidateCache();
    }
  }

  private reauthenticationRequired(): McpOAuthReauthenticationError {
    // A later sign-in can register a different client under the same issuer.
    this.cachedClientId = undefined;
    this.cachedClientIssuer = undefined;
    this.invalidateCache();
    return new McpOAuthReauthenticationError(
      `MCP server '${this.serverName}' requires reauthentication. Use /mcp -> Authenticate.`,
    );
  }

  /** A resource 401 can still be recovered by the SDK if it has a refresh token. */
  readonly getAuthError = async ({
    body,
    headers,
  }: RequestInit): Promise<Error | undefined> => {
    const token = this.handedOut;
    if (!token?.issuer) return;
    const rejected = token.refreshToken
      ? body instanceof URLSearchParams &&
        body.get('refresh_token') === token.refreshToken
      : new Headers(headers).get('authorization') === `Bearer ${token.accessToken}`;
    if (!rejected) return;

    // A late rejection must not invalidate a newer sign-in.
    const current = (await this.tokenStorage.getCredentials(this.serverName))
      ?.token;
    this.signal?.throwIfAborted();
    if (token !== this.handedOut) return;
    if (current && !this.matchesStorage(token, current)) {
      // A new sign-in can register a new client under the same issuer.
      // Reload both caches before the SDK retries with the new refresh token.
      await this.invalidateCredentials('client');
      return;
    }
    const cause = this.reauthenticationRequired();
    if (!token.refreshToken) return cause;

    // The SDK catches ordinary refresh errors and retries authorization. Report
    // login_required so it propagates the failure without discarding the grant.
    const error = new OAuthError('login_required', cause.message);
    error.cause = cause;
    return error;
  };

  async redirectToAuthorization(_authorizationUrl: URL): Promise<void> {}

  saveCodeVerifier(_codeVerifier: string): void {}

  codeVerifier(): string {
    return '';
  }

  /** Also ends the validity of whatever a `tokens()` still in flight found. */
  private invalidateCache(): void {
    this.cachedToken = undefined;
    this.cacheExpiresAt = 0;
    this.generation += 1;
  }
}
