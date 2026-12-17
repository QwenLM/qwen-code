/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { URL } from 'node:url';
import type { EventEmitter } from 'node:events';
import { Storage } from '../config/storage.js';
import { openBrowserSecurely } from '../utils/secure-browser-launcher.js';
import type { OAuthCredentials, OAuthToken } from './token-storage/types.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import { getErrnoCode, getErrorMessage } from '../utils/errors.js';
import {
  OAuthUtils,
  type OAuthAuthorizationServerMetadata,
} from './oauth-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  withMcpOAuthRefreshLock,
  type McpOAuthLockOptions,
} from './oauth-file-lock.js';
import {
  MCP_OAUTH_CLIENT_NAME,
  OAUTH_REDIRECT_PORT,
  OAUTH_REDIRECT_PATH,
} from './constants.js';

export const OAUTH_DISPLAY_MESSAGE_EVENT = 'oauth-display-message' as const;
export const OAUTH_AUTH_URL_EVENT = 'oauth-auth-url' as const;

/**
 * Structured display message for i18n support.
 * The `key` is the i18n translation key (English text as key).
 * The `params` are optional interpolation parameters.
 */
export interface OAuthDisplayMessage {
  key: string;
  params?: Record<string, string>;
}

/** Payload type for OAuth display message events: structured i18n message or plain string. */
export type OAuthDisplayPayload = string | OAuthDisplayMessage;

const debugLogger = createDebugLogger('MCP_OAUTH');

// Module-level references to the active OAuth callback server.
// If a new authentication starts before the previous one finishes, the old
// server is closed and its pending callback promise is rejected immediately.
let activeCallbackServer: http.Server | null = null;
let activeCallbackTimeout: ReturnType<typeof setTimeout> | null = null;
let activeCallbackReject: ((reason?: unknown) => void) | null = null;
let pendingCallbackClose: Promise<void> | null = null;
let activeBindSettled: Promise<void> | null = null;
let activeCallbackGeneration = 0;

// In-process single-flight deduplication keyed by token store path + serverName
// so concurrent getValidToken() refreshes across MCPOAuthProvider instances
// coalesce into one token-endpoint call. The entry also carries the failure
// classification, so a coalesced caller can tell an outage from a revocation
// instead of escalating a transient failure to interactive re-authentication.
interface InFlightRefresh {
  promise: Promise<string | null>;
  failureKind?: OAuthRefreshFailureKind;
}

const inFlightRefreshes = new Map<string, InFlightRefresh>();

// Permanent request-shape rejections belong here too: a scope the server will
// never grant is not an outage, and reporting it as transient retries it forever
// without ever asking the user to re-authorize.
const NON_RECOVERABLE_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'invalid_scope',
  'invalid_request',
  'unsupported_grant_type',
]);

export class OAuthTokenRefreshError extends Error {
  readonly status?: number;
  readonly oauthError?: string;
  readonly nonRecoverable: boolean;

  constructor(
    message: string,
    options?: {
      status?: number;
      oauthError?: string;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'OAuthTokenRefreshError';
    this.status = options?.status;
    this.oauthError = options?.oauthError;
    // A server error is an outage even when its body names a permanent code
    // (`503 {"error":"invalid_grant"}` must stay retryable and keep credentials).
    // Anything below 500 that names a permanent code is a real rejection,
    // including a 200 whose body carries `error`.
    this.nonRecoverable =
      options?.status !== undefined &&
      options.status < 500 &&
      options?.oauthError !== undefined &&
      NON_RECOVERABLE_REFRESH_ERRORS.has(options.oauthError.toLowerCase());
  }
}

/** Why a refresh produced no token, so callers can pick retry vs re-auth. */
export type OAuthRefreshFailureKind = 'transient' | 'revoked';

export interface GetValidTokenOptions {
  /**
   * Forces a locked refresh when the currently stored access token still
   * matches this rejected token (for example after a runtime 401 caused by
   * server-side revocation or clock skew).
   */
  forceRefreshIfTokenMatches?: string;
  /**
   * Already-loaded credentials to reuse for the binding/freshness decision, so
   * a per-request caller does not read the store (or the OS keychain) twice.
   * The post-lock re-read stays a live read.
   */
  credentials?: OAuthCredentials | null;
  /** Lock tuning, primarily so contention handling is testable. */
  lock?: McpOAuthLockOptions;
  /** Reports why a refresh yielded no token (transient outage vs revocation). */
  onRefreshFailure?: (kind: OAuthRefreshFailureKind) => void;
}

const OAUTH_REDIRECT_HOST = '127.0.0.1';

/** Below DEFAULT_LOCK_WAIT_MS so a stalled endpoint frees the store-wide lock. */
const REFRESH_FETCH_TIMEOUT_MS = 10_000;
const REVOCATION_DISCOVERY_TIMEOUT_MS = 5_000;
const REVOCATION_FETCH_TIMEOUT_MS = 5_000;

/**
 * The single definition of "the store still holds the generation this attempt
 * started from". Compare-before-write and compare-before-delete must agree, or
 * adding a field to one copy silently reopens the lost-rotation race.
 */
function isSameGeneration(
  candidate: OAuthToken | undefined,
  startedFrom: OAuthToken,
  attemptedRefreshToken: string,
): boolean {
  return (
    candidate !== undefined &&
    candidate.refreshToken === attemptedRefreshToken &&
    candidate.accessToken === startedFrom.accessToken &&
    (candidate.expiresAt ?? 0) === (startedFrom.expiresAt ?? 0)
  );
}

interface CallbackBinding {
  port: number;
  bindHost: string;
  callbackPath: string;
  allowDynamicPortFallback: boolean;
  explicitRedirectUri?: string;
}

interface CallbackServerHandle {
  port: number;
  redirectUri: string;
  waitForCallback: Promise<OAuthAuthorizationResponse>;
  /**
   * Starts the user-facing callback deadline. Armed when the authorization URL
   * is emitted, so discovery and dynamic registration are not paid out of the
   * window the user is told they have.
   */
  armCallbackTimeout: () => void;
  /** False once superseded, timed out, or settled by a socket error. */
  isActive: () => boolean;
  close: () => void;
}

function clearActiveCallback(server: http.Server): void {
  if (activeCallbackServer !== server) {
    return;
  }
  activeCallbackServer = null;
  if (activeCallbackTimeout) {
    clearTimeout(activeCallbackTimeout);
    activeCallbackTimeout = null;
  }
  activeCallbackReject = null;
}

function closeServerQuietly(server: http.Server): void {
  try {
    server.closeAllConnections?.();
    server.close();
  } catch {
    // Ignore errors when closing stale or already-closed server
  }
}

function closeServerAndWait(server: http.Server): Promise<void> {
  if (server.listening !== true) {
    closeServerQuietly(server);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(guard);
      resolve();
    };
    const guard = setTimeout(finish, 500);
    guard.unref?.();
    try {
      server.closeAllConnections?.();
      server.close(finish);
    } catch {
      finish();
    }
  });
}

async function supersedeActiveCallbackServer(): Promise<void> {
  const previousServer = activeCallbackServer;
  const previousTimeout = activeCallbackTimeout;
  const previousReject = activeCallbackReject;
  activeCallbackServer = null;
  activeCallbackTimeout = null;
  activeCallbackReject = null;

  if (previousTimeout) {
    clearTimeout(previousTimeout);
  }
  if (previousReject) {
    previousReject(
      new Error(
        'OAuth authentication was superseded by a newer authentication attempt',
      ),
    );
  }

  const priorClose = pendingCallbackClose;
  const priorBind = activeBindSettled;
  activeBindSettled = null;
  if (previousServer) {
    const closePromise = (async () => {
      if (priorClose) {
        await priorClose;
      }
      // A bind still in flight has no listening fd yet; wait for it to settle
      // so the close below observes the real socket.
      if (priorBind) {
        await priorBind;
      }
      await closeServerAndWait(previousServer);
    })();
    pendingCallbackClose = closePromise;
    try {
      await closePromise;
    } finally {
      if (pendingCallbackClose === closePromise) {
        pendingCallbackClose = null;
      }
    }
  } else if (priorClose) {
    await priorClose;
  }
}

function parseOAuthErrorBody(responseText: string): {
  error?: string;
  errorDescription?: string;
} {
  try {
    const parsed = JSON.parse(responseText) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed['error'] === 'string' &&
      parsed['error'].length > 0
    ) {
      return {
        error: parsed['error'],
        errorDescription:
          typeof parsed['error_description'] === 'string'
            ? parsed['error_description']
            : undefined,
      };
    }
  } catch {
    // Not JSON; try form-urlencoded below.
  }

  try {
    const errorParams = new URLSearchParams(responseText);
    const error = errorParams.get('error');
    if (error) {
      return {
        error,
        errorDescription: errorParams.get('error_description') || undefined,
      };
    }
  } catch {
    // Fall back to raw response text.
  }

  return {};
}

function isNonRecoverableRefreshError(error: unknown): boolean {
  return error instanceof OAuthTokenRefreshError && error.nonRecoverable;
}

function getRefreshDedupeKey(serverName: string): string {
  return `${Storage.getMcpOAuthTokensPath()}\0${serverName}`;
}

const IPV4_LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * The address to bind for a loopback host, or null when the host is public.
 * Spellings are normalized first: a URL keeps the FQDN root dot (`localhost.`)
 * and rewrites `::ffff:127.0.0.1` to its hex form, and matching the raw text
 * would send both down the public branch — pinning the listener to 7777 while
 * the authorization URL advertises the user's port.
 *
 * A literal loopback address is bound as given so `[::1]` and `127.0.0.2` work.
 * A name-based loopback host stays on the documented IPv4 target: handing
 * `localhost` to listen() resolves it, and an IPv6-only bind would refuse the
 * IPv4 callback the browser and the reverse proxy both use.
 */
function loopbackBindHost(hostname: string): string | null {
  let host = hostname.toLowerCase();
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return OAUTH_REDIRECT_HOST;
  }
  if (host === '::1') {
    return '::1';
  }
  const mapped = /^::ffff:(.+)$/.exec(host);
  if (mapped) {
    host = mapped[1];
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      host = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
  }
  return IPV4_LOOPBACK.test(host) ? host : null;
}

/**
 * True when the input names a port for its scheme, including the scheme's
 * default port that WHATWG normalization drops from `parsed.port`.
 *
 * A non-default port survives in `parsed.port`. For the default port, swap
 * the scheme in the sanitized input to the sibling http(s) protocol where
 * that port is not the default and re-parse: delegating to the same URL
 * parser that validated the value handles leading whitespace/controls and
 * backslash authority separators consistently.
 */
function hasExplicitPort(redirectUri: string, parsed: URL): boolean {
  if (parsed.port !== '') {
    return true;
  }
  // Mirror the URL parser's input preprocessing without a regex range over
  // control characters: strip leading C0/space and every ASCII tab/LF/CR.
  let sanitized = '';
  for (const ch of redirectUri) {
    const code = ch.codePointAt(0)!;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      continue;
    }
    if (sanitized.length === 0 && code <= 0x20) {
      continue;
    }
    sanitized += ch;
  }
  const siblingScheme = parsed.protocol === 'https:' ? 'http:' : 'https:';
  const swapped = sanitized.replace(/^https?:/i, siblingScheme);
  if (swapped === sanitized) {
    return false;
  }
  try {
    return new URL(swapped).port !== '';
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  if (host === '::1' || host === '[::1]') {
    return true;
  }
  return IPV4_LOOPBACK.test(host);
}

function parseSafeOAuthEndpointUrl(raw: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    return null;
  }
  return parsed;
}

function encodeClientCredentialComponent(value: string): string {
  return new URLSearchParams({ value }).toString().slice('value='.length);
}

function selectRevocationClientAuthMethod(
  supported: string[] | undefined,
  hasClientSecret: boolean,
): 'client_secret_basic' | 'client_secret_post' | 'none' {
  if (!hasClientSecret) {
    return 'none';
  }
  const methods = supported?.map((method) => method.toLowerCase());
  if (!methods || methods.length === 0) {
    return 'client_secret_basic';
  }
  if (methods.includes('client_secret_basic')) {
    return 'client_secret_basic';
  }
  if (methods.includes('client_secret_post')) {
    return 'client_secret_post';
  }
  if (methods.includes('none')) {
    return 'none';
  }
  return 'client_secret_basic';
}

function resolveCallbackBinding(
  config: MCPOAuthConfig,
  hasPreRegisteredClientId: boolean,
): CallbackBinding {
  if (config.redirectUri) {
    let parsed: URL;
    try {
      parsed = new URL(config.redirectUri);
    } catch {
      throw new Error(
        `OAuth redirectUri "${config.redirectUri}" is not a valid absolute URL ` +
          `(for example http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}).`,
      );
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname
    ) {
      // `localhost:7777/oauth/callback` parses as scheme `localhost:` with an
      // empty host; branching on it would advertise the malformed string.
      throw new Error(
        `OAuth redirectUri "${config.redirectUri}" must be an http(s) URL with a host ` +
          `(for example http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}).`,
      );
    }
    const bindHost = loopbackBindHost(parsed.hostname);
    if (bindHost === null) {
      // A public redirectUri is reverse-proxied to the local listener (see
      // docs/users/features/mcp.md), which rewrites the path to the documented
      // local one. Requiring the public path here would 404 that rewrite.
      return {
        port: OAUTH_REDIRECT_PORT,
        bindHost: OAUTH_REDIRECT_HOST,
        callbackPath: OAUTH_REDIRECT_PATH,
        allowDynamicPortFallback: false,
        explicitRedirectUri: config.redirectUri,
      };
    }
    if (parsed.protocol !== 'http:') {
      throw new Error(
        `OAuth redirectUri "${config.redirectUri}" uses https on a loopback host, but Qwen Code does not terminate TLS; use an http:// loopback URL, or a public https URL reverse-proxied to the local listener.`,
      );
    }
    // WHATWG normalization blanks the protocol-default port, so `:80` on http
    // reads back as portless. Honour the port the user actually wrote instead
    // of rejecting the one thing they supplied.
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!hasExplicitPort(config.redirectUri, parsed) || port === 0) {
      // Binding 7777 while advertising :80 sends the browser somewhere
      // nothing listens, and the flow dies on the callback timeout. :0 parses
      // as an explicit port but is equally unusable in a browser.
      throw new Error(
        `OAuth redirectUri "${config.redirectUri}" must include an explicit port ` +
          `(for example http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}); ` +
          `a portless URI advertises the protocol default port and port 0 is not dialable, so the browser could never reach the local listener.`,
      );
    }
    return {
      port,
      bindHost,
      callbackPath: parsed.pathname || OAUTH_REDIRECT_PATH,
      allowDynamicPortFallback: false,
      explicitRedirectUri: config.redirectUri,
    };
  }
  return {
    port: OAUTH_REDIRECT_PORT,
    bindHost: OAUTH_REDIRECT_HOST,
    callbackPath: OAUTH_REDIRECT_PATH,
    allowDynamicPortFallback: !hasPreRegisteredClientId,
  };
}

/**
 * OAuth configuration for an MCP server.
 */
export interface MCPOAuthConfig {
  enabled?: boolean; // Whether OAuth is enabled for this server
  clientId?: string;
  clientSecret?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  audiences?: string[];
  redirectUri?: string;
  tokenParamName?: string; // For SSE connections, specifies the query parameter name for the token
  registrationUrl?: string;
}

/**
 * OAuth authorization response.
 */
export interface OAuthAuthorizationResponse {
  code: string;
  state: string;
}

/**
 * OAuth token response from the authorization server.
 */
export interface OAuthTokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

function parseExpiresIn(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  const seconds =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;

  if (!Number.isSafeInteger(seconds) || seconds < 0) {
    throw new Error(`Invalid expires_in value: ${String(value)}`);
  }

  return seconds;
}

function normalizeTokenResponse(
  response: OAuthTokenResponse,
): OAuthTokenResponse {
  return {
    ...response,
    expires_in: parseExpiresIn(response.expires_in),
  };
}

/**
 * Dynamic client registration request.
 */
export interface OAuthClientRegistrationRequest {
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  code_challenge_method?: string[];
  scope?: string;
}

/**
 * Dynamic client registration response.
 */
export interface OAuthClientRegistrationResponse {
  client_id: string;
  client_secret?: string;
  client_id_issued_at?: number;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  code_challenge_method?: string[];
  scope?: string;
}

/**
 * PKCE (Proof Key for Code Exchange) parameters.
 */
interface PKCEParams {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
}

const HTTP_OK = 200;

/**
 * Provider for handling OAuth authentication for MCP servers.
 */
export class MCPOAuthProvider {
  private readonly tokenStorage: MCPOAuthTokenStorage;

  constructor(tokenStorage: MCPOAuthTokenStorage = new MCPOAuthTokenStorage()) {
    this.tokenStorage = tokenStorage;
  }

  /**
   * Register a client dynamically with the OAuth server.
   *
   * @param registrationUrl The client registration endpoint URL
   * @param config OAuth configuration
   * @returns The registered client information
   */
  private async registerClient(
    registrationUrl: string,
    config: MCPOAuthConfig,
  ): Promise<OAuthClientRegistrationResponse> {
    const redirectUri =
      config.redirectUri ||
      `http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}`;

    const registrationRequest: OAuthClientRegistrationRequest = {
      client_name: MCP_OAUTH_CLIENT_NAME,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none', // Public client
      code_challenge_method: ['S256'],
      scope: config.scopes?.join(' ') || '',
    };

    const response = await fetch(registrationUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(registrationRequest),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Client registration failed: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    return (await response.json()) as OAuthClientRegistrationResponse;
  }

  /**
   * Discover OAuth configuration from an MCP server URL.
   *
   * @param mcpServerUrl The MCP server URL
   * @returns OAuth configuration if discovered, null otherwise
   */
  private async discoverOAuthFromMCPServer(
    mcpServerUrl: string,
  ): Promise<MCPOAuthConfig | null> {
    // Use the full URL with path preserved for OAuth discovery
    return OAuthUtils.discoverOAuthConfig(mcpServerUrl);
  }

  /**
   * Generate PKCE parameters for OAuth flow.
   *
   * @returns PKCE parameters including code verifier, challenge, and state
   */
  private generatePKCEParams(): PKCEParams {
    // Generate code verifier (43-128 characters)
    const codeVerifier = crypto.randomBytes(32).toString('base64url');

    // Generate code challenge using SHA256
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    // Generate state for CSRF protection
    const state = crypto.randomBytes(16).toString('base64url');

    return { codeVerifier, codeChallenge, state };
  }

  /**
   * Start and bind a local HTTP server to handle the OAuth callback.
   * Returns the bound port/redirect URI together with the callback promise so
   * callers can perform DCR and build authorization URLs with the actual port.
   */
  private async startCallbackServer(
    expectedState: string,
    binding: CallbackBinding,
  ): Promise<CallbackServerHandle> {
    // Supersede any previously active callback server immediately so the old
    // flow rejects instead of hanging forever, and wait for its listening fd to
    // close before re-binding the same port.
    const generation = ++activeCallbackGeneration;
    await supersedeActiveCallbackServer();
    if (generation !== activeCallbackGeneration) {
      throw new Error(
        'OAuth authentication was superseded by a newer authentication attempt',
      );
    }

    const bindServer = (portToTry: number): Promise<CallbackServerHandle> =>
      new Promise((resolveBind, rejectBind) => {
        let settled = false;
        let bound = false;
        let boundPort = portToTry;
        let resolveCallback!: (value: OAuthAuthorizationResponse) => void;
        let rejectCallback!: (reason?: unknown) => void;

        const waitForCallback = new Promise<OAuthAuthorizationResponse>(
          (resolve, reject) => {
            resolveCallback = resolve;
            rejectCallback = reject;
          },
        );
        // Attach a no-op handler immediately so rejection during async steps
        // before `await waitForCallback` (e.g. DCR or openBrowserSecurely)
        // never triggers an unhandledRejection.
        waitForCallback.catch(() => {});

        const settleResolve = (value: OAuthAuthorizationResponse) => {
          if (settled) {
            return;
          }
          settled = true;
          resolveCallback(value);
        };

        const settleReject = (reason?: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          rejectCallback(reason);
        };

        const server = http.createServer(
          async (req: http.IncomingMessage, res: http.ServerResponse) => {
            try {
              const url = new URL(req.url!, `http://localhost:${boundPort}`);

              if (url.pathname !== binding.callbackPath) {
                res.writeHead(404);
                res.end('Not found');
                return;
              }

              const code = url.searchParams.get('code');
              const state = url.searchParams.get('state');
              const error = url.searchParams.get('error');

              if (!state || state !== expectedState) {
                res.writeHead(400);
                res.end('Invalid state parameter');
                return;
              }

              if (error) {
                res.writeHead(HTTP_OK, {
                  'Content-Type': 'text/html',
                  Connection: 'close',
                });
                res.end(`
              <html>
                <body>
                  <h1>Authentication Failed</h1>
                  <p>Error: ${(error as string).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
                  <p>${((url.searchParams.get('error_description') || '') as string).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
                  <p>You can close this window.</p>
                </body>
              </html>
            `);
                clearActiveCallback(server);
                try {
                  server.close();
                } catch {
                  // Ignore errors when closing callback server
                }
                settleReject(new Error(`OAuth error: ${error}`));
                return;
              }

              if (!code) {
                res.writeHead(400);
                res.end('Missing code parameter');
                return;
              }

              // Send success response to browser
              res.writeHead(HTTP_OK, {
                'Content-Type': 'text/html',
                Connection: 'close',
              });
              res.end(`
            <html>
              <body>
                <h1>Authentication Successful!</h1>
                <p>You can close this window and return to Qwen Code.</p>
                <script>window.close();</script>
              </body>
            </html>
          `);

              clearActiveCallback(server);
              try {
                server.close();
              } catch {
                // Ignore errors when closing callback server
              }
              settleResolve({ code, state });
            } catch (error) {
              clearActiveCallback(server);
              closeServerQuietly(server);
              settleReject(error);
            }
          },
        );

        // Published before listen so a flow that supersedes while this bind is
        // still in flight can wait for the fd instead of racing it into
        // EADDRINUSE against its own superseded sibling.
        let settleBind!: () => void;
        const bindSettled = new Promise<void>((resolve) => {
          settleBind = resolve;
        });

        server.on('error', (error: unknown) => {
          clearActiveCallback(server);
          closeServerQuietly(server);
          settleBind();
          if (!bound) {
            rejectBind(error);
            return;
          }
          settleReject(error);
        });

        activeCallbackServer = server;
        activeBindSettled = bindSettled;

        server.listen({ port: portToTry, host: binding.bindHost }, () => {
          bound = true;
          settleBind();
          if (generation !== activeCallbackGeneration) {
            closeServerQuietly(server);
            rejectBind(
              new Error(
                'OAuth authentication was superseded by a newer authentication attempt',
              ),
            );
            return;
          }
          const address =
            typeof server.address === 'function' ? server.address() : null;
          if (
            address &&
            typeof address === 'object' &&
            typeof address.port === 'number' &&
            address.port > 0
          ) {
            boundPort = address.port;
          }

          debugLogger.debug(
            `OAuth callback server listening on port ${boundPort}`,
          );

          // Track the active server so a newer authentication attempt can
          // supersede and reject this flow cleanly.
          activeCallbackServer = server;
          activeCallbackReject = settleReject;

          const armDeadline = (
            message: string,
          ): ReturnType<typeof setTimeout> => {
            const handle = setTimeout(
              () => {
                clearActiveCallback(server);
                closeServerQuietly(server);
                settleReject(new Error(message));
              },
              5 * 60 * 1000,
            );
            if (activeCallbackServer === server) {
              activeCallbackTimeout = handle;
            } else {
              clearTimeout(handle);
            }
            return handle;
          };

          // Safety net for the setup leg: without it a hung discovery/DCR would
          // leave the listener bound forever. Replaced by the user-facing window
          // once the authorization URL is issued.
          let setupDeadline: ReturnType<typeof setTimeout> | undefined =
            armDeadline('OAuth callback timeout');

          const armCallbackTimeout = (): void => {
            if (settled) {
              return;
            }
            if (setupDeadline !== undefined) {
              clearTimeout(setupDeadline);
              setupDeadline = undefined;
            }
            armDeadline('OAuth callback timeout');
          };

          const redirectUri =
            binding.explicitRedirectUri ??
            `http://localhost:${boundPort}${binding.callbackPath}`;

          const close = (): void => {
            if (settled) {
              clearActiveCallback(server);
              return;
            }
            clearActiveCallback(server);
            closeServerQuietly(server);
          };

          resolveBind({
            port: boundPort,
            redirectUri,
            waitForCallback,
            armCallbackTimeout,
            isActive: () => !settled,
            close,
          });
        });
      });

    try {
      return await bindServer(binding.port);
    } catch (error) {
      if (getErrnoCode(error) === 'EADDRINUSE') {
        if (binding.allowDynamicPortFallback && binding.port !== 0) {
          debugLogger.debug(
            `OAuth callback port ${binding.port} is in use; falling back to an ephemeral loopback port`,
          );
          return await bindServer(0);
        }
        // A public redirectUri is reverse-proxied to the fixed local port, so
        // editing that URI cannot move the port the bind failed on. Only the
        // loopback branch can be retargeted through redirectUri.
        let remedy = `Close the process using port ${binding.port}.`;
        if (binding.explicitRedirectUri) {
          // Already parsed successfully to build this binding.
          const host = new URL(binding.explicitRedirectUri).hostname;
          remedy =
            loopbackBindHost(host) !== null
              ? `Close the process using port ${binding.port}, or point redirectUri at an available port.`
              : `Close the process using local port ${binding.port}; a public redirectUri is reverse-proxied to that fixed local port, so changing the URI does not move it.`;
        }
        throw new Error(
          `OAuth callback port ${binding.port} is already in use (EADDRINUSE). ${remedy}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * Build the authorization URL with PKCE parameters.
   *
   * @param config OAuth configuration
   * @param pkceParams PKCE parameters
   * @param mcpServerUrl The MCP server URL to use as the resource parameter
   * @returns The authorization URL
   */
  private buildAuthorizationUrl(
    config: MCPOAuthConfig,
    pkceParams: PKCEParams,
    mcpServerUrl?: string,
  ): string {
    const redirectUri =
      config.redirectUri ||
      `http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}`;

    const params = new URLSearchParams({
      client_id: config.clientId!,
      response_type: 'code',
      redirect_uri: redirectUri,
      state: pkceParams.state,
      code_challenge: pkceParams.codeChallenge,
      code_challenge_method: 'S256',
    });

    if (config.scopes && config.scopes.length > 0) {
      params.append('scope', config.scopes.join(' '));
    }

    if (config.audiences && config.audiences.length > 0) {
      params.append('audience', config.audiences.join(' '));
    }

    // Add resource parameter for MCP OAuth spec compliance
    // Only add if we have an MCP server URL (indicates MCP OAuth flow, not standard OAuth)
    if (mcpServerUrl) {
      try {
        params.append(
          'resource',
          OAuthUtils.buildResourceParameter(mcpServerUrl),
        );
      } catch (error) {
        debugLogger.warn(
          `Could not add resource parameter: ${getErrorMessage(error)}`,
        );
      }
    }

    const url = new URL(config.authorizationUrl!);
    params.forEach((value, key) => {
      url.searchParams.append(key, value);
    });
    return url.toString();
  }

  /**
   * Exchange authorization code for tokens.
   *
   * @param config OAuth configuration
   * @param code Authorization code
   * @param codeVerifier PKCE code verifier
   * @param mcpServerUrl The MCP server URL to use as the resource parameter
   * @returns The token response
   */
  private async exchangeCodeForToken(
    config: MCPOAuthConfig,
    code: string,
    codeVerifier: string,
    mcpServerUrl?: string,
  ): Promise<OAuthTokenResponse> {
    const redirectUri =
      config.redirectUri ||
      `http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}`;

    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      client_id: config.clientId!,
    });

    if (config.clientSecret) {
      params.append('client_secret', config.clientSecret);
    }

    if (config.audiences && config.audiences.length > 0) {
      params.append('audience', config.audiences.join(' '));
    }

    // Add resource parameter for MCP OAuth spec compliance
    // Only add if we have an MCP server URL (indicates MCP OAuth flow, not standard OAuth)
    if (mcpServerUrl) {
      const resourceUrl = mcpServerUrl;
      try {
        params.append(
          'resource',
          OAuthUtils.buildResourceParameter(resourceUrl),
        );
      } catch (error) {
        debugLogger.warn(
          `Could not add resource parameter: ${getErrorMessage(error)}`,
        );
      }
    }

    const response = await fetch(config.tokenUrl!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json, application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const responseText = await response.text();
    const contentType = response.headers.get('content-type') || '';

    if (!response.ok) {
      const { error, errorDescription } = parseOAuthErrorBody(responseText);
      const errorMessage = error
        ? `Token exchange failed: ${error} - ${errorDescription || 'No description'}`
        : `Token exchange failed: ${response.status} - ${responseText}`;
      throw new Error(errorMessage);
    }

    // Log unexpected content types for debugging
    if (
      !contentType.includes('application/json') &&
      !contentType.includes('application/x-www-form-urlencoded')
    ) {
      debugLogger.warn(
        `Token endpoint returned unexpected content-type: ${contentType}. ` +
          `Expected application/json or application/x-www-form-urlencoded. ` +
          `Will attempt to parse response.`,
      );
    }

    // Try to parse as JSON first, fall back to form-urlencoded
    try {
      return normalizeTokenResponse(
        JSON.parse(responseText) as OAuthTokenResponse,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('Invalid expires_in value')
      ) {
        throw error;
      }
      // Parse form-urlencoded response
      const tokenParams = new URLSearchParams(responseText);
      const accessToken = tokenParams.get('access_token');
      const tokenType = tokenParams.get('token_type') || 'Bearer';
      const expiresIn = tokenParams.get('expires_in');
      const refreshToken = tokenParams.get('refresh_token');
      const scope = tokenParams.get('scope');

      if (!accessToken) {
        // Check for error in response
        const error = tokenParams.get('error');
        const errorDescription = tokenParams.get('error_description');
        throw new Error(
          `Token exchange failed: ${error || 'no_access_token'} - ${errorDescription || responseText}`,
        );
      }

      return {
        access_token: accessToken,
        token_type: tokenType,
        expires_in: parseExpiresIn(expiresIn),
        refresh_token: refreshToken || undefined,
        scope: scope || undefined,
      } as OAuthTokenResponse;
    }
  }

  /**
   * Refresh an access token using a refresh token.
   *
   * @param config OAuth configuration
   * @param refreshToken The refresh token
   * @param tokenUrl The token endpoint URL
   * @param mcpServerUrl The MCP server URL to use as the resource parameter
   * @returns The new token response
   */
  async refreshAccessToken(
    config: MCPOAuthConfig,
    refreshToken: string,
    tokenUrl: string,
    mcpServerUrl?: string,
  ): Promise<OAuthTokenResponse> {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: config.clientId!,
    });

    if (config.clientSecret) {
      params.append('client_secret', config.clientSecret);
    }

    if (config.scopes && config.scopes.length > 0) {
      params.append('scope', config.scopes.join(' '));
    }

    if (config.audiences && config.audiences.length > 0) {
      params.append('audience', config.audiences.join(' '));
    }

    // Add resource parameter for MCP OAuth spec compliance
    // Only add if we have an MCP server URL (indicates MCP OAuth flow, not standard OAuth)
    if (mcpServerUrl) {
      try {
        params.append(
          'resource',
          OAuthUtils.buildResourceParameter(mcpServerUrl),
        );
      } catch (error) {
        debugLogger.warn(
          `Could not add resource parameter: ${getErrorMessage(error)}`,
        );
      }
    }

    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json, application/x-www-form-urlencoded',
      },
      body: params.toString(),
      // This runs under the store-wide refresh lock and the heartbeat keeps that
      // lock fresh indefinitely, so a blackholed endpoint would starve every
      // server's refresh in every process. Bound it below the lock wait budget.
      signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
    });

    const responseText = await response.text();
    const contentType = response.headers.get('content-type') || '';

    if (!response.ok) {
      const { error, errorDescription } = parseOAuthErrorBody(responseText);
      const errorMessage = error
        ? `Token refresh failed: ${error} - ${errorDescription || 'No description'}`
        : `Token refresh failed: ${response.status} - ${responseText}`;
      throw new OAuthTokenRefreshError(errorMessage, {
        status: response.status,
        oauthError: error,
      });
    }

    // Log unexpected content types for debugging
    if (
      !contentType.includes('application/json') &&
      !contentType.includes('application/x-www-form-urlencoded')
    ) {
      debugLogger.warn(
        `Token refresh endpoint returned unexpected content-type: ${contentType}. ` +
          `Expected application/json or application/x-www-form-urlencoded. ` +
          `Will attempt to parse response.`,
      );
    }

    // Some endpoints report an OAuth error with a 200 status. Classify it here,
    // or a permanently dead refresh token would be retried forever as an outage.
    const successStatusError = parseOAuthErrorBody(responseText);
    if (successStatusError.error) {
      throw new OAuthTokenRefreshError(
        `Token refresh failed: ${successStatusError.error} - ${successStatusError.errorDescription || 'No description'}`,
        { status: response.status, oauthError: successStatusError.error },
      );
    }

    // Try to parse as JSON first, fall back to form-urlencoded
    try {
      return normalizeTokenResponse(
        JSON.parse(responseText) as OAuthTokenResponse,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('Invalid expires_in value')
      ) {
        throw error;
      }
      // Parse form-urlencoded response
      const tokenParams = new URLSearchParams(responseText);
      const accessToken = tokenParams.get('access_token');
      const tokenType = tokenParams.get('token_type') || 'Bearer';
      const expiresIn = tokenParams.get('expires_in');
      const refreshToken = tokenParams.get('refresh_token');
      const scope = tokenParams.get('scope');

      if (!accessToken) {
        const { error: oauthError, errorDescription } =
          parseOAuthErrorBody(responseText);
        throw new OAuthTokenRefreshError(
          `Token refresh failed: ${oauthError || 'unknown_error'} - ${errorDescription || responseText}`,
          { status: response.status, oauthError },
        );
      }

      return {
        access_token: accessToken,
        token_type: tokenType,
        expires_in: parseExpiresIn(expiresIn),
        refresh_token: refreshToken || undefined,
        scope: scope || undefined,
      } as OAuthTokenResponse;
    }
  }

  /**
   * Perform the full OAuth authorization code flow with PKCE.
   *
   * @param serverName The name of the MCP server
   * @param config OAuth configuration
   * @param mcpServerUrl Optional MCP server URL for OAuth discovery
   * @param messageHandler Optional handler for displaying user-facing messages
   * @returns The obtained OAuth token
   */
  async authenticate(
    serverName: string,
    config: MCPOAuthConfig,
    mcpServerUrl?: string,
    events?: EventEmitter,
  ): Promise<OAuthToken> {
    // Helper function to display messages through handler or fallback to debugLogger
    const displayMessage = (message: OAuthDisplayPayload) => {
      if (events) {
        events.emit(OAUTH_DISPLAY_MESSAGE_EVENT, message);
      } else {
        if (typeof message === 'string') {
          debugLogger.info(message);
        } else {
          debugLogger.info(
            `[${message.key}]${message.params ? ` ${JSON.stringify(message.params)}` : ''}`,
          );
        }
      }
    };

    const hasPreRegisteredClientId = Boolean(config.clientId);
    let effectiveConfig: MCPOAuthConfig = { ...config };

    // If no authorization URL is provided, try to discover OAuth configuration
    if (!effectiveConfig.authorizationUrl && mcpServerUrl) {
      debugLogger.debug(`Starting OAuth for MCP server "${serverName}"…
✓ No authorization URL; using OAuth discovery`);

      // First check if the server requires authentication via WWW-Authenticate header
      try {
        const headers: HeadersInit = OAuthUtils.isSSEEndpoint(mcpServerUrl)
          ? { Accept: 'text/event-stream' }
          : { Accept: 'application/json' };

        const response = await fetch(mcpServerUrl, {
          method: 'HEAD',
          headers,
        });

        if (response.status === 401 || response.status === 307) {
          const wwwAuthenticate = response.headers.get('www-authenticate');

          if (wwwAuthenticate) {
            const discoveredConfig =
              await OAuthUtils.discoverOAuthFromWWWAuthenticate(
                wwwAuthenticate,
              );
            if (discoveredConfig) {
              // Merge discovered config with existing config, preserving clientId and clientSecret
              effectiveConfig = {
                ...effectiveConfig,
                authorizationUrl: discoveredConfig.authorizationUrl,
                tokenUrl: discoveredConfig.tokenUrl,
                scopes: discoveredConfig.scopes || effectiveConfig.scopes || [],
                registrationUrl:
                  discoveredConfig.registrationUrl ??
                  effectiveConfig.registrationUrl,
                // Preserve existing client credentials
                clientId: effectiveConfig.clientId,
                clientSecret: effectiveConfig.clientSecret,
              };
            }
          }
        }
      } catch (error) {
        debugLogger.debug(
          `Failed to check endpoint for authentication requirements: ${getErrorMessage(error)}`,
        );
      }

      // If we still don't have OAuth config, try the standard discovery
      if (!effectiveConfig.authorizationUrl) {
        const discoveredConfig =
          await this.discoverOAuthFromMCPServer(mcpServerUrl);
        if (discoveredConfig) {
          // Merge discovered config with existing config, preserving clientId and clientSecret
          effectiveConfig = {
            ...effectiveConfig,
            authorizationUrl: discoveredConfig.authorizationUrl,
            tokenUrl: discoveredConfig.tokenUrl,
            scopes: discoveredConfig.scopes || effectiveConfig.scopes || [],
            registrationUrl:
              discoveredConfig.registrationUrl ??
              effectiveConfig.registrationUrl,
            // Preserve existing client credentials
            clientId: effectiveConfig.clientId,
            clientSecret: effectiveConfig.clientSecret,
          };
        } else {
          throw new Error(
            'Failed to discover OAuth configuration from MCP server',
          );
        }
      }
    }

    if (!effectiveConfig.authorizationUrl) {
      if (!effectiveConfig.clientId && !effectiveConfig.registrationUrl) {
        throw new Error(
          'Cannot perform dynamic registration without authorization URL',
        );
      }
      throw new Error(
        'Missing required OAuth configuration after discovery and registration',
      );
    }
    const authorizationUrl = effectiveConfig.authorizationUrl;

    // Generate PKCE parameters and bind the callback server first so DCR, the
    // authorization URL, and the token exchange all share the actual port.
    const pkceParams = this.generatePKCEParams();
    const callbackBinding = resolveCallbackBinding(
      effectiveConfig,
      hasPreRegisteredClientId,
    );
    const callbackServer = await this.startCallbackServer(
      pkceParams.state,
      callbackBinding,
    );

    let code: string;
    try {
      effectiveConfig = {
        ...effectiveConfig,
        redirectUri: callbackServer.redirectUri,
      };

      // If no client ID is provided, try dynamic client registration
      if (!effectiveConfig.clientId) {
        let registrationUrl = effectiveConfig.registrationUrl;

        // If no registration URL was previously discovered, try to discover it
        if (!registrationUrl) {
          const authUrl = new URL(authorizationUrl);
          const serverUrl = `${authUrl.protocol}//${authUrl.host}`;

          debugLogger.debug('→ Attempting dynamic client registration...');

          // Get the authorization server metadata for registration
          const authServerMetadata =
            await OAuthUtils.discoverAuthorizationServerMetadata(serverUrl);

          if (!authServerMetadata) {
            throw new Error(
              'Failed to fetch authorization server metadata for client registration',
            );
          }
          registrationUrl = authServerMetadata.registration_endpoint;
        }

        // Register client if registration endpoint is available
        if (registrationUrl) {
          const clientRegistration = await this.registerClient(
            registrationUrl,
            effectiveConfig,
          );

          effectiveConfig.clientId = clientRegistration.client_id;
          if (clientRegistration.client_secret) {
            effectiveConfig.clientSecret = clientRegistration.client_secret;
          }

          debugLogger.debug('✓ Dynamic client registration successful');
        } else {
          throw new Error(
            'No client ID provided and dynamic registration not supported',
          );
        }
      }

      // Validate configuration
      if (
        !effectiveConfig.clientId ||
        !effectiveConfig.authorizationUrl ||
        !effectiveConfig.tokenUrl
      ) {
        throw new Error(
          'Missing required OAuth configuration after discovery and registration',
        );
      }

      if (callbackServer.isActive()) {
        // The user's 5-minute window starts now, not at bind: discovery and
        // dynamic registration above must not consume it.
        callbackServer.armCallbackTimeout();

        // Build authorization URL
        const authUrl = this.buildAuthorizationUrl(
          effectiveConfig,
          pkceParams,
          mcpServerUrl,
        );

        displayMessage({
          key: 'If the browser does not open, copy and paste this URL into your browser:',
        });
        displayMessage({
          key: 'Make sure to copy the COMPLETE URL - it may wrap across multiple lines.',
        });
        if (events) {
          // UI consumers render the URL from this event (as a clickable OSC 8
          // hyperlink). Avoid also pushing the raw URL through displayMessage —
          // hard-wrapping it inside the message list breaks link detection.
          events.emit(OAUTH_AUTH_URL_EVENT, authUrl.toString());
        } else {
          displayMessage(`\n${authUrl.toString()}\n`);
        }

        // Open browser securely
        try {
          await openBrowserSecurely(authUrl);
        } catch (error) {
          debugLogger.warn(
            `Failed to open browser automatically: ${getErrorMessage(error)}`,
          );
        }
      }

      // Wait for callback
      ({ code } = await callbackServer.waitForCallback);
    } finally {
      callbackServer.close();
    }

    debugLogger.debug(
      '✓ Authorization code received, exchanging for tokens...',
    );

    // Exchange code for tokens
    const tokenResponse = await this.exchangeCodeForToken(
      effectiveConfig,
      code,
      pkceParams.codeVerifier,
      mcpServerUrl,
    );

    // Convert to our token format
    if (!tokenResponse.access_token) {
      throw new Error('No access token received from token endpoint');
    }

    const token: OAuthToken = {
      accessToken: tokenResponse.access_token,
      tokenType: tokenResponse.token_type || 'Bearer',
      refreshToken: tokenResponse.refresh_token,
      scope: tokenResponse.scope,
    };

    const expiresIn = parseExpiresIn(tokenResponse.expires_in);
    if (expiresIn !== undefined) {
      token.expiresAt = Date.now() + expiresIn * 1000;
    }

    // Save token
    try {
      await this.tokenStorage.saveToken(
        serverName,
        token,
        effectiveConfig.clientId,
        effectiveConfig.tokenUrl,
        mcpServerUrl,
      );
      debugLogger.debug('✓ Authentication successful! Token saved.');

      // Verify token was saved
      const savedToken = await this.tokenStorage.getCredentials(serverName);
      if (savedToken && savedToken.token && savedToken.token.accessToken) {
        // Avoid leaking token material; log a short SHA-256 fingerprint instead.
        const tokenFingerprint = crypto
          .createHash('sha256')
          .update(savedToken.token.accessToken)
          .digest('hex')
          .slice(0, 8);
        debugLogger.debug(
          `✓ Token verification successful (fingerprint: ${tokenFingerprint})`,
        );
      } else {
        debugLogger.error(
          'Token verification failed: token not found or invalid after save',
        );
      }
    } catch (saveError) {
      debugLogger.error(`Failed to save token: ${getErrorMessage(saveError)}`);
      throw saveError;
    }

    return token;
  }

  /**
   * Best-effort revocation per RFC 7009, followed by unconditional local
   * credential deletion. Remote failures never block clearing local tokens.
   */
  async revokeAndClearCredentials(
    serverName: string,
    config?: MCPOAuthConfig,
    mcpServerUrl?: string,
  ): Promise<void> {
    let credentials: OAuthCredentials | null = null;
    let readFailed = false;
    try {
      credentials = await this.tokenStorage.getCredentials(serverName);
    } catch (error) {
      readFailed = true;
      debugLogger.debug(
        `Failed to read OAuth credentials for '${serverName}' before revocation: ${getErrorMessage(error)}`,
      );
    }

    if (!credentials && !readFailed) {
      return;
    }

    if (credentials) {
      try {
        await this.revokeRemoteTokens(
          serverName,
          credentials,
          config,
          mcpServerUrl,
        );
      } catch (error) {
        debugLogger.debug(
          `Remote OAuth token revocation failed for '${serverName}': ${getErrorMessage(error)}`,
        );
      }
    }

    await this.tokenStorage.deleteCredentials(serverName);
  }

  private async revokeRemoteTokens(
    serverName: string,
    credentials: OAuthCredentials,
    config?: MCPOAuthConfig,
    mcpServerUrl?: string,
  ): Promise<void> {
    const serverUrl = mcpServerUrl || credentials.mcpServerUrl;
    const tokenUrl = credentials.tokenUrl || config?.tokenUrl;
    const metadata = await this.discoverRevocationMetadata(
      serverUrl,
      config,
      tokenUrl,
    );
    if (!metadata?.revocation_endpoint) {
      debugLogger.debug(
        `No OAuth revocation endpoint discovered for MCP server '${serverName}'; skipping remote token revocation.`,
      );
      return;
    }

    const endpoint = parseSafeOAuthEndpointUrl(metadata.revocation_endpoint);
    if (!endpoint) {
      debugLogger.debug(
        `Ignoring unsafe OAuth revocation endpoint for MCP server '${serverName}'.`,
      );
      return;
    }

    const clientId = config?.clientId || credentials.clientId;
    const clientSecret = config?.clientSecret;
    const supportedAuthMethods =
      metadata.revocation_endpoint_auth_methods_supported ??
      metadata.token_endpoint_auth_methods_supported;

    const tokens: Array<{
      token: string;
      hint: 'refresh_token' | 'access_token';
    }> = [];
    if (credentials.token.refreshToken) {
      tokens.push({
        token: credentials.token.refreshToken,
        hint: 'refresh_token',
      });
    }
    if (credentials.token.accessToken) {
      tokens.push({
        token: credentials.token.accessToken,
        hint: 'access_token',
      });
    }

    for (const { token, hint } of tokens) {
      await this.revokeToken(serverName, endpoint, token, hint, {
        clientId,
        clientSecret,
        supportedAuthMethods,
      });
    }
  }

  private async discoverRevocationMetadata(
    serverUrl: string | undefined,
    config: MCPOAuthConfig | undefined,
    tokenUrl: string | undefined,
  ): Promise<OAuthAuthorizationServerMetadata | null> {
    const signal = AbortSignal.timeout(REVOCATION_DISCOVERY_TIMEOUT_MS);
    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (raw: string | undefined) => {
      if (!raw) {
        return;
      }
      const safe = parseSafeOAuthEndpointUrl(raw);
      if (!safe) {
        return;
      }
      const candidate = safe.toString();
      if (seen.has(candidate)) {
        return;
      }
      seen.add(candidate);
      candidates.push(candidate);
    };

    if (serverUrl) {
      const safeServerUrl = parseSafeOAuthEndpointUrl(serverUrl);
      if (safeServerUrl) {
        const rootUrls = OAuthUtils.buildWellKnownUrls(
          safeServerUrl.toString(),
          false,
        );
        let resourceMetadata = await OAuthUtils.fetchProtectedResourceMetadata(
          rootUrls.protectedResource,
          signal,
        );
        if (!resourceMetadata && safeServerUrl.pathname !== '/') {
          const pathUrls = OAuthUtils.buildWellKnownUrls(
            safeServerUrl.toString(),
            true,
          );
          resourceMetadata = await OAuthUtils.fetchProtectedResourceMetadata(
            pathUrls.protectedResource,
            signal,
          );
        }
        for (const authorizationServer of resourceMetadata?.authorization_servers ??
          []) {
          addCandidate(authorizationServer);
        }
        addCandidate(safeServerUrl.toString());
      }
    }

    for (const endpoint of [
      config?.authorizationUrl,
      config?.tokenUrl,
      tokenUrl,
    ]) {
      if (!endpoint) {
        continue;
      }
      const safe = parseSafeOAuthEndpointUrl(endpoint);
      if (safe) {
        addCandidate(`${safe.protocol}//${safe.host}`);
      }
    }

    for (const candidate of candidates) {
      const metadata = await OAuthUtils.discoverAuthorizationServerMetadata(
        candidate,
        signal,
      );
      if (metadata?.revocation_endpoint) {
        return metadata;
      }
    }

    return null;
  }

  private async revokeToken(
    serverName: string,
    endpoint: URL,
    token: string,
    tokenTypeHint: 'refresh_token' | 'access_token',
    client: {
      clientId?: string;
      clientSecret?: string;
      supportedAuthMethods?: string[];
    },
  ): Promise<void> {
    try {
      const params = new URLSearchParams({
        token,
        token_type_hint: tokenTypeHint,
      });
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      };

      if (client.clientId) {
        const authMethod = selectRevocationClientAuthMethod(
          client.supportedAuthMethods,
          Boolean(client.clientSecret),
        );
        if (authMethod === 'client_secret_basic' && client.clientSecret) {
          const encodedId = encodeClientCredentialComponent(client.clientId);
          const encodedSecret = encodeClientCredentialComponent(
            client.clientSecret,
          );
          headers['Authorization'] =
            `Basic ${Buffer.from(`${encodedId}:${encodedSecret}`).toString('base64')}`;
        } else if (authMethod === 'client_secret_post' && client.clientSecret) {
          params.set('client_id', client.clientId);
          params.set('client_secret', client.clientSecret);
        } else {
          params.set('client_id', client.clientId);
        }
      }

      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: params.toString(),
        signal: AbortSignal.timeout(REVOCATION_FETCH_TIMEOUT_MS),
      });
      try {
        await response.text?.();
      } catch {
        // Response body is not needed for a best-effort revocation.
      }

      if (!response.ok) {
        debugLogger.debug(
          `OAuth revocation endpoint for MCP server '${serverName}' returned ${response.status} for ${tokenTypeHint}.`,
        );
      } else {
        debugLogger.debug(
          `Revoked ${tokenTypeHint} for MCP server '${serverName}'.`,
        );
      }
    } catch (error) {
      debugLogger.debug(
        `OAuth revocation request (${tokenTypeHint}) failed for MCP server '${serverName}': ${getErrorMessage(error)}`,
      );
    }
  }

  private async refreshTokenWithLock(
    serverName: string,
    config: MCPOAuthConfig,
    needsRefresh: (token: OAuthToken) => boolean,
    options?: GetValidTokenOptions,
  ): Promise<string | null> {
    const reportFailure = (kind: OAuthRefreshFailureKind): void => {
      options?.onRefreshFailure?.(kind);
    };
    try {
      return await withMcpOAuthRefreshLock(
        // The store is one file rewritten in full, so two servers refreshing
        // concurrently must share one lock or the later writer drops the
        // earlier writer's rotated credentials.
        Storage.getMcpOAuthTokensPath(),
        async () => {
          // Double-check after acquiring the cross-process lock: a peer process
          // may already have refreshed and persisted a new token.
          const latestCredentials =
            await this.tokenStorage.getCredentials(serverName);
          if (!latestCredentials) {
            return null;
          }

          const latestToken = latestCredentials.token;
          if (!needsRefresh(latestToken)) {
            debugLogger.debug(
              `Returning token refreshed by another process for server: ${serverName}`,
            );
            return latestToken.accessToken;
          }

          const attemptedRefreshToken = latestToken.refreshToken;
          const effectiveClientId =
            config.clientId || latestCredentials.clientId;
          const tokenUrl = latestCredentials.tokenUrl || config.tokenUrl;
          if (!attemptedRefreshToken || !effectiveClientId || !tokenUrl) {
            reportFailure('revoked');
            return null;
          }

          try {
            debugLogger.info(
              `Refreshing expired token for MCP server: ${serverName}`,
            );

            const newTokenResponse = await this.refreshAccessToken(
              { ...config, clientId: effectiveClientId },
              attemptedRefreshToken,
              tokenUrl,
              latestCredentials.mcpServerUrl,
            );

            if (!newTokenResponse.access_token) {
              throw new Error(
                'No access token received from token refresh endpoint',
              );
            }

            // Update stored token
            const newToken: OAuthToken = {
              accessToken: newTokenResponse.access_token,
              tokenType: newTokenResponse.token_type,
              refreshToken:
                newTokenResponse.refresh_token || attemptedRefreshToken,
              scope: newTokenResponse.scope || latestToken.scope,
            };

            const expiresIn = parseExpiresIn(newTokenResponse.expires_in);
            if (expiresIn !== undefined) {
              newToken.expiresAt = Date.now() + expiresIn * 1000;
            }

            // An interactive re-authentication does not take this lock, so a
            // newer generation may have landed while the endpoint was answering.
            // Writing our response would discard it and, on a rotating IdP,
            // consume a refresh token the re-auth already invalidated.
            const beforeWrite =
              await this.tokenStorage.getCredentials(serverName);
            if (
              !isSameGeneration(
                beforeWrite?.token,
                latestToken,
                attemptedRefreshToken,
              )
            ) {
              if (beforeWrite && !needsRefresh(beforeWrite.token)) {
                debugLogger.info(
                  `Keeping credentials written during refresh for MCP server: ${serverName}`,
                );
                return beforeWrite.token.accessToken;
              }
              reportFailure('revoked');
              return null;
            }

            await this.tokenStorage.saveToken(
              serverName,
              newToken,
              effectiveClientId,
              tokenUrl,
              latestCredentials.mcpServerUrl,
            );

            return newToken.accessToken;
          } catch (error) {
            debugLogger.error(
              `Failed to refresh token: ${getErrorMessage(error)}`,
            );
            if (isNonRecoverableRefreshError(error)) {
              // Compare-before-delete against the whole generation this attempt
              // started from: a non-rotating IdP keeps the same refresh token,
              // so the refresh token alone cannot identify an untouched store.
              let currentToken: OAuthToken | undefined;
              try {
                currentToken = (
                  await this.tokenStorage.getCredentials(serverName)
                )?.token;
              } catch (readError) {
                // The endpoint already told us the grant is dead. Letting this
                // read unwind into the outer catch would report 'transient'
                // and never ask the user to re-authorize.
                debugLogger.warn(
                  `Could not re-read credentials before deleting for MCP server ${serverName}: ${getErrorMessage(readError)}`,
                );
                reportFailure('revoked');
                return null;
              }
              if (
                isSameGeneration(
                  currentToken,
                  latestToken,
                  attemptedRefreshToken,
                )
              ) {
                try {
                  await this.tokenStorage.deleteCredentials(serverName);
                } catch (deleteError) {
                  // The endpoint already declared the grant dead; a backend
                  // that throws on delete must not demote that verdict to
                  // 'transient' and keep retrying the revoked grant.
                  debugLogger.warn(
                    `Could not delete revoked OAuth credentials for MCP server ${serverName}: ${getErrorMessage(deleteError)}`,
                  );
                }
              } else if (currentToken && !needsRefresh(currentToken)) {
                debugLogger.info(
                  `Preserving freshly rotated OAuth credentials for MCP server: ${serverName}`,
                );
                return currentToken.accessToken;
              }
              reportFailure('revoked');
            } else {
              reportFailure('transient');
            }
            return null;
          }
        },
        options?.lock,
      );
    } catch (error) {
      // Lock contention and lock-infrastructure failures (EACCES/EROFS/ENOTDIR
      // on the lock directory, EMFILE, …) must degrade to "no token" rather than
      // reject: getValidToken() promises a token or null, and the rejecting
      // promise would otherwise be handed to every coalesced caller.
      debugLogger.warn(
        `MCP OAuth refresh for '${serverName}' failed before reaching the token endpoint: ${getErrorMessage(error)}`,
      );
      // This recovery read can itself throw (corrupt token file, unavailable
      // keychain). Letting it escape would reject the very promise every
      // coalesced caller awaits, which is what this catch exists to prevent.
      try {
        const currentCredentials =
          await this.tokenStorage.getCredentials(serverName);
        if (currentCredentials && !needsRefresh(currentCredentials.token)) {
          return currentCredentials.token.accessToken;
        }
      } catch (recoveryError) {
        debugLogger.warn(
          `Could not re-read OAuth credentials for '${serverName}' after a refresh lock failure: ${getErrorMessage(recoveryError)}`,
        );
      }
      reportFailure('transient');
      return null;
    }
  }

  /**
   * Get a valid access token for an MCP server, refreshing if necessary.
   *
   * @param serverName The name of the MCP server
   * @param config OAuth configuration
   * @param options Optional refresh controls (e.g. forcing refresh after 401)
   * @returns A valid access token or null if not authenticated
   */
  async getValidToken(
    serverName: string,
    config: MCPOAuthConfig,
    options?: GetValidTokenOptions,
  ): Promise<string | null> {
    debugLogger.debug(`Getting valid token for server: ${serverName}`);
    const credentials =
      options?.credentials !== undefined
        ? options.credentials
        : await this.tokenStorage.getCredentials(serverName);

    if (!credentials) {
      debugLogger.debug(`No credentials found for server: ${serverName}`);
      return null;
    }

    const needsRefresh = (token: OAuthToken): boolean =>
      this.tokenStorage.isTokenExpired(token) ||
      (options?.forceRefreshIfTokenMatches !== undefined &&
        token.accessToken === options.forceRefreshIfTokenMatches);

    const { token } = credentials;
    debugLogger.debug(
      `Found token for server: ${serverName}, expired: ${this.tokenStorage.isTokenExpired(token)}`,
    );

    if (!needsRefresh(token)) {
      debugLogger.debug(`Returning valid token for server: ${serverName}`);
      return token.accessToken;
    }

    const effectiveClientId = config.clientId || credentials.clientId;
    const tokenUrl = credentials.tokenUrl || config.tokenUrl;
    if (!token.refreshToken || !effectiveClientId || !tokenUrl) {
      options?.onRefreshFailure?.('revoked');
      return null;
    }

    const dedupeKey = getRefreshDedupeKey(serverName);
    const existingRefresh = inFlightRefreshes.get(dedupeKey);
    if (existingRefresh) {
      const reusedToken = await existingRefresh.promise;
      if (
        options?.forceRefreshIfTokenMatches === undefined ||
        reusedToken !== options.forceRefreshIfTokenMatches
      ) {
        if (reusedToken === null && existingRefresh.failureKind) {
          options?.onRefreshFailure?.(existingRefresh.failureKind);
        }
        return reusedToken;
      }
    }

    const entry: InFlightRefresh = { promise: Promise.resolve(null) };
    const refreshPromise = this.refreshTokenWithLock(
      serverName,
      config,
      needsRefresh,
      {
        ...options,
        onRefreshFailure: (kind) => {
          entry.failureKind = kind;
          options?.onRefreshFailure?.(kind);
        },
      },
    ).finally(() => {
      if (inFlightRefreshes.get(dedupeKey) === entry) {
        inFlightRefreshes.delete(dedupeKey);
      }
    });
    entry.promise = refreshPromise;
    inFlightRefreshes.set(dedupeKey, entry);
    return await refreshPromise;
  }
}
