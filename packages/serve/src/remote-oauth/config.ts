/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isRemoteOAuthProviderType,
  type RemoteOAuthConfigInput,
  type RemoteOAuthProviderInput,
  type RemoteOAuthProviderType,
  type ResolvedDingTalkOAuthProvider,
  type ResolvedGitHubOAuthProvider,
  type ResolvedOidcOAuthProvider,
  type ResolvedRemoteOAuthConfig,
  type ResolvedRemoteOAuthProvider,
  type ResolvedWeChatOAuthProvider,
} from './types.js';

export const DEFAULT_OAUTH_SESSION_TTL_SECONDS = 86_400;
export const MIN_OAUTH_SESSION_TTL_SECONDS = 300;
export const MAX_OAUTH_SESSION_TTL_SECONDS = 2_592_000;
export const DEFAULT_OAUTH_SESSION_IDLE_TTL_SECONDS = 28_800;
export const DEFAULT_OAUTH_MAX_SESSIONS = 32;
export const MAX_OAUTH_SESSIONS_CAP = 256;
export const MAX_OAUTH_PROVIDERS = 16;
export const DEFAULT_GITHUB_WEB_BASE_URL = 'https://github.com';
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_DINGTALK_AUTH_BASE_URL = 'https://login.dingtalk.com';
export const DEFAULT_DINGTALK_API_BASE_URL = 'https://api.dingtalk.com';
export const DEFAULT_WECHAT_AUTH_BASE_URL = 'https://open.weixin.qq.com';
export const DEFAULT_WECHAT_API_BASE_URL = 'https://api.weixin.qq.com';

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0 && code <= 0x1f) || code === 0x7f) return true;
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  const bare =
    lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  return (
    bare === 'localhost' ||
    bare === '::1' ||
    bare === '127.0.0.1' ||
    /^127(?:\.\d{1,3}){3}$/.test(bare)
  );
}

function parseOriginStrict(raw: string, fieldName: string): URL {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `qwen serve: ${fieldName} must be a valid http(s) origin (got "${raw}").`,
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(
      `qwen serve: ${fieldName} must use https:// (or http:// on loopback only).`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      `qwen serve: ${fieldName} must not contain URL credentials.`,
    );
  }
  if (
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      `qwen serve: ${fieldName} must be a bare origin without path, query, or hash.`,
    );
  }
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      `qwen serve: ${fieldName} must use https:// for non-loopback hosts (got "${parsed.origin}").`,
    );
  }
  return parsed;
}

function parseBaseUrlStrict(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `qwen serve: ${fieldName} must be a valid URL (got "${raw}").`,
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(
      `qwen serve: ${fieldName} must use https:// (or http:// on loopback only).`,
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `qwen serve: ${fieldName} must not include credentials, query parameters, or fragments.`,
    );
  }
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      `qwen serve: ${fieldName} must use https:// for non-loopback hosts.`,
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

function parseOptionalBaseUrl(
  value: unknown,
  fieldName: string,
  fallback: string,
): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') {
    throw new Error(`qwen serve: ${fieldName} must be a valid URL.`);
  }
  return parseBaseUrlStrict(value, fieldName);
}

/**
 * Provider-exclusive config keys and the provider types that actually consume them.
 * A key present on a provider that never reads it is a copy-paste mistake that would
 * silently drop access-control or endpoint intent, so boot fails closed instead.
 */
const PROVIDER_EXCLUSIVE_FIELDS: ReadonlyArray<{
  field: keyof RemoteOAuthProviderInput;
  owners: readonly RemoteOAuthProviderType[];
}> = [
  { field: 'issuer', owners: ['oidc'] },
  { field: 'allowedEmails', owners: ['oidc'] },
  { field: 'allowedLogins', owners: ['github'] },
  { field: 'webBaseUrl', owners: ['github'] },
  { field: 'apiBaseUrl', owners: ['github', 'dingtalk', 'wechat'] },
  { field: 'authBaseUrl', owners: ['dingtalk', 'wechat'] },
  { field: 'allowedCorpIds', owners: ['dingtalk'] },
  { field: 'corpId', owners: ['dingtalk'] },
];

/** Rationale that a generic "only valid for X" message would lose. */
const FIELD_REJECTION_NOTES: Readonly<Record<string, string>> = {
  'dingtalk.allowedEmails':
    ' because DingTalk does not attest email_verified; use immutable unionId values in allowedSubjects',
  'dingtalk.allowedLogins': '; use immutable unionId values in allowedSubjects',
  'dingtalk.webBaseUrl': '; use authBaseUrl for dingtalk providers',
  'wechat.allowedEmails':
    ' because WeChat does not provide verified email addresses; use immutable unionid values in allowedSubjects',
  'wechat.allowedLogins': '; use immutable unionid values in allowedSubjects',
  'wechat.webBaseUrl': '; use authBaseUrl for wechat providers',
};

function formatOwnerList(owners: readonly RemoteOAuthProviderType[]): string {
  if (owners.length <= 1) return owners[0] ?? '';
  if (owners.length === 2) return `${owners[0]} or ${owners[1]}`;
  return `${owners.slice(0, -1).join(', ')}, or ${owners[owners.length - 1]}`;
}

function rejectForeignProviderFields(
  input: RemoteOAuthProviderInput,
  prefix: string,
  providerType: RemoteOAuthProviderType,
): void {
  for (const { field, owners } of PROVIDER_EXCLUSIVE_FIELDS) {
    if (input[field] === undefined || owners.includes(providerType)) continue;
    const note =
      FIELD_REJECTION_NOTES[`${providerType}.${field}`] ??
      `; ${field} is only valid for ${formatOwnerList(owners)} providers`;
    throw new Error(
      `qwen serve: ${prefix} (${providerType}) does not support ${field}${note}.`,
    );
  }
}

function parseStringList(
  value: unknown,
  fieldName: string,
  options?: { lowerCase?: boolean; rejectControlChars?: boolean },
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`qwen serve: ${fieldName} must be an array of strings.`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(
        `qwen serve: ${fieldName} entries must be non-empty strings.`,
      );
    }
    if (options?.rejectControlChars && hasAsciiControlChar(item)) {
      throw new Error(
        `qwen serve: ${fieldName} entries must not contain control characters.`,
      );
    }
    const trimmed = item.trim();
    if (trimmed === '') {
      throw new Error(
        `qwen serve: ${fieldName} entries must be non-empty strings.`,
      );
    }
    out.push(options?.lowerCase ? trimmed.toLowerCase() : trimmed);
  }
  return out;
}

function parseIntegerInRange(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  fieldName: string,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `qwen serve: ${fieldName} must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function resolveClientSecret(
  provider: RemoteOAuthProviderInput,
  prefix: string,
  env: Readonly<NodeJS.ProcessEnv>,
): string {
  const hasInline =
    typeof provider.clientSecret === 'string' &&
    provider.clientSecret.trim() !== '';
  const hasEnvName =
    typeof provider.clientSecretEnv === 'string' &&
    provider.clientSecretEnv.trim() !== '';

  if (hasEnvName) {
    const envName = provider.clientSecretEnv!.trim();
    if (!ENV_VAR_NAME_RE.test(envName)) {
      throw new Error(
        `qwen serve: ${prefix}.clientSecretEnv "${envName}" is not a valid environment variable name.`,
      );
    }
    const resolved = env[envName]?.trim();
    if (!resolved) {
      throw new Error(
        `qwen serve: ${prefix}.clientSecretEnv references ${envName}, which is not set or empty.`,
      );
    }
    return resolved;
  }

  if (hasInline) {
    return provider.clientSecret!.trim();
  }

  throw new Error(
    `qwen serve: ${prefix} requires clientSecretEnv (recommended) or clientSecret.`,
  );
}

function resolveProvider(
  raw: unknown,
  index: number,
  env: Readonly<NodeJS.ProcessEnv>,
  warnings: string[],
): ResolvedRemoteOAuthProvider {
  const prefix = `serve.oauth.providers[${index}]`;
  if (!isPlainObject(raw)) {
    throw new Error(`qwen serve: ${prefix} must be an object.`);
  }
  const input = raw as unknown as RemoteOAuthProviderInput;

  if (typeof input.id !== 'string' || !PROVIDER_ID_RE.test(input.id.trim())) {
    throw new Error(
      `qwen serve: ${prefix}.id must match /^[a-z0-9][a-z0-9_-]{0,31}$/.`,
    );
  }
  const id = input.id.trim();

  if (!isRemoteOAuthProviderType(input.type)) {
    throw new Error(
      `qwen serve: ${prefix}.type must be "github", "oidc", "dingtalk", or "wechat".`,
    );
  }

  if (
    typeof input.clientId !== 'string' ||
    input.clientId.trim() === '' ||
    hasAsciiControlChar(input.clientId.trim())
  ) {
    throw new Error(
      `qwen serve: ${prefix}.clientId must be a non-empty string without control characters.`,
    );
  }
  const clientId = input.clientId.trim();
  const clientSecret = resolveClientSecret(input, prefix, env);
  if (hasAsciiControlChar(clientSecret)) {
    throw new Error(
      `qwen serve: ${prefix} client secret must not contain control characters.`,
    );
  }

  const label =
    typeof input.label === 'string' && input.label.trim() !== ''
      ? input.label.trim().slice(0, 64)
      : input.type === 'github'
        ? 'GitHub'
        : input.type === 'dingtalk'
          ? 'DingTalk'
          : input.type === 'wechat'
            ? 'WeChat'
            : id;

  const allowedSubjects = new Set(
    parseStringList(input.allowedSubjects, `${prefix}.allowedSubjects`),
  );

  if (input.type === 'github') {
    rejectForeignProviderFields(input, prefix, 'github');
    const allowedLogins = new Set(
      parseStringList(input.allowedLogins, `${prefix}.allowedLogins`, {
        lowerCase: true,
      }),
    );
    if (allowedSubjects.size === 0 && allowedLogins.size === 0) {
      throw new Error(
        `qwen serve: ${prefix} (github) requires non-empty allowedSubjects (recommended immutable numeric GitHub user IDs) or allowedLogins.`,
      );
    }
    if (allowedLogins.size > 0 && allowedSubjects.size === 0) {
      warnings.push(
        `OAuth provider "${id}" uses allowedLogins without allowedSubjects; prefer immutable numeric GitHub user IDs in allowedSubjects because usernames can be renamed.`,
      );
    }
    const scopes = parseStringList(input.scopes, `${prefix}.scopes`);
    const resolved: ResolvedGitHubOAuthProvider = {
      id,
      type: 'github',
      label,
      clientId,
      clientSecret,
      webBaseUrl: parseOptionalBaseUrl(
        input.webBaseUrl,
        `${prefix}.webBaseUrl`,
        DEFAULT_GITHUB_WEB_BASE_URL,
      ),
      apiBaseUrl: parseOptionalBaseUrl(
        input.apiBaseUrl,
        `${prefix}.apiBaseUrl`,
        DEFAULT_GITHUB_API_BASE_URL,
      ),
      scopes: scopes.length > 0 ? scopes : ['read:user'],
      allowedSubjects,
      allowedLogins,
    };
    return resolved;
  }

  if (input.type === 'dingtalk') {
    rejectForeignProviderFields(input, prefix, 'dingtalk');
    if (allowedSubjects.size === 0) {
      throw new Error(
        `qwen serve: ${prefix} (dingtalk) requires non-empty allowedSubjects (immutable DingTalk unionId values).`,
      );
    }
    const allowedCorpIdsList = parseStringList(
      input.allowedCorpIds,
      `${prefix}.allowedCorpIds`,
      { rejectControlChars: true },
    );
    const allowedCorpIds = new Set(allowedCorpIdsList);

    let corpId: string | undefined;
    if (input.corpId !== undefined) {
      if (
        typeof input.corpId !== 'string' ||
        hasAsciiControlChar(input.corpId) ||
        input.corpId.trim() === ''
      ) {
        throw new Error(
          `qwen serve: ${prefix}.corpId must be a non-empty string without control characters.`,
        );
      }
      corpId = input.corpId.trim();
      if (allowedCorpIds.size > 0 && !allowedCorpIds.has(corpId)) {
        throw new Error(
          `qwen serve: ${prefix}.corpId ("${corpId}") must be included in ${prefix}.allowedCorpIds when allowedCorpIds is configured.`,
        );
      }
    }

    const authBaseUrl = parseOptionalBaseUrl(
      input.authBaseUrl,
      `${prefix}.authBaseUrl`,
      DEFAULT_DINGTALK_AUTH_BASE_URL,
    );
    const apiBaseUrl = parseOptionalBaseUrl(
      input.apiBaseUrl,
      `${prefix}.apiBaseUrl`,
      DEFAULT_DINGTALK_API_BASE_URL,
    );

    const configuredScopes = parseStringList(input.scopes, `${prefix}.scopes`, {
      rejectControlChars: true,
    });
    const normalizedScopes: string[] = [];
    const appendScope = (scope: string) => {
      if (scope && !normalizedScopes.includes(scope)) {
        normalizedScopes.push(scope);
      }
    };
    appendScope('openid');
    for (const rawScope of configuredScopes) {
      for (const token of rawScope.split(/\s+/)) {
        appendScope(token);
      }
    }
    if (allowedCorpIds.size > 0) appendScope('corpid');

    const resolved: ResolvedDingTalkOAuthProvider = {
      id,
      type: 'dingtalk',
      label,
      clientId,
      clientSecret,
      authBaseUrl,
      apiBaseUrl,
      scopes: normalizedScopes,
      allowedSubjects,
      allowedCorpIds,
      ...(corpId !== undefined ? { corpId } : {}),
    };
    return resolved;
  }

  if (input.type === 'wechat') {
    rejectForeignProviderFields(input, prefix, 'wechat');
    if (allowedSubjects.size === 0) {
      throw new Error(
        `qwen serve: ${prefix} (wechat) requires non-empty allowedSubjects (immutable WeChat unionid values).`,
      );
    }

    const authBaseUrl = parseOptionalBaseUrl(
      input.authBaseUrl,
      `${prefix}.authBaseUrl`,
      DEFAULT_WECHAT_AUTH_BASE_URL,
    );
    const apiBaseUrl = parseOptionalBaseUrl(
      input.apiBaseUrl,
      `${prefix}.apiBaseUrl`,
      DEFAULT_WECHAT_API_BASE_URL,
    );

    const configuredScopes = parseStringList(input.scopes, `${prefix}.scopes`, {
      rejectControlChars: true,
    });
    const normalizedScopes: string[] = ['snsapi_login'];
    for (const rawScope of configuredScopes) {
      const tokens = rawScope
        .split(/[\s,]+/)
        .map((token) => token.trim())
        .filter(Boolean);
      if (tokens.length === 0) {
        throw new Error(
          `qwen serve: ${prefix}.scopes entries must contain valid scope names.`,
        );
      }
      for (const token of tokens) {
        if (!normalizedScopes.includes(token)) {
          normalizedScopes.push(token);
        }
      }
    }

    const resolved: ResolvedWeChatOAuthProvider = {
      id,
      type: 'wechat',
      label,
      clientId,
      clientSecret,
      authBaseUrl,
      apiBaseUrl,
      scopes: normalizedScopes,
      allowedSubjects,
    };
    return resolved;
  }

  rejectForeignProviderFields(input, prefix, 'oidc');
  if (typeof input.issuer !== 'string' || input.issuer.trim() === '') {
    throw new Error(
      `qwen serve: ${prefix}.issuer is required for OIDC providers.`,
    );
  }
  const issuer = parseBaseUrlStrict(input.issuer, `${prefix}.issuer`);
  const allowedEmails = new Set(
    parseStringList(input.allowedEmails, `${prefix}.allowedEmails`, {
      lowerCase: true,
    }),
  );
  if (allowedSubjects.size === 0 && allowedEmails.size === 0) {
    throw new Error(
      `qwen serve: ${prefix} (oidc) requires non-empty allowedSubjects or allowedEmails.`,
    );
  }
  const configuredScopes = parseStringList(input.scopes, `${prefix}.scopes`);
  const scopes =
    configuredScopes.length > 0
      ? configuredScopes.includes('openid')
        ? configuredScopes
        : ['openid', ...configuredScopes]
      : ['openid', 'profile', 'email'];

  const resolved: ResolvedOidcOAuthProvider = {
    id,
    type: 'oidc',
    label,
    issuer,
    clientId,
    clientSecret,
    scopes,
    allowedSubjects,
    allowedEmails,
  };
  return resolved;
}

export function loadRemoteOAuthConfigFile(
  filePath: string,
  baseDir = process.cwd(),
): RemoteOAuthConfigInput {
  const absPath = resolve(baseDir, filePath);
  let rawText: string;
  try {
    rawText = readFileSync(absPath, 'utf8');
  } catch (err) {
    throw new Error(
      `qwen serve: failed to read --oauth-config "${absPath}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `qwen serve: invalid JSON in --oauth-config "${absPath}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `qwen serve: --oauth-config "${absPath}" must contain a JSON object.`,
    );
  }
  return parsed as RemoteOAuthConfigInput;
}

/**
 * Resolve and fail-closed validate `serve.oauth` (or `--oauth-config`).
 * Returns `undefined` only when OAuth is explicitly absent or `enabled: false`.
 */
export function resolveRemoteOAuthConfig(
  raw: unknown,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): ResolvedRemoteOAuthConfig | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new Error('qwen serve: serve.oauth configuration must be an object.');
  }
  const input = raw as RemoteOAuthConfigInput;

  const hasFields = Object.keys(input).length > 0;
  if (!hasFields) return undefined;

  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new Error('qwen serve: serve.oauth.enabled must be a boolean.');
  }
  const explicitlyDisabled = input.enabled === false;
  if (explicitlyDisabled) return undefined;

  // Treat a config object with providers (or enabled: true) as enabled; an
  // empty-except-defaults object without enabled:true stays off.
  const enabled =
    input.enabled === true ||
    (Array.isArray(input.providers) && input.providers.length > 0);
  if (!enabled) return undefined;

  if (
    typeof input.publicOrigin !== 'string' ||
    input.publicOrigin.trim() === ''
  ) {
    throw new Error(
      'qwen serve: serve.oauth.publicOrigin is required when OAuth is enabled.',
    );
  }
  const parsedOrigin = parseOriginStrict(
    input.publicOrigin,
    'serve.oauth.publicOrigin',
  );

  if (
    input.allowBearer !== undefined &&
    typeof input.allowBearer !== 'boolean'
  ) {
    throw new Error('qwen serve: serve.oauth.allowBearer must be a boolean.');
  }
  if (
    input.persistSessions !== undefined &&
    typeof input.persistSessions !== 'boolean'
  ) {
    throw new Error(
      'qwen serve: serve.oauth.persistSessions must be a boolean.',
    );
  }

  const sessionTtlSeconds = parseIntegerInRange(
    input.sessionTtlSeconds,
    DEFAULT_OAUTH_SESSION_TTL_SECONDS,
    MIN_OAUTH_SESSION_TTL_SECONDS,
    MAX_OAUTH_SESSION_TTL_SECONDS,
    'serve.oauth.sessionTtlSeconds',
  );
  const defaultIdleSeconds = Math.min(
    DEFAULT_OAUTH_SESSION_IDLE_TTL_SECONDS,
    sessionTtlSeconds,
  );
  const sessionIdleTtlSeconds = parseIntegerInRange(
    input.sessionIdleTtlSeconds,
    defaultIdleSeconds,
    MIN_OAUTH_SESSION_TTL_SECONDS,
    sessionTtlSeconds,
    'serve.oauth.sessionIdleTtlSeconds',
  );
  const maxSessions = parseIntegerInRange(
    input.maxSessions,
    DEFAULT_OAUTH_MAX_SESSIONS,
    1,
    MAX_OAUTH_SESSIONS_CAP,
    'serve.oauth.maxSessions',
  );

  if (!Array.isArray(input.providers) || input.providers.length === 0) {
    throw new Error(
      'qwen serve: serve.oauth.providers must contain at least one provider when OAuth is enabled.',
    );
  }
  if (input.providers.length > MAX_OAUTH_PROVIDERS) {
    throw new Error(
      `qwen serve: serve.oauth.providers supports at most ${MAX_OAUTH_PROVIDERS} providers.`,
    );
  }

  const warnings: string[] = [];
  const providers: ResolvedRemoteOAuthProvider[] = [];
  const providersById = new Map<string, ResolvedRemoteOAuthProvider>();

  for (let i = 0; i < input.providers.length; i++) {
    const provider = resolveProvider(input.providers[i], i, env, warnings);
    if (providersById.has(provider.id)) {
      throw new Error(
        `qwen serve: duplicate OAuth provider id "${provider.id}".`,
      );
    }
    providers.push(provider);
    providersById.set(provider.id, provider);
  }

  return {
    enabled: true,
    publicOrigin: parsedOrigin.origin,
    secureCookies: parsedOrigin.protocol === 'https:',
    allowBearer: input.allowBearer ?? true,
    sessionTtlMs: sessionTtlSeconds * 1000,
    sessionIdleTtlMs: sessionIdleTtlSeconds * 1000,
    maxSessions,
    persistSessions: input.persistSessions ?? true,
    providers,
    providersById,
    warnings,
  };
}
