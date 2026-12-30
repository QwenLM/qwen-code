/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { URL } from 'node:url';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import type { MCPOAuthConfig } from './oauth-provider.js';
import {
  OAuthUtils,
  type OAuthAuthorizationServerMetadata,
} from './oauth-utils.js';
import type { OAuthCredentials } from './token-storage/types.js';

const debugLogger = createDebugLogger('MCP_OAUTH');

const REVOCATION_DISCOVERY_TIMEOUT_MS = 5_000;
const REVOCATION_FETCH_TIMEOUT_MS = 5_000;
const IPV4_LOOPBACK = /^127(?:\.\d{1,3}){3}$/;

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

function normalizeEndpointUrl(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeIssuerUrl(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = parseSafeOAuthEndpointUrl(raw);
  if (!parsed) {
    return undefined;
  }
  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  return parsed.toString();
}

function isPathWithin(childPath: string, parentPath: string): boolean {
  const parent = parentPath.replace(/\/+$/, '');
  if (!parent) {
    return true;
  }
  const child = childPath.replace(/\/+$/, '');
  return child === parent || child.startsWith(`${parent}/`);
}

function endpointBelongsToIssuer(
  endpoint: URL,
  issuer: URL,
  storedTokenUrl: URL | undefined,
): boolean {
  const allowedOrigins = new Set([issuer.origin]);
  if (storedTokenUrl) {
    allowedOrigins.add(storedTokenUrl.origin);
  }
  if (!allowedOrigins.has(endpoint.origin)) {
    return false;
  }
  if (
    issuer.pathname !== '/' &&
    !isPathWithin(endpoint.pathname, issuer.pathname)
  ) {
    return false;
  }
  return true;
}

function validateMetadataForIssuer(
  metadata: OAuthAuthorizationServerMetadata | null,
  candidateIssuer: string,
  storedTokenUrl: URL | undefined,
): OAuthAuthorizationServerMetadata | null {
  if (!metadata) {
    return null;
  }
  const issuer = parseSafeOAuthEndpointUrl(metadata.issuer ?? '');
  if (
    !issuer ||
    normalizeIssuerUrl(metadata.issuer) !== normalizeIssuerUrl(candidateIssuer)
  ) {
    return null;
  }
  if (storedTokenUrl) {
    if (!metadata.token_endpoint) {
      return null;
    }
    if (
      normalizeEndpointUrl(metadata.token_endpoint) !==
      normalizeEndpointUrl(storedTokenUrl.toString())
    ) {
      return null;
    }
  }
  const endpoint = parseSafeOAuthEndpointUrl(
    metadata.revocation_endpoint ?? '',
  );
  if (!endpoint) {
    return null;
  }
  if (!endpointBelongsToIssuer(endpoint, issuer, storedTokenUrl)) {
    return null;
  }
  return metadata;
}

function issuerCandidatesFromTokenUrl(tokenUrl: URL): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: URL) => {
    const normalized = normalizeIssuerUrl(candidate.toString());
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    candidates.push(normalized);
  };
  add(new URL('/', tokenUrl.origin));
  const segments = tokenUrl.pathname.split('/').filter(Boolean);
  for (let i = 1; i < segments.length; i += 1) {
    add(new URL(`/${segments.slice(0, i).join('/')}`, tokenUrl.origin));
  }
  return candidates;
}

async function discoverFromStoredTokenUrl(
  tokenUrl: URL,
  signal: AbortSignal,
): Promise<OAuthAuthorizationServerMetadata | null> {
  for (const candidate of issuerCandidatesFromTokenUrl(tokenUrl)) {
    if (signal.aborted) {
      return null;
    }
    const metadata = await OAuthUtils.discoverAuthorizationServerMetadata(
      candidate,
      signal,
    );
    const validated = validateMetadataForIssuer(metadata, candidate, tokenUrl);
    if (validated?.revocation_endpoint) {
      return validated;
    }
  }
  return null;
}

async function discoverFromStoredServerUrl(
  serverUrl: URL,
  signal: AbortSignal,
): Promise<OAuthAuthorizationServerMetadata | null> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (raw: string | undefined) => {
    const safe = parseSafeOAuthEndpointUrl(raw ?? '');
    if (!safe || safe.origin !== serverUrl.origin) {
      return;
    }
    const normalized = normalizeIssuerUrl(safe.toString());
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    candidates.push(normalized);
  };

  const rootUrls = OAuthUtils.buildWellKnownUrls(serverUrl.toString(), false);
  let resourceMetadata = await OAuthUtils.fetchProtectedResourceMetadata(
    rootUrls.protectedResource,
    signal,
  );
  if (!resourceMetadata && serverUrl.pathname !== '/') {
    const pathUrls = OAuthUtils.buildWellKnownUrls(serverUrl.toString(), true);
    resourceMetadata = await OAuthUtils.fetchProtectedResourceMetadata(
      pathUrls.protectedResource,
      signal,
    );
  }
  for (const authorizationServer of resourceMetadata?.authorization_servers ??
    []) {
    addCandidate(authorizationServer);
  }
  addCandidate(new URL('/', serverUrl.origin).toString());

  for (const candidate of candidates) {
    if (signal.aborted) {
      return null;
    }
    const metadata = await OAuthUtils.discoverAuthorizationServerMetadata(
      candidate,
      signal,
    );
    const validated = validateMetadataForIssuer(metadata, candidate, undefined);
    if (validated?.revocation_endpoint) {
      return validated;
    }
  }
  return null;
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

async function revokeSingleToken(
  serverName: string,
  endpoint: URL,
  token: string,
  tokenTypeHint: 'refresh_token' | 'access_token',
  client: {
    clientId?: string;
    clientSecret?: string;
    supportedAuthMethods?: string[];
  },
  signal: AbortSignal,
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
      signal,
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

/**
 * Best-effort RFC 7009 remote token revocation bound to the stored credential's
 * recorded issuer. Discovery only uses anchors recorded in the stored
 * credential (the stored token URL, or a same-origin protected resource server
 * when no token URL was recorded); a repointed or mismatched config never
 * contributes discovery candidates or a client secret.
 */
export async function revokeMcpRemoteTokens(
  serverName: string,
  credentials: OAuthCredentials,
  config?: MCPOAuthConfig,
  mcpServerUrl?: string,
  projectUrlTemplate?: string,
): Promise<void> {
  const storedTokenUrl = parseSafeOAuthEndpointUrl(credentials.tokenUrl ?? '');
  const storedServerUrl = parseSafeOAuthEndpointUrl(
    credentials.mcpServerUrl ?? '',
  );
  if (!storedTokenUrl && !storedServerUrl) {
    debugLogger.debug(
      `Stored OAuth credentials for MCP server '${serverName}' have no recorded issuer URL; skipping remote token revocation.`,
    );
    return;
  }

  const storedServerUrlNorm = storedServerUrl
    ? normalizeEndpointUrl(storedServerUrl.toString())
    : undefined;
  const storedTokenUrlNorm = storedTokenUrl
    ? normalizeEndpointUrl(storedTokenUrl.toString())
    : undefined;
  const configuredServerUrlNorm = normalizeEndpointUrl(mcpServerUrl);
  const templateUrlNorm = normalizeEndpointUrl(projectUrlTemplate);
  const configuredTokenUrlNorm = normalizeEndpointUrl(config?.tokenUrl);
  // Older project logins could store a template that is not itself a URL.
  const matchesLiteralTemplate =
    projectUrlTemplate !== undefined &&
    projectUrlTemplate === credentials.mcpServerUrl;
  const serverUrlMatches =
    matchesLiteralTemplate ||
    (configuredServerUrlNorm === undefined &&
      projectUrlTemplate === undefined) ||
    (storedServerUrlNorm !== undefined &&
      (configuredServerUrlNorm === storedServerUrlNorm ||
        templateUrlNorm === storedServerUrlNorm));
  const tokenUrlMatches =
    configuredTokenUrlNorm === undefined ||
    (storedTokenUrlNorm !== undefined &&
      configuredTokenUrlNorm === storedTokenUrlNorm);
  const boundConfig = serverUrlMatches && tokenUrlMatches ? config : undefined;

  const discoverySignal = AbortSignal.timeout(REVOCATION_DISCOVERY_TIMEOUT_MS);
  const metadata = storedTokenUrl
    ? await discoverFromStoredTokenUrl(storedTokenUrl, discoverySignal)
    : await discoverFromStoredServerUrl(storedServerUrl!, discoverySignal);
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

  const clientId = credentials.clientId ?? boundConfig?.clientId;
  const clientSecret =
    credentials.clientId !== undefined &&
    boundConfig?.clientId === credentials.clientId
      ? boundConfig?.clientSecret
      : undefined;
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
  if (tokens.length === 0) {
    return;
  }

  const revocationSignal = AbortSignal.timeout(REVOCATION_FETCH_TIMEOUT_MS);
  await Promise.allSettled(
    tokens.map(({ token, hint }) =>
      revokeSingleToken(
        serverName,
        endpoint,
        token,
        hint,
        {
          clientId,
          clientSecret,
          supportedAuthMethods,
        },
        revocationSignal,
      ),
    ),
  );
}
