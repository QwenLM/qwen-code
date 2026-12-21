/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LookupAddress, LookupOptions } from 'node:dns';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { Agent } from 'undici';
import { DEFAULT_OPENAI_BASE_URL } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/constants.js';
import { AUTH_ENV_MAPPINGS } from '@qwen-code/qwen-code-core/models/constants.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { findModelConfiguration } from './model-configuration.js';
import { isBlockedAuthProviderHost } from './server/auth-provider-helpers.js';

export type ModelConnectionProbeCode =
  | 'ok'
  | 'missing_credential'
  | 'invalid_base_url'
  | 'blocked_host'
  | 'unsupported_protocol'
  | 'auth_failed'
  | 'not_found'
  | 'rate_limited'
  | 'timeout'
  | 'network_error'
  | 'http_error';

export interface ModelConnectionProbeResult {
  ok: boolean;
  code: ModelConnectionProbeCode;
  httpStatus?: number;
  latencyMs?: number;
  endpoint?: string;
  envKey?: string;
  message: string;
}

export interface ProbeModelConnectionOptions {
  env: Readonly<Record<string, string | undefined>>;
  allowPrivateBaseUrl: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  lookupHost?: (
    hostname: string,
  ) => Promise<ReadonlyArray<{ address: string; family?: number }>>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
const ANTHROPIC_API_VERSION = '2023-06-01';
const UNRESOLVED_ENV_PLACEHOLDER_PATTERN =
  /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;

function isMatchingAuthFamily(
  selectedType: string | undefined,
  authType: string,
): boolean {
  if (!selectedType) return true;
  if (selectedType === authType) return true;
  return (
    (selectedType === AuthType.USE_OPENAI ||
      selectedType === AuthType.USE_OPENAI_RESPONSES) &&
    (authType === AuthType.USE_OPENAI ||
      authType === AuthType.USE_OPENAI_RESPONSES)
  );
}

export function resolveDefaultBaseUrl(
  authType: string,
  loaded: LoadedSettings,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const selectedType = loaded.merged.security?.auth?.selectedType;
  const envKeys =
    AUTH_ENV_MAPPINGS[authType as keyof typeof AUTH_ENV_MAPPINGS]?.baseUrl ??
    [];
  for (const key of envKeys) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  const authBaseUrl = isMatchingAuthFamily(selectedType, authType)
    ? loaded.merged.security?.auth?.baseUrl?.trim()
    : undefined;
  if (authBaseUrl) return authBaseUrl;
  switch (authType) {
    case AuthType.USE_OPENAI:
    case AuthType.USE_OPENAI_RESPONSES:
      return DEFAULT_OPENAI_BASE_URL;
    case AuthType.USE_ANTHROPIC:
      return DEFAULT_ANTHROPIC_BASE_URL;
    case AuthType.USE_GEMINI:
      return DEFAULT_GEMINI_BASE_URL;
    default:
      return undefined;
  }
}

function buildProbeTarget(
  authType: string,
  parsedBaseUrl: URL,
  apiKey: string | undefined,
): { url: string; endpoint: string; headers: Record<string, string> } | null {
  const base = parsedBaseUrl.toString().replace(/\/$/, '');
  const trimmedPath = parsedBaseUrl.pathname.replace(/\/$/, '');

  if (
    authType === AuthType.USE_OPENAI ||
    authType === AuthType.USE_OPENAI_RESPONSES
  ) {
    const url = trimmedPath.endsWith('/models')
      ? base
      : trimmedPath === ''
        ? `${base}/v1/models`
        : `${base}/models`;
    const parsedTarget = new URL(url);
    return {
      url,
      endpoint: `${parsedTarget.origin}${parsedTarget.pathname}`,
      headers: {
        Accept: 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
    };
  }

  if (authType === AuthType.USE_ANTHROPIC) {
    const url = trimmedPath.endsWith('/models')
      ? base
      : trimmedPath.endsWith('/v1')
        ? `${base}/models`
        : `${base}/v1/models`;
    const parsedTarget = new URL(url);
    return {
      url,
      endpoint: `${parsedTarget.origin}${parsedTarget.pathname}`,
      headers: {
        Accept: 'application/json',
        'anthropic-version': ANTHROPIC_API_VERSION,
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
    };
  }

  if (authType === AuthType.USE_GEMINI) {
    const url = trimmedPath.endsWith('/models')
      ? base
      : trimmedPath.endsWith('/v1beta') || trimmedPath.endsWith('/v1')
        ? `${base}/models`
        : `${base}/v1beta/models`;
    const parsedTarget = new URL(url);
    return {
      url,
      endpoint: `${parsedTarget.origin}${parsedTarget.pathname}`,
      headers: {
        Accept: 'application/json',
        ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
      },
    };
  }

  return null;
}

function isSupportedProbeProtocol(authType: string): boolean {
  return (
    authType === AuthType.USE_OPENAI ||
    authType === AuthType.USE_OPENAI_RESPONSES ||
    authType === AuthType.USE_ANTHROPIC ||
    authType === AuthType.USE_GEMINI
  );
}

function extractSafeNetworkErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as {
    code?: unknown;
    cause?: { code?: unknown } | undefined;
  };
  const code =
    typeof record.cause?.code === 'string'
      ? record.cause.code
      : typeof record.code === 'string'
        ? record.code
        : undefined;
  return code;
}

function formatSafeNetworkError(code: string | undefined): string {
  switch (code) {
    case 'ECONNREFUSED':
      return 'Connection refused by endpoint host (ECONNREFUSED).';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Could not resolve endpoint hostname (${code}).`;
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
      return 'Connection timed out while contacting endpoint.';
    case 'ECONNRESET':
      return 'Connection was reset by endpoint host (ECONNRESET).';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `Endpoint host is unreachable (${code}).`;
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'CERT_HAS_EXPIRED':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return `TLS certificate verification failed (${code}).`;
    default:
      if (code && /^(?:ERR_TLS_|CERT_)[A-Z0-9_]+$/.test(code)) {
        return `TLS connection failed (${code}).`;
      }
      return 'Unable to reach endpoint due to a network error.';
  }
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

export async function probeModelConfigurationConnection(
  loaded: LoadedSettings,
  key: string,
  options: ProbeModelConnectionOptions,
): Promise<ModelConnectionProbeResult | undefined> {
  const match = findModelConfiguration(loaded, key);
  if (!match) return undefined;

  const { authType, model } = match;
  if (!isSupportedProbeProtocol(authType)) {
    return {
      ok: false,
      code: 'unsupported_protocol',
      message:
        'Connection test is only supported for OpenAI, Anthropic, and Gemini API-key models.',
    };
  }

  const rawBaseUrl =
    model.baseUrl?.trim() ||
    resolveDefaultBaseUrl(authType, loaded, options.env);
  if (!rawBaseUrl) {
    return {
      ok: false,
      code: 'invalid_base_url',
      message: 'No valid endpoint base URL is configured for this model.',
    };
  }

  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(rawBaseUrl);
  } catch {
    return {
      ok: false,
      code: 'invalid_base_url',
      message: 'Endpoint base URL is invalid.',
    };
  }

  if (
    (parsedBaseUrl.protocol !== 'http:' &&
      parsedBaseUrl.protocol !== 'https:') ||
    parsedBaseUrl.username ||
    parsedBaseUrl.password ||
    parsedBaseUrl.search ||
    parsedBaseUrl.hash
  ) {
    return {
      ok: false,
      code: 'invalid_base_url',
      message:
        'Endpoint URL must be http(s) without embedded credentials, query parameters, or fragments.',
    };
  }

  const isPrivateHost = isBlockedAuthProviderHost(parsedBaseUrl.hostname);
  if (!options.allowPrivateBaseUrl && isPrivateHost) {
    return {
      ok: false,
      code: 'blocked_host',
      endpoint: `${parsedBaseUrl.origin}${parsedBaseUrl.pathname}`,
      message:
        'Connections to local or private network hosts are blocked by server policy.',
    };
  }

  // Resolve credentials strictly from the target runtime environment.
  let apiKey: string | undefined;
  const configuredEnvKey =
    typeof model.envKey === 'string' && model.envKey.trim().length > 0
      ? model.envKey.trim()
      : undefined;

  const inlineApiKey = (model as { apiKey?: unknown }).apiKey;
  if (configuredEnvKey) {
    const resolvedEnvValue = options.env[configuredEnvKey]?.trim();
    if (!resolvedEnvValue) {
      return {
        ok: false,
        code: 'missing_credential',
        envKey: configuredEnvKey,
        endpoint: `${parsedBaseUrl.origin}${parsedBaseUrl.pathname}`,
        message: `Environment variable ${configuredEnvKey} is not set.`,
      };
    }
    apiKey = resolvedEnvValue;
  } else if (
    typeof inlineApiKey === 'string' &&
    inlineApiKey.trim().length > 0 &&
    !UNRESOLVED_ENV_PLACEHOLDER_PATTERN.test(inlineApiKey.trim())
  ) {
    apiKey = inlineApiKey.trim();
  } else {
    const defaultEnvKeys =
      AUTH_ENV_MAPPINGS[authType as keyof typeof AUTH_ENV_MAPPINGS]?.apiKey ??
      [];
    for (const envName of defaultEnvKeys) {
      const candidate = options.env[envName]?.trim();
      if (candidate) {
        apiKey = candidate;
        break;
      }
    }
    if (
      !apiKey &&
      isMatchingAuthFamily(loaded.merged.security?.auth?.selectedType, authType)
    ) {
      const authApiKey = loaded.merged.security?.auth?.apiKey?.trim();
      if (authApiKey && !UNRESOLVED_ENV_PLACEHOLDER_PATTERN.test(authApiKey)) {
        apiKey = authApiKey;
      }
    }
    if (!apiKey && !isPrivateHost) {
      const expectedEnvKey = defaultEnvKeys[0];
      return {
        ok: false,
        code: 'missing_credential',
        ...(expectedEnvKey ? { envKey: expectedEnvKey } : {}),
        endpoint: `${parsedBaseUrl.origin}${parsedBaseUrl.pathname}`,
        message: expectedEnvKey
          ? `No API key is configured (set ${expectedEnvKey} or configure envKey).`
          : 'No API key is configured for this model.',
      };
    }
  }

  const probeTarget = buildProbeTarget(authType, parsedBaseUrl, apiKey);
  if (!probeTarget) {
    return {
      ok: false,
      code: 'unsupported_protocol',
      message: 'Connection test is not supported for this protocol.',
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (options.signal) signals.push(options.signal);
  const combinedSignal = AbortSignal.any(signals);

  const bareHost =
    parsedBaseUrl.hostname.startsWith('[') &&
    parsedBaseUrl.hostname.endsWith(']')
      ? parsedBaseUrl.hostname.slice(1, -1)
      : parsedBaseUrl.hostname;
  const shouldLookupDns =
    !options.allowPrivateBaseUrl &&
    net.isIP(bareHost) === 0 &&
    (options.lookupHost !== undefined || options.fetchImpl === undefined);

  let validatedRecords: ReadonlyArray<{ address: string; family?: number }> =
    [];
  if (shouldLookupDns) {
    const lookup =
      options.lookupHost ??
      ((hostname: string) => dns.lookup(hostname, { all: true }));
    try {
      validatedRecords = await Promise.race([
        lookup(bareHost),
        new Promise<never>((_, reject) => {
          if (combinedSignal.aborted) {
            reject(combinedSignal.reason);
            return;
          }
          combinedSignal.addEventListener(
            'abort',
            () => reject(combinedSignal.reason),
            { once: true },
          );
        }),
      ]);
    } catch (error) {
      if (isTimeoutError(error)) {
        return {
          ok: false,
          code: 'timeout',
          endpoint: probeTarget.endpoint,
          message: 'Connection timed out while resolving endpoint hostname.',
        };
      }
      return {
        ok: false,
        code: 'network_error',
        endpoint: probeTarget.endpoint,
        message: formatSafeNetworkError(extractSafeNetworkErrorCode(error)),
      };
    }
    if (
      validatedRecords.length === 0 ||
      validatedRecords.some((record) =>
        isBlockedAuthProviderHost(record.address),
      )
    ) {
      return {
        ok: false,
        code: 'blocked_host',
        endpoint: probeTarget.endpoint,
        message:
          'Endpoint hostname resolved to a blocked local or private network address.',
      };
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const startedAt = Date.now();
  let pinnedAgent: Agent | undefined;
  const fetchInit: RequestInit & { dispatcher?: Agent } = {
    method: 'GET',
    headers: probeTarget.headers,
    redirect: 'manual',
    signal: combinedSignal,
  };

  if (
    !options.allowPrivateBaseUrl &&
    !options.fetchImpl &&
    validatedRecords.length > 0
  ) {
    const pinnedLookup = (
      _hostname: string,
      opts: LookupOptions | undefined,
      callback: (
        err: NodeJS.ErrnoException | null,
        address: string | LookupAddress[],
        family?: number,
      ) => void,
    ) => {
      const records = validatedRecords.map((r) => ({
        address: r.address,
        family: r.family ?? (net.isIPv6(r.address) ? 6 : 4),
      }));
      if (opts?.all) {
        callback(null, records);
      } else {
        const first = records[0];
        callback(null, first.address, first.family);
      }
    };
    pinnedAgent = new Agent({ connect: { lookup: pinnedLookup } });
    fetchInit.dispatcher = pinnedAgent;
  }

  try {
    const response = await fetchImpl(probeTarget.url, fetchInit);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    response.body?.cancel().catch(() => {});

    if (response.status >= 200 && response.status < 300) {
      return {
        ok: true,
        code: 'ok',
        httpStatus: response.status,
        latencyMs,
        endpoint: probeTarget.endpoint,
        message: 'Connection succeeded.',
      };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        code: 'auth_failed',
        httpStatus: response.status,
        latencyMs,
        endpoint: probeTarget.endpoint,
        message: `Authentication failed (HTTP ${response.status}). Check your API key and permissions.`,
      };
    }
    if (response.status === 404) {
      return {
        ok: false,
        code: 'not_found',
        httpStatus: response.status,
        latencyMs,
        endpoint: probeTarget.endpoint,
        message:
          'Endpoint is reachable, but the models probe returned HTTP 404. Check the base URL.',
      };
    }
    if (response.status === 429) {
      return {
        ok: false,
        code: 'rate_limited',
        httpStatus: response.status,
        latencyMs,
        endpoint: probeTarget.endpoint,
        message:
          'Endpoint is reachable, but requests are rate limited (HTTP 429).',
      };
    }
    // `redirect: 'manual'` yields an opaque-redirect filtered response whose
    // status is 0, so the numeric range alone never sees a real redirect.
    if (
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      return {
        ok: false,
        code: 'http_error',
        httpStatus: response.status,
        latencyMs,
        endpoint: probeTarget.endpoint,
        message:
          'Endpoint responded with a redirect, which is not followed during connection tests. Point the base URL at the final endpoint.',
      };
    }
    return {
      ok: false,
      code: 'http_error',
      httpStatus: response.status,
      latencyMs,
      endpoint: probeTarget.endpoint,
      message: `Endpoint returned HTTP ${response.status}.`,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (isTimeoutError(error)) {
      return {
        ok: false,
        code: 'timeout',
        latencyMs,
        endpoint: probeTarget.endpoint,
        message: `Connection timed out after ${Math.round(timeoutMs / 1000)}s.`,
      };
    }
    return {
      ok: false,
      code: 'network_error',
      latencyMs,
      endpoint: probeTarget.endpoint,
      message: formatSafeNetworkError(extractSafeNetworkErrorCode(error)),
    };
  } finally {
    if (pinnedAgent) {
      await pinnedAgent.close().catch(() => {});
    }
  }
}
