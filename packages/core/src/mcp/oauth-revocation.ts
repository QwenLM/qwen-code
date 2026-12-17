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

function normalizeOrigin(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = parseSafeOAuthEndpointUrl(raw);
  return parsed ? `${parsed.protocol}//${parsed.host}` : undefined;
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

async function discoverRevocationMetadata(
  serverUrl: string | undefined,
  storedTokenUrl: string | undefined,
  config: MCPOAuthConfig | undefined,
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
    storedTokenUrl,
    config?.authorizationUrl,
    config?.tokenUrl,
  ]) {
    const origin = normalizeOrigin(endpoint);
    if (origin) {
      addCandidate(origin);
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

/**
 * Best-effort RFC 7009 remote token revocation bound to the stored credential's
 * recorded issuer. A repointed server URL or mismatched client configuration
 * never receives tokens issued for another endpoint or client.
 */
export async function revokeMcpRemoteTokens(
  serverName: string,
  credentials: OAuthCredentials,
  config?: MCPOAuthConfig,
  mcpServerUrl?: string,
): Promise<void> {
  const storedServerUrl = normalizeEndpointUrl(credentials.mcpServerUrl);
  const configuredServerUrl = normalizeEndpointUrl(mcpServerUrl);
  const serverUrlMatches =
    !storedServerUrl ||
    !configuredServerUrl ||
    storedServerUrl === configuredServerUrl;

  const storedTokenOrigin = normalizeOrigin(credentials.tokenUrl);
  const configuredTokenOrigin = normalizeOrigin(config?.tokenUrl);
  const tokenOriginMatches =
    !storedTokenOrigin ||
    !configuredTokenOrigin ||
    storedTokenOrigin === configuredTokenOrigin;

  const configBoundToCredential = serverUrlMatches && tokenOriginMatches;
  const discoveryServerUrl =
    credentials.mcpServerUrl ||
    (configBoundToCredential ? mcpServerUrl : undefined);
  const boundConfig = configBoundToCredential ? config : undefined;

  const metadata = await discoverRevocationMetadata(
    discoveryServerUrl,
    credentials.tokenUrl,
    boundConfig,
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

  const clientId = credentials.clientId || boundConfig?.clientId;
  const clientIdMatches =
    !credentials.clientId ||
    !boundConfig?.clientId ||
    credentials.clientId === boundConfig.clientId;
  const clientSecret = clientIdMatches ? boundConfig?.clientSecret : undefined;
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
    await revokeSingleToken(serverName, endpoint, token, hint, {
      clientId,
      clientSecret,
      supportedAuthMethods,
    });
  }
}
