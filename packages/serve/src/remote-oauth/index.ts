/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  OAUTH_ALERT_LONG_WINDOW_MS,
  OAUTH_ALERT_MAX_RETAINED_TIMESTAMPS,
  OAUTH_ALERT_PROBE_WINDOW_MS,
  OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD,
  OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD,
  OAuthAlertMonitor,
  type OAuthAlertMonitorOptions,
} from './alert-monitor.js';
export {
  DEFAULT_DINGTALK_API_BASE_URL,
  DEFAULT_DINGTALK_AUTH_BASE_URL,
  DEFAULT_GITHUB_API_BASE_URL,
  DEFAULT_GITHUB_WEB_BASE_URL,
  DEFAULT_WECHAT_API_BASE_URL,
  DEFAULT_WECHAT_AUTH_BASE_URL,
  DEFAULT_OAUTH_MAX_SESSIONS,
  DEFAULT_OAUTH_SESSION_IDLE_TTL_SECONDS,
  DEFAULT_OAUTH_SESSION_TTL_SECONDS,
  MAX_OAUTH_SESSIONS_CAP,
  MAX_OAUTH_SESSION_TTL_SECONDS,
  MIN_OAUTH_SESSION_TTL_SECONDS,
  isLoopbackHostname,
  loadRemoteOAuthConfigFile,
  resolveRemoteOAuthConfig,
} from './config.js';
export {
  OAUTH_SESSION_CONTEXT,
  OAUTH_SESSION_COOKIE_DEV,
  OAUTH_SESSION_COOKIE_SECURE,
  OAUTH_TX_COOKIE_DEV,
  OAUTH_TX_COOKIE_SECURE,
  VERIFIED_SAME_ORIGIN,
  computeDirectRequestOrigin,
  getRequestOAuthSession,
  getVerifiedSameOrigin,
  isAllowedSameOriginForCookie,
  isCookieCsrfRequestAllowed,
  isRemoteOAuthCallbackPath,
  parseCookieHeader,
  serializeCookie,
  sessionCookieName,
  setRequestOAuthSession,
  setVerifiedSameOrigin,
  txCookieName,
} from './csrf.js';
export {
  bootstrapRemoteOAuthRuntime,
  type BootstrapRemoteOAuthInput,
} from './bootstrap.js';
export {
  RemoteOAuthFlowError,
  RemoteOAuthProviderClient,
} from './providers.js';
export {
  OAUTH_ALERTS_ACK_PATH,
  OAUTH_CALLBACK_PREFIX,
  OAUTH_CONFIG_PATH,
  OAUTH_LOGIN_PREFIX,
  OAUTH_LOGOUT_PATH,
  OAUTH_SESSIONS_PREFIX,
  OAUTH_SESSION_PATH,
  createRemoteOAuthRuntime,
  isRemoteOAuthPreAuthPath,
  registerRemoteOAuthPreAuthRoutes,
  registerRemoteOAuthSessionRoutes,
  type CreateRemoteOAuthRuntimeOptions,
  type RemoteOAuthRuntime,
} from './routes.js';
export {
  RemoteOAuthSessionStore,
  sanitizeReturnTo,
  type CreatedOAuthTransaction,
  type PendingOAuthTransaction,
  type RemoteOAuthSessionStoreOptions,
} from './session-store.js';
export {
  OAUTH_ALERT_CODES,
  REMOTE_OAUTH_PROVIDER_TYPES,
  isOAuthAlertCode,
  isRemoteOAuthProviderType,
  type AuthenticatedBrowserSession,
  type OAuthAlertCode,
  type OAuthBrowserSessionRecord,
  type OAuthBrowserSessionView,
  type OAuthSecurityAlertItem,
  type OAuthSecurityAlertsSnapshot,
  type OAuthSessionRevokeListener,
  type PublicOAuthConfigResponse,
  type PublicOAuthProviderInfo,
  type RemoteOAuthConfigInput,
  type RemoteOAuthErrorCode,
  type RemoteOAuthProviderInput,
  type RemoteOAuthProviderType,
  type ResolvedDingTalkOAuthProvider,
  type ResolvedGitHubOAuthProvider,
  type ResolvedOidcOAuthProvider,
  type ResolvedRemoteOAuthConfig,
  type ResolvedRemoteOAuthProvider,
  type ResolvedWeChatOAuthProvider,
  type VerifiedOAuthIdentity,
} from './types.js';
