/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// eslint-disable-next-line import/no-internal-modules -- The SDK only exports validators from its schema module.
import { zAuthMethod } from '@agentclientprotocol/sdk/dist/schema/zod.gen.js';
import { describe, expect, it } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  buildAuthMethods,
  pickAuthMethodsForAuthRequired,
} from './authMethods.js';

describe('ACP auth methods', () => {
  it('advertises one shared OpenAI key method', () => {
    const authMethods = buildAuthMethods();

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });

  it('preserves terminal metadata through ACP validation', () => {
    expect(zAuthMethod.parse(buildAuthMethods()[0])).toMatchObject({
      _meta: { type: 'terminal', args: ['--auth-type=openai'] },
    });
  });

  it('offers a one-shot terminal only when supported and allowed', () => {
    const methods = pickAuthMethodsForAuthRequired(undefined, undefined, true);
    expect(zAuthMethod.parse(methods[0])).toMatchObject({
      type: 'terminal',
      args: ['--no-acp', '--no-experimental-acp'],
      env: { QWEN_ACP_TERMINAL_AUTH: '1' },
    });
    expect(buildAuthMethods()[0]).not.toHaveProperty('type');
    expect(
      pickAuthMethodsForAuthRequired(undefined, AuthType.QWEN_OAUTH, true),
    ).toEqual([]);
  });

  it('uses the shared OpenAI method for a Responses session', () => {
    expect(pickAuthMethodsForAuthRequired('openai-responses')).toEqual(
      buildAuthMethods(),
    );
  });

  it('selects only the OpenAI method for a stored openai selection', () => {
    const authMethods = pickAuthMethodsForAuthRequired('openai');

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });

  it('falls back to working methods for a stored discontinued Qwen OAuth selection', () => {
    const authMethods = pickAuthMethodsForAuthRequired('qwen-oauth');

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });

  it('falls back to working methods for an unknown stored selection', () => {
    const authMethods = pickAuthMethodsForAuthRequired('not-a-real-auth-type');

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });

  it('returns only the enforced method when enforcedType matches an advertised method', () => {
    const authMethods = pickAuthMethodsForAuthRequired(
      AuthType.QWEN_OAUTH,
      AuthType.USE_OPENAI,
    );

    expect(authMethods.map((method) => method.id)).toEqual([
      AuthType.USE_OPENAI,
    ]);
  });

  it('does not fall back to disallowed methods when enforcedType has no advertised match', () => {
    expect(
      pickAuthMethodsForAuthRequired(AuthType.USE_OPENAI, AuthType.QWEN_OAUTH),
    ).toEqual([]);
    expect(
      pickAuthMethodsForAuthRequired(undefined, AuthType.USE_OPENAI_RESPONSES),
    ).toEqual([]);
  });
});
