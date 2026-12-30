/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  HookType,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { resolveEnvVarsInObjectWithHooks } from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import { computeHookKey } from '@qwen-code/serve/support/runtime/hooks-key.js';
import { serializeHookConfig } from './hooks-wire.js';

describe('serializeHookConfig wire boundary', () => {
  it('keeps resolved command env and raw exec args off the wire', () => {
    const config: HookConfig = {
      type: HookType.Command,
      command: './guard.sh',
      args: ['resolved-env-secret', 'check this'],
      argsForDisplay: ['${HOOK_TOKEN}', 'check this'],
      name: 'guard',
      description: 'runs the guard',
      timeout: 10,
      env: { TOKEN: 'resolved-env-secret', PATH: 'resolved-env-secret' },
      async: true,
      shell: 'bash',
      statusMessage: 'guarding',
    };
    const wire = serializeHookConfig(config);
    expect(wire).toEqual({
      type: 'command',
      command: './guard.sh',
      commandText: './guard.sh ${HOOK_TOKEN} "check this"',
      hasCustomPath: true,
      name: 'guard',
      description: 'runs the guard',
      timeout: 10,
      async: true,
      shell: 'bash',
      statusMessage: 'guarding',
    });
    expect(JSON.stringify(wire)).not.toContain('resolved-env-secret');
  });

  it('preserves an explicit requiresCheckout declaration', () => {
    for (const requiresCheckout of [false, true]) {
      expect(
        serializeHookConfig({
          type: HookType.Command,
          command: 'pwd',
          requiresCheckout,
        }),
      ).toEqual({ type: 'command', command: 'pwd', requiresCheckout });
    }
    expect(
      serializeHookConfig({ type: HookType.Command, command: 'pwd' }),
    ).not.toHaveProperty('requiresCheckout');
  });

  it('uses the unexpanded executable for both display fields', () => {
    const config = {
      type: HookType.Command as const,
      command: '/resolved-secret/run',
      commandForDisplay: '${BIN}/run',
      args: ['check'],
    };
    expect(serializeHookConfig(config)).toEqual({
      type: 'command',
      command: '${BIN}/run',
      commandText: '${BIN}/run check',
    });
  });

  it('keeps resolved http headers off the wire', () => {
    const config: HookConfig = {
      type: HookType.Http,
      url: 'https://hooks.example.com/stop',
      name: 'stop',
      timeout: 5,
      headers: { Authorization: 'Bearer resolved-env-secret' },
      allowedEnvVars: ['HOOK_TOKEN'],
      if: 'always',
      once: true,
      statusMessage: 'stopping',
    };
    const wire = serializeHookConfig(config);
    expect(wire).toEqual({
      type: 'http',
      url: 'https://hooks.example.com/stop',
      name: 'stop',
      timeout: 5,
      allowedEnvVars: ['HOOK_TOKEN'],
      if: 'always',
      once: true,
      statusMessage: 'stopping',
    });
    expect(JSON.stringify(wire)).not.toContain('resolved-env-secret');
  });

  it('detects a PATH override using only the operating system semantics', () => {
    const platform = vi.spyOn(process, 'platform', 'get');
    try {
      for (const [system, custom] of [
        ['linux', false],
        ['win32', true],
      ] as const satisfies ReadonlyArray<readonly [NodeJS.Platform, boolean]>) {
        platform.mockReturnValue(system);
        const wire = serializeHookConfig({
          type: HookType.Command,
          command: 'echo hi',
          env: { Path: '/custom-path' },
        });
        expect('hasCustomPath' in wire && wire.hasCustomPath).toBe(custom);
      }
    } finally {
      platform.mockRestore();
    }
  });

  it('shows literal HTTP URLs and prompts instead of resolved secret values', () => {
    const literalUrl = 'https://${HOOK_TOKEN}@example.invalid/hook';
    const literalPrompt = 'Inspect ${HOOK_TOKEN} without disclosing its value';
    const resolved = resolveEnvVarsInObjectWithHooks(
      {
        hooks: {
          Notification: [
            {
              matcher: 'notification-$HOOK_TOKEN',
              hooks: [
                {
                  type: HookType.Http,
                  name: 'notify-$HOOK_TOKEN',
                  description: 'http-$HOOK_TOKEN',
                  statusMessage: 'called-$HOOK_TOKEN',
                  if: '$HOOK_TOKEN',
                  allowedEnvVars: ['R8_$HOOK_TOKEN'],
                  url: literalUrl,
                },
                {
                  type: HookType.Prompt,
                  name: 'prompt-$HOOK_TOKEN',
                  description: 'prompt-$HOOK_TOKEN',
                  statusMessage: 'done-$HOOK_TOKEN',
                  model: 'model-$HOOK_TOKEN',
                  prompt: literalPrompt,
                },
                {
                  type: HookType.Function,
                  id: 'function-$HOOK_TOKEN',
                  name: 'function-$HOOK_TOKEN',
                  errorMessage: 'error-$HOOK_TOKEN',
                  callback: async () => true,
                },
              ],
            },
          ],
        },
      },
      { HOOK_TOKEN: 'resolved-url-secret' },
      { processEnvFallback: false },
    );
    const wire = resolved.hooks.Notification?.[0]?.hooks.map((hook) =>
      serializeHookConfig(hook as HookConfig),
    );
    expect(JSON.stringify(wire)).not.toContain('resolved-url-secret');
    expect(wire).toEqual([
      expect.objectContaining({
        type: HookType.Http,
        url: literalUrl,
        name: 'notify-$HOOK_TOKEN',
        description: 'http-$HOOK_TOKEN',
        statusMessage: 'called-$HOOK_TOKEN',
        if: '$HOOK_TOKEN',
        allowedEnvVars: ['R8_$HOOK_TOKEN'],
      }),
      expect.objectContaining({
        type: HookType.Prompt,
        prompt: literalPrompt,
        name: 'prompt-$HOOK_TOKEN',
        description: 'prompt-$HOOK_TOKEN',
        statusMessage: 'done-$HOOK_TOKEN',
        model: 'model-$HOOK_TOKEN',
      }),
      expect.objectContaining({
        type: HookType.Function,
        id: 'function-$HOOK_TOKEN',
        name: 'function-$HOOK_TOKEN',
        errorMessage: 'error-$HOOK_TOKEN',
      }),
    ]);
    for (const hook of resolved.hooks.Notification?.[0]?.hooks ?? []) {
      const matcher = resolved.hooks.Notification?.[0]?.matcher;
      const canonical =
        hook.type === HookType.Http
          ? { type: hook.type, url: hook.url }
          : hook.type === HookType.Prompt
            ? { type: hook.type, prompt: hook.prompt }
            : { type: hook.type, id: hook.id };
      expect(computeHookKey('Notification', matcher, hook)).toBe(
        computeHookKey('Notification', matcher, canonical),
      );
    }
  });

  it.each([
    [
      'https://user:s3cret@h.invalid/a@b',
      'https://***REDACTED***@h.invalid/a@b',
    ],
    ['https://s3cret@h.invalid', 'https://***REDACTED***@h.invalid'],
    ['https://user:s3@cret@h.invalid/', 'https://***REDACTED***@h.invalid/'],
    ['https://user:s3 cret@h.invalid/', 'https://***REDACTED***@h.invalid/'],
    ['https:user:s3cret@h.invalid/', 'https:***REDACTED***@h.invalid/'],
    [
      'https:\n/\t/user:s3cret@h.invalid/',
      'https:\n/\t/***REDACTED***@h.invalid/',
    ],
    ['https://user:s3cret@${HOST}/x', 'https://***REDACTED***@${HOST}/x'],
    ['https://${USER}:s3cret@h.invalid/', 'https://***REDACTED***@h.invalid/'],
    [
      'https://${USER}:${PASS}@h.invalid/',
      'https://${USER}:${PASS}@h.invalid/',
    ],
    ['https://h.invalid/a@b?to=c@d', 'https://h.invalid/a@b?to=c@d'],
    ['https://h.invalid?to=c@d', 'https://h.invalid?to=c@d'],
    ['https://:@h.invalid/', 'https://:@h.invalid/'],
    ['${BASE_URL}/hook', '${BASE_URL}/hook'],
  ])('shows the HTTP URL %s as %s', (url, shown) => {
    expect(serializeHookConfig({ type: HookType.Http, url })).toEqual({
      type: 'http',
      url: shown,
    });
  });

  const templatedPort = {
    url: 'https://${HOOK_USER}:${HOOK_TOKEN}@h.invalid:${HOOK_PORT}/hook',
    env: {
      HOOK_USER: 'fixture@h.invalid',
      HOOK_TOKEN: 'fixture-value',
      HOOK_PORT: '9443',
    },
  };
  const templatedUserinfo =
    'https://${HOOK_USERINFO}@h.invalid:${HOOK_PORT}/hook';
  const templatedBase = {
    url: '${HOOK_BASE_URL}/hooks/${HOOK_PATH}',
    env: {
      HOOK_BASE_URL: 'https://fixture:fixture-value@h.invalid',
      HOOK_PATH: 'notification',
    },
  };
  const templatedQuery = {
    ...templatedBase,
    url: '${HOOK_BASE_URL}?event=${HOOK_PATH}',
  };
  const templatedBareQuery = {
    ...templatedQuery,
    url: '$HOOK_BASE_URL?event=${HOOK_PATH}',
  };

  it.each<[string, Record<string, string>, string]>([
    [
      '${PREFIX}user:s3cret@h.invalid/hook',
      { PREFIX: 'https://' },
      '${PREFIX}***REDACTED***@h.invalid/hook',
    ],
    [
      '$PREFIX://user:s3cret@h.invalid/hook',
      { PREFIX: 'https' },
      '$PREFIX://***REDACTED***@h.invalid/hook',
    ],
    [
      'https://user:s3cret@label-${PREFIX}/hook',
      { PREFIX: '@h.invalid' },
      '***REDACTED***',
    ],
    [
      'https://${USER}:${TOKEN}@label-${PREFIX}/hook',
      { PREFIX: '@h.invalid' },
      '***REDACTED***',
    ],
    [
      '${PREFIX}team@org',
      { PREFIX: 'https://h.invalid/hooks/' },
      '${PREFIX}team@org',
    ],
    [templatedPort.url, templatedPort.env, templatedPort.url],
    [
      templatedUserinfo,
      { HOOK_USERINFO: 'fixture@h.invalid:fixture-value', HOOK_PORT: '9443' },
      templatedUserinfo,
    ],
    [templatedBase.url, templatedBase.env, templatedBase.url],
    [templatedQuery.url, templatedQuery.env, templatedQuery.url],
    [templatedBareQuery.url, templatedBareQuery.env, templatedBareQuery.url],
  ])('uses the resolved URL to interpret %s', (url, env, shown) => {
    const hook: HookConfig = { type: HookType.Http, url };
    const { hooks } = resolveEnvVarsInObjectWithHooks(
      { hooks: { Notification: [{ hooks: [hook] }] } },
      env,
      { processEnvFallback: false },
    );
    expect(serializeHookConfig(hooks.Notification[0].hooks[0])).toEqual({
      type: 'http',
      url: shown,
    });
  });

  it.each([
    {
      url: '${HOOK_BASE_URL}team@org',
      env: { HOOK_BASE_URL: 'https://h.invalid/hooks/' },
    },
    {
      url: 'https://${HOOK_HOST_PATH}team@org',
      env: { HOOK_HOST_PATH: 'h.invalid/hooks/' },
    },
    {
      url: 'https://${HOOK_USER}:${HOOK_TOKEN}@${HOOK_HOST}/hook',
      env: {
        HOOK_USER: 'fixture@example.invalid',
        HOOK_TOKEN: 'fixture-value',
        HOOK_HOST: 'h.invalid',
      },
    },
    templatedPort,
    templatedBase,
    templatedQuery,
    templatedBareQuery,
  ])('preserves $url after runtime URL expansion', ({ url, env }) => {
    const allowedEnvVars = Object.keys(env);
    try {
      for (const [name, value] of Object.entries(env)) {
        vi.stubEnv(name, value);
      }
      expect(
        serializeHookConfig({ type: HookType.Http, url, allowedEnvVars }),
      ).toEqual({ type: 'http', url, allowedEnvVars });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('omits commandText for a shell-form command and passes other types through', () => {
    expect(
      serializeHookConfig({
        type: HookType.Command,
        command: 'echo hi',
        env: { TOKEN: 'resolved-env-secret' },
      }),
    ).toEqual({ type: 'command', command: 'echo hi' });
    expect(
      serializeHookConfig({
        type: HookType.Function,
        id: 'goal',
        callback: async () => true,
        errorMessage: 'x',
      }),
    ).toEqual({ type: 'function', id: 'goal', errorMessage: 'x' });
    expect(
      serializeHookConfig({
        type: HookType.Prompt,
        prompt: 'bye',
        model: 'm',
      }),
    ).toEqual({ type: 'prompt', prompt: 'bye', model: 'm' });
  });

  it('rejects expanded object-shaped config fields without dropping valid scalars', () => {
    const secret = 'nested-runtime-secret';
    const resolved = resolveEnvVarsInObjectWithHooks(
      {
        hooks: {
          type: HookType.Command,
          command: 'echo ok',
          timeout: { token: '$HOOK_SECRET' },
          async: { token: '$HOOK_SECRET' },
          shell: 'bash',
        },
      },
      { HOOK_SECRET: secret },
      { processEnvFallback: false },
    ).hooks as {
      timeout: { token: string };
      async: { token: string };
    };
    expect(resolved.timeout.token).toBe(secret);
    expect(resolved.async.token).toBe(secret);
    const wire = serializeHookConfig(resolved as unknown as HookConfig);
    expect(wire).toEqual({
      type: HookType.Command,
      command: 'echo ok',
      shell: 'bash',
    });
    const normal = serializeHookConfig({
      type: HookType.Command,
      command: 'echo ok',
      timeout: 30,
      async: true,
      shell: 'bash',
    });
    expect(normal).toEqual({
      type: HookType.Command,
      command: 'echo ok',
      timeout: 30,
      async: true,
      shell: 'bash',
    });
  });

  it('does not serialize an object command or arguments containing objects', () => {
    const secret = 'nested-command-secret';
    const resolved = resolveEnvVarsInObjectWithHooks(
      {
        hooks: {
          type: HookType.Command,
          command: { token: '$HOOK_SECRET' },
          args: ['--check', { token: '$HOOK_SECRET' }],
          timeout: 30,
          async: false,
          shell: 'powershell',
        },
      },
      { HOOK_SECRET: secret },
      { processEnvFallback: false },
    ).hooks as { command: { token: string } };
    expect(resolved.command.token).toBe(secret);
    const wire = serializeHookConfig(resolved as unknown as HookConfig);
    expect(wire).toEqual({
      type: HookType.Command,
      command: '',
      timeout: 30,
      async: false,
      shell: 'powershell',
    });
    expect(JSON.stringify(wire)).not.toContain(secret);
  });

  it('rejects nested HTTP metadata but preserves literal text and ordinary numbers', () => {
    const secret = 'nested-http-secret';
    const resolved = resolveEnvVarsInObjectWithHooks(
      {
        hooks: {
          type: HookType.Http,
          url: 'https://example.invalid/hook',
          timeout: { token: '$HOOK_SECRET' },
          once: { token: '$HOOK_SECRET' },
          allowedEnvVars: ['SAFE_NAME', { token: '$HOOK_SECRET' }],
        },
      },
      { HOOK_SECRET: secret },
      { processEnvFallback: false },
    ).hooks;
    const wire = serializeHookConfig(resolved as unknown as HookConfig);
    expect(wire).toEqual({
      type: HookType.Http,
      url: 'https://example.invalid/hook',
    });
    expect(JSON.stringify(wire)).not.toContain(secret);
    expect(
      serializeHookConfig({
        type: HookType.Prompt,
        prompt: 'literal prompt',
        timeout: 30,
      }),
    ).toEqual({ type: HookType.Prompt, prompt: 'literal prompt', timeout: 30 });
  });
});
