/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RemoteOAuthFlowError,
  type ResolvedDingTalkOAuthProvider,
  type VerifiedOAuthIdentity,
} from './types.js';

export type FetchOAuthJson = (
  url: string,
  init: RequestInit,
  label: string,
) => Promise<Record<string, unknown>>;

export function buildDingTalkAuthorizationUrl(params: {
  provider: ResolvedDingTalkOAuthProvider;
  redirectUri: string;
  state: string;
}): string {
  const { provider, redirectUri, state } = params;
  const url = new URL(`${provider.authBaseUrl}/oauth2/auth`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', provider.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', provider.scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('prompt', 'consent');
  if (provider.corpId !== undefined) {
    url.searchParams.set('corpId', provider.corpId);
  }
  return url.toString();
}

export async function exchangeDingTalkCode(params: {
  provider: ResolvedDingTalkOAuthProvider;
  code: string;
  fetchJson: FetchOAuthJson;
}): Promise<VerifiedOAuthIdentity> {
  const { provider, code, fetchJson } = params;
  const tokenPayload = await fetchJson(
    `${provider.apiBaseUrl}/v1.0/oauth2/userAccessToken`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'qwen-code-daemon',
      },
      body: JSON.stringify({
        clientId: provider.clientId,
        clientSecret: provider.clientSecret,
        code,
        grantType: 'authorization_code',
      }),
    },
    'DingTalk token exchange',
  );

  const rawAccessToken = tokenPayload['accessToken'];
  if (typeof rawAccessToken !== 'string' || rawAccessToken.trim() === '') {
    const errCode =
      typeof tokenPayload['code'] === 'string'
        ? ` (${tokenPayload['code']})`
        : '';
    throw new RemoteOAuthFlowError(
      'provider_error',
      `DingTalk token exchange response did not include an accessToken${errCode}.`,
    );
  }
  const accessToken = rawAccessToken.trim();

  if (provider.allowedCorpIds.size > 0) {
    const corpId =
      typeof tokenPayload['corpId'] === 'string'
        ? tokenPayload['corpId'].trim()
        : '';
    if (!corpId || !provider.allowedCorpIds.has(corpId)) {
      throw new RemoteOAuthFlowError(
        'not_authorized',
        `DingTalk corpId "${corpId || '<missing>'}" is not in allowedCorpIds for provider "${provider.id}".`,
      );
    }
  }

  const userPayload = await fetchJson(
    `${provider.apiBaseUrl}/v1.0/contact/users/me`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
        'User-Agent': 'qwen-code-daemon',
      },
    },
    'DingTalk user profile',
  );

  const unionId =
    typeof userPayload['unionId'] === 'string'
      ? userPayload['unionId'].trim()
      : '';
  if (!unionId) {
    throw new RemoteOAuthFlowError(
      'provider_error',
      'DingTalk user profile missing required unionId.',
    );
  }

  if (userPayload['visitor'] === true) {
    throw new RemoteOAuthFlowError(
      'not_authorized',
      `DingTalk visitor account (unionId=${unionId}) is not permitted for provider "${provider.id}".`,
    );
  }

  if (!provider.allowedSubjects.has(unionId)) {
    throw new RemoteOAuthFlowError(
      'not_authorized',
      `DingTalk user (unionId=${unionId}) is not in the allowlist for provider "${provider.id}".`,
    );
  }

  const nick =
    typeof userPayload['nick'] === 'string' ? userPayload['nick'].trim() : '';
  return {
    providerId: provider.id,
    providerType: 'dingtalk',
    subject: unionId,
    displayName: nick || unionId,
  };
}
