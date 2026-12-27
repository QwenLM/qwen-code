/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RemoteOAuthFlowError,
  type FetchOAuthJson,
  type ResolvedWeChatOAuthProvider,
  type VerifiedOAuthIdentity,
} from './types.js';

const MAX_WECHAT_ERRMSG_CHARS = 160;

function redactWeChatSecrets(
  message: string,
  secrets: readonly string[],
): string {
  let sanitized = message.replace(
    /([?&](?:secret|access_token)=)[^&\s"'<>]+/gi,
    '$1[REDACTED]',
  );
  for (const secret of secrets) {
    if (!secret) continue;
    const variants = new Set([
      secret,
      encodeURIComponent(secret),
      new URLSearchParams({ v: secret }).toString().slice(2),
    ]);
    for (const variant of variants) {
      if (variant) {
        sanitized = sanitized.split(variant).join('[REDACTED]');
      }
    }
  }
  return sanitized;
}

function sanitizeWeChatErrmsg(
  raw: unknown,
  secrets: readonly string[],
): string {
  if (typeof raw !== 'string') return '';
  let cleaned = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : raw[i];
  }
  const redacted = redactWeChatSecrets(cleaned.trim(), secrets);
  if (redacted.length > MAX_WECHAT_ERRMSG_CHARS) {
    return `${redacted.slice(0, MAX_WECHAT_ERRMSG_CHARS)}...`;
  }
  return redacted;
}

function assertWeChatOk(
  payload: Record<string, unknown>,
  label: string,
  secrets: readonly string[],
): void {
  const errcode = payload['errcode'];
  if (errcode === undefined || errcode === 0) return;
  const errcodeText =
    (typeof errcode === 'number' && Number.isFinite(errcode)) ||
    typeof errcode === 'string'
      ? redactWeChatSecrets(String(errcode), secrets)
      : 'invalid';
  const errmsg = sanitizeWeChatErrmsg(payload['errmsg'], secrets);
  throw new RemoteOAuthFlowError(
    'provider_error',
    `${label} returned WeChat error ${errcodeText}${errmsg ? `: ${errmsg}` : ''}.`,
  );
}

function isSnapshotUser(payload: Record<string, unknown>): boolean {
  const raw = payload['is_snapshotuser'];
  return raw !== undefined && raw !== 0 && raw !== false;
}

function parseOptionalNonEmptyString(
  payload: Record<string, unknown>,
  field: string,
  label: string,
): string {
  const raw = payload[field];
  if (raw === undefined) return '';
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new RemoteOAuthFlowError(
      'provider_error',
      `${label} returned malformed ${field}.`,
    );
  }
  return raw.trim();
}

async function fetchWeChatJson(
  fetchJson: FetchOAuthJson,
  url: string,
  label: string,
  secrets: readonly string[],
): Promise<Record<string, unknown>> {
  try {
    return await fetchJson(
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'qwen-code-daemon',
        },
      },
      label,
    );
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const safeMessage = redactWeChatSecrets(rawMessage, secrets);
    if (err instanceof RemoteOAuthFlowError) {
      throw new RemoteOAuthFlowError(err.code, safeMessage);
    }
    throw new RemoteOAuthFlowError('provider_error', safeMessage);
  }
}

export function buildWeChatAuthorizationUrl(params: {
  provider: ResolvedWeChatOAuthProvider;
  redirectUri: string;
  state: string;
}): string {
  const { provider, redirectUri, state } = params;
  const url = new URL(`${provider.authBaseUrl}/connect/qrconnect`);
  url.searchParams.set('appid', provider.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', provider.scopes.join(','));
  url.searchParams.set('state', state);
  url.hash = 'wechat_redirect';
  return url.toString();
}

export async function exchangeWeChatCode(params: {
  provider: ResolvedWeChatOAuthProvider;
  code: string;
  fetchJson: FetchOAuthJson;
}): Promise<VerifiedOAuthIdentity> {
  const { provider, code, fetchJson } = params;

  const tokenUrl = new URL(`${provider.apiBaseUrl}/sns/oauth2/access_token`);
  tokenUrl.searchParams.set('appid', provider.clientId);
  tokenUrl.searchParams.set('secret', provider.clientSecret);
  tokenUrl.searchParams.set('code', code);
  tokenUrl.searchParams.set('grant_type', 'authorization_code');

  const tokenSecrets = [provider.clientSecret];
  const tokenPayload = await fetchWeChatJson(
    fetchJson,
    tokenUrl.toString(),
    'WeChat token exchange',
    tokenSecrets,
  );
  assertWeChatOk(tokenPayload, 'WeChat token exchange', tokenSecrets);

  if (isSnapshotUser(tokenPayload)) {
    throw new RemoteOAuthFlowError(
      'not_authorized',
      `WeChat snapshot account is not permitted for provider "${provider.id}".`,
    );
  }

  const rawAccessToken = tokenPayload['access_token'];
  if (typeof rawAccessToken !== 'string' || rawAccessToken.trim() === '') {
    throw new RemoteOAuthFlowError(
      'provider_error',
      'WeChat token exchange response did not include an access_token.',
    );
  }
  const accessToken = rawAccessToken.trim();

  const rawOpenId = tokenPayload['openid'];
  if (typeof rawOpenId !== 'string' || rawOpenId.trim() === '') {
    throw new RemoteOAuthFlowError(
      'provider_error',
      'WeChat token exchange response did not include an openid.',
    );
  }
  const tokenOpenId = rawOpenId.trim();
  const tokenUnionId = parseOptionalNonEmptyString(
    tokenPayload,
    'unionid',
    'WeChat token exchange',
  );

  const userUrl = new URL(`${provider.apiBaseUrl}/sns/userinfo`);
  userUrl.searchParams.set('access_token', accessToken);
  userUrl.searchParams.set('openid', tokenOpenId);
  userUrl.searchParams.set('lang', 'zh_CN');

  const allSecrets = [provider.clientSecret, accessToken];
  const userPayload = await fetchWeChatJson(
    fetchJson,
    userUrl.toString(),
    'WeChat user profile',
    allSecrets,
  );
  assertWeChatOk(userPayload, 'WeChat user profile', allSecrets);

  if (isSnapshotUser(userPayload)) {
    throw new RemoteOAuthFlowError(
      'not_authorized',
      `WeChat snapshot account is not permitted for provider "${provider.id}".`,
    );
  }

  const userOpenId = parseOptionalNonEmptyString(
    userPayload,
    'openid',
    'WeChat user profile',
  );
  if (userOpenId && userOpenId !== tokenOpenId) {
    throw new RemoteOAuthFlowError(
      'provider_error',
      'WeChat user profile openid does not match token response.',
    );
  }

  const userUnionId = parseOptionalNonEmptyString(
    userPayload,
    'unionid',
    'WeChat user profile',
  );
  if (tokenUnionId && userUnionId && tokenUnionId !== userUnionId) {
    throw new RemoteOAuthFlowError(
      'provider_error',
      'WeChat user profile unionid does not match token response.',
    );
  }

  const unionId = userUnionId || tokenUnionId;
  if (!unionId) {
    throw new RemoteOAuthFlowError(
      'provider_error',
      'WeChat login response missing required unionid (ensure the Website App is bound to a verified WeChat Open Platform account).',
    );
  }

  if (!provider.allowedSubjects.has(unionId)) {
    throw new RemoteOAuthFlowError(
      'not_authorized',
      `WeChat user (unionid=${unionId}) is not in the allowlist for provider "${provider.id}".`,
    );
  }

  const nickname =
    typeof userPayload['nickname'] === 'string'
      ? userPayload['nickname'].trim()
      : '';
  return {
    providerId: provider.id,
    providerType: 'wechat',
    subject: unionId,
    displayName: nickname || unionId,
  };
}
