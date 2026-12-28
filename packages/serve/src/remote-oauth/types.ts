/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const REMOTE_OAUTH_PROVIDER_TYPES = [
  'github',
  'oidc',
  'dingtalk',
  'wechat',
] as const;

export type RemoteOAuthProviderType =
  (typeof REMOTE_OAUTH_PROVIDER_TYPES)[number];

const REMOTE_OAUTH_PROVIDER_TYPE_SET: ReadonlySet<string> = new Set(
  REMOTE_OAUTH_PROVIDER_TYPES,
);

export function isRemoteOAuthProviderType(
  value: unknown,
): value is RemoteOAuthProviderType {
  return typeof value === 'string' && REMOTE_OAUTH_PROVIDER_TYPE_SET.has(value);
}

export interface RemoteOAuthProviderInput {
  id: string;
  type: RemoteOAuthProviderType;
  label?: string;
  clientId: string;
  clientSecret?: string;
  clientSecretEnv?: string;
  issuer?: string;
  scopes?: string[];
  webBaseUrl?: string;
  authBaseUrl?: string;
  apiBaseUrl?: string;
  corpId?: string;
  allowedSubjects?: string[];
  allowedLogins?: string[];
  allowedEmails?: string[];
  allowedCorpIds?: string[];
}

export interface RemoteOAuthConfigInput {
  enabled?: boolean;
  publicOrigin?: string;
  allowBearer?: boolean;
  sessionTtlSeconds?: number;
  sessionIdleTtlSeconds?: number;
  maxSessions?: number;
  persistSessions?: boolean;
  providers?: RemoteOAuthProviderInput[];
}

export interface ResolvedGitHubOAuthProvider {
  id: string;
  type: 'github';
  label: string;
  clientId: string;
  clientSecret: string;
  webBaseUrl: string;
  apiBaseUrl: string;
  scopes: readonly string[];
  allowedSubjects: ReadonlySet<string>;
  allowedLogins: ReadonlySet<string>;
}

export interface ResolvedOidcOAuthProvider {
  id: string;
  type: 'oidc';
  label: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: readonly string[];
  allowedSubjects: ReadonlySet<string>;
  allowedEmails: ReadonlySet<string>;
}

export interface ResolvedDingTalkOAuthProvider {
  id: string;
  type: 'dingtalk';
  label: string;
  clientId: string;
  clientSecret: string;
  authBaseUrl: string;
  apiBaseUrl: string;
  scopes: readonly string[];
  allowedSubjects: ReadonlySet<string>;
  allowedCorpIds: ReadonlySet<string>;
  corpId?: string;
}

export interface ResolvedWeChatOAuthProvider {
  id: string;
  type: 'wechat';
  label: string;
  clientId: string;
  clientSecret: string;
  authBaseUrl: string;
  apiBaseUrl: string;
  scopes: readonly string[];
  allowedSubjects: ReadonlySet<string>;
}

export type ResolvedRemoteOAuthProvider =
  | ResolvedGitHubOAuthProvider
  | ResolvedOidcOAuthProvider
  | ResolvedDingTalkOAuthProvider
  | ResolvedWeChatOAuthProvider;

export type FetchOAuthJson = (
  url: string,
  init: RequestInit,
  label: string,
) => Promise<Record<string, unknown>>;

export interface ResolvedRemoteOAuthConfig {
  enabled: true;
  publicOrigin: string;
  secureCookies: boolean;
  allowBearer: boolean;
  sessionTtlMs: number;
  sessionIdleTtlMs: number;
  maxSessions: number;
  persistSessions: boolean;
  providers: readonly ResolvedRemoteOAuthProvider[];
  providersById: ReadonlyMap<string, ResolvedRemoteOAuthProvider>;
  warnings: readonly string[];
}

export interface PublicOAuthProviderInfo {
  id: string;
  type: RemoteOAuthProviderType;
  label: string;
}

export interface PublicOAuthConfigResponse {
  enabled: boolean;
  allowBearer: boolean;
  providers: PublicOAuthProviderInfo[];
}

export interface VerifiedOAuthIdentity {
  providerId: string;
  providerType: RemoteOAuthProviderType;
  subject: string;
  displayName: string;
  email?: string;
}

export interface OAuthBrowserSessionRecord {
  id: string;
  sessionHash: string;
  providerId: string;
  providerType: RemoteOAuthProviderType;
  subject: string;
  displayName: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  idleExpiresAt: number;
  userAgent?: string;
}

export interface OAuthBrowserSessionView {
  id: string;
  providerId: string;
  providerType: RemoteOAuthProviderType;
  subject: string;
  displayName: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  idleExpiresAt: number;
  userAgent?: string;
  current?: boolean;
}

export type OAuthSessionRevokeListener = () => void;

export interface AuthenticatedBrowserSession {
  id: string;
  providerId: string;
  providerType: RemoteOAuthProviderType;
  subject: string;
  displayName: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  idleExpiresAt: number;
  userAgent?: string;
}

export type RemoteOAuthErrorCode =
  | 'access_denied'
  | 'invalid_state'
  | 'not_authorized'
  | 'provider_error'
  | 'session_unavailable';

export const OAUTH_ALERT_CODES = [
  'oauth_unauthorized_attempt',
  'oauth_probe_spike',
  'oauth_provider_error',
  'oauth_session_evicted',
] as const;

export type OAuthAlertCode = (typeof OAUTH_ALERT_CODES)[number];

export function isOAuthAlertCode(value: unknown): value is OAuthAlertCode {
  return (
    typeof value === 'string' &&
    (OAUTH_ALERT_CODES as readonly string[]).includes(value)
  );
}

export interface OAuthSecurityAlertItem {
  code: OAuthAlertCode;
  severity: 'warning';
  count: number;
  capped?: boolean;
  lastOccurredAt: number;
  providers?: readonly string[];
  message: string;
}

export interface OAuthSecurityAlertsSnapshot {
  alerts: readonly OAuthSecurityAlertItem[];
  acknowledgedAt: number | null;
}

export class RemoteOAuthFlowError extends Error {
  readonly code: RemoteOAuthErrorCode;

  constructor(code: RemoteOAuthErrorCode, message: string) {
    super(message);
    this.name = 'RemoteOAuthFlowError';
    this.code = code;
  }
}
