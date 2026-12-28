/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { resolveRemoteOAuthConfig } from './index.js';

describe('OAuth provider-exclusive config field symmetry', () => {
  it('enforces corpId membership in allowedCorpIds and rejects cross-type DingTalk fields on github/oidc', () => {
    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-id',
              clientSecret: 'ding-secret',
              allowedSubjects: ['union-1'],
              allowedCorpIds: ['corp-B'],
              corpId: 'corp-A',
            },
          ],
        },
        {},
      ),
    ).toThrow(/corpId.*allowedCorpIds/);

    for (const type of ['github', 'oidc'] as const) {
      const baseProvider =
        type === 'github'
          ? {
              id: 'p1',
              type: 'github' as const,
              clientId: 'cid',
              clientSecret: 'sec',
              allowedSubjects: ['123'],
            }
          : {
              id: 'p1',
              type: 'oidc' as const,
              issuer: 'https://idp.example.com',
              clientId: 'cid',
              clientSecret: 'sec',
              allowedSubjects: ['sub-1'],
            };

      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...baseProvider, allowedCorpIds: ['corp-1'] }],
          },
          {},
        ),
      ).toThrow(/does not support allowedCorpIds/);

      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...baseProvider, allowedCorpIds: [] }],
          },
          {},
        ),
      ).toThrow(/does not support allowedCorpIds/);

      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...baseProvider, corpId: 'corp-1' }],
          },
          {},
        ),
      ).toThrow(/does not support corpId/);

      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [
              { ...baseProvider, authBaseUrl: 'https://login.example.com' },
            ],
          },
          {},
        ),
      ).toThrow(/does not support authBaseUrl/);

      // GitHub <-> OIDC exclusive keys are rejected symmetrically too, so a
      // copy-pasted block cannot silently drop access-control or endpoint intent.
      // Presence is `!== undefined`: falsy scalars (empty string, null, false, 0)
      // must reject just like a populated value, so a truthiness check cannot pass.
      const foreignOverrides =
        type === 'github'
          ? ([
              [
                { issuer: 'https://idp.example.com' },
                /does not support issuer/,
              ],
              [{ issuer: '' }, /does not support issuer/],
              [
                { issuer: null as unknown as string },
                /does not support issuer/,
              ],
              [
                { issuer: false as unknown as string },
                /does not support issuer/,
              ],
              [{ issuer: 0 as unknown as string }, /does not support issuer/],
              [{ allowedEmails: [] }, /does not support allowedEmails/],
              [
                { allowedEmails: null as unknown as string[] },
                /does not support allowedEmails/,
              ],
              [
                { allowedEmails: ['a@example.com'] },
                /does not support allowedEmails/,
              ],
            ] as const)
          : ([
              [
                { webBaseUrl: 'https://github.com' },
                /does not support webBaseUrl/,
              ],
              [{ webBaseUrl: '' }, /does not support webBaseUrl/],
              [
                {
                  apiBaseUrl: null as unknown as string,
                },
                /does not support apiBaseUrl/,
              ],
              [
                { apiBaseUrl: 'https://api.github.com' },
                /does not support apiBaseUrl/,
              ],
              [{ allowedLogins: [] }, /does not support allowedLogins/],
              [
                { allowedLogins: false as unknown as string[] },
                /does not support allowedLogins/,
              ],
              [{ allowedLogins: ['alice'] }, /does not support allowedLogins/],
            ] as const);
      for (const [override, pattern] of foreignOverrides) {
        expect(() =>
          resolveRemoteOAuthConfig(
            {
              enabled: true,
              publicOrigin: 'https://daemon.example.com',
              providers: [{ ...baseProvider, ...override }],
            },
            {},
          ),
        ).toThrow(pattern);
      }
    }

    const baseDingTalk = {
      id: 'dingtalk',
      type: 'dingtalk' as const,
      clientId: 'ding-id',
      clientSecret: 'ding-secret',
      allowedSubjects: ['union-1'],
    };
    for (const [override, pattern] of [
      [{ allowedEmails: [] }, /does not support allowedEmails/],
      [
        { allowedEmails: null as unknown as string[] },
        /does not support allowedEmails/,
      ],
      [{ allowedLogins: [] }, /does not support allowedLogins/],
      [
        { allowedLogins: '' as unknown as string[] },
        /does not support allowedLogins/,
      ],
      [{ issuer: 'https://idp.example.com' }, /does not support issuer/],
      [{ issuer: 0 as unknown as string }, /does not support issuer/],
      [{ webBaseUrl: 'https://github.com' }, /does not support webBaseUrl/],
      [
        { webBaseUrl: false as unknown as string },
        /does not support webBaseUrl/,
      ],
    ] as const) {
      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...baseDingTalk, ...override }],
          },
          {},
        ),
      ).toThrow(pattern);
    }
  });

  it('still accepts every provider-exclusive key on the provider types that consume it', () => {
    const resolve = (provider: Record<string, unknown>) =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [provider as never],
        },
        {},
      )!;

    expect(
      resolve({
        id: 'github',
        type: 'github',
        clientId: 'cid',
        clientSecret: 'sec',
        allowedSubjects: ['123'],
        allowedLogins: ['alice'],
        webBaseUrl: 'https://ghe.example.com',
        apiBaseUrl: 'https://ghe.example.com/api/v3',
      }).providers,
    ).toHaveLength(1);

    expect(
      resolve({
        id: 'corp',
        type: 'oidc',
        issuer: 'https://idp.example.com',
        clientId: 'cid',
        clientSecret: 'sec',
        allowedSubjects: ['sub-1'],
        allowedEmails: ['alice@example.com'],
      }).providers,
    ).toHaveLength(1);

    expect(
      resolve({
        id: 'dingtalk',
        type: 'dingtalk',
        clientId: 'cid',
        clientSecret: 'sec',
        allowedSubjects: ['union-1'],
        allowedCorpIds: ['corp-1'],
        corpId: 'corp-1',
        authBaseUrl: 'https://login.example.com',
        apiBaseUrl: 'https://api.example.com',
      }).providers,
    ).toHaveLength(1);

    expect(
      resolve({
        id: 'wechat',
        type: 'wechat',
        clientId: 'wx-cid',
        clientSecret: 'wx-sec',
        allowedSubjects: ['wx-union-1'],
        authBaseUrl: 'https://open.example.com',
        apiBaseUrl: 'https://api.example.com',
      }).providers,
    ).toHaveLength(1);
  });
});
