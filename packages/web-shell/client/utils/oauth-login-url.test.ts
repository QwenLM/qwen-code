/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildOAuthLoginUrlForHref,
  getOAuthReturnTo,
  parsePublicOAuthProviders,
} from './oauth-login-url.js';

describe('oauth-login-url helpers', () => {
  it('parses github, oidc, dingtalk, and future valid slug provider types while rejecting malformed entries', () => {
    const parsed = parsePublicOAuthProviders([
      { id: 'github', type: 'github', label: 'GitHub' },
      { id: 'corp', type: 'oidc', label: 'Corp SSO' },
      { id: 'dingtalk', type: 'dingtalk', label: 'DingTalk' },
      { id: 'wechat', type: 'wechat', label: 'WeChat' },
      { id: 'wecom_prod', type: 'wecom-corp', label: 'WeCom' },
      { id: '../evil', type: 'dingtalk', label: 'Bad ID' },
      { id: 'upper', type: 'DingTalk', label: 'Uppercase Type' },
      { id: 'spaces', type: 'bad type', label: 'Space Type' },
      { type: 'dingtalk', label: 'No ID' },
      { id: 'dingtalk', label: 'No Type' },
      { id: 123, type: 'dingtalk', label: 'Numeric ID' },
      { id: 'dingtalk', type: 123, label: 'Numeric Type' },
      { id: 'empty-label', type: 'dingtalk', label: '   ' },
      { id: 'missing-label', type: 'dingtalk' },
      null,
      'not-an-object',
    ]);

    expect(parsed).toEqual([
      { id: 'github', type: 'github', label: 'GitHub' },
      { id: 'corp', type: 'oidc', label: 'Corp SSO' },
      { id: 'dingtalk', type: 'dingtalk', label: 'DingTalk' },
      { id: 'wechat', type: 'wechat', label: 'WeChat' },
      { id: 'wecom_prod', type: 'wecom-corp', label: 'WeCom' },
    ]);
    expect(parsePublicOAuthProviders(null)).toEqual([]);
    expect(parsePublicOAuthProviders({})).toEqual([]);
  });

  it('scrubs oauth_error and builds login URL for dingtalk', () => {
    expect(
      getOAuthReturnTo(
        'https://daemon.example.com/session/s1?tab=diff&oauth_error=not_authorized',
      ),
    ).toBe('/session/s1?tab=diff');
    expect(
      buildOAuthLoginUrlForHref(
        'https://daemon.example.com/',
        'dingtalk',
        'https://daemon.example.com/session/s1?oauth_error=access_denied',
      ),
    ).toBe(
      'https://daemon.example.com/auth/oauth/login/dingtalk?returnTo=%2Fsession%2Fs1',
    );
  });
});
