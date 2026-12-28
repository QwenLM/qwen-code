/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import {
  CUSTOM_API_KEY_ENV_PREFIX,
  generateCustomEnvKey,
} from '@qwen-code/qwen-code-core/providers/presets/custom-provider.js';
import {
  MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS,
  isAllowedManagedExtensionPassthroughEnvKey,
  managedExtensionEnvironment,
  parseManagedExtensionPassthroughEnv,
  resolveManagedExtensionPassthroughEnv,
} from './managed-extension-environment.js';

it('inherits only execution essentials and the selected extension settings', () => {
  const inherited = {
    PATH: '/bin',
    HOME: '/private/operator',
    LANG: 'en_US.UTF-8',
    QWEN_MANAGED_TOKEN: 'runtime-token',
    OTHER_EXTENSION_SECRET: 'other-secret',
    NODE_OPTIONS: '--require /private/preload.js',
  };
  expect(
    managedExtensionEnvironment(inherited, '/workspace/session', {
      SELECTED_SECRET: 'selected',
      QWEN_EXTENSION_ROOT: '/private/package',
    }),
  ).toEqual({
    PATH: '/bin',
    LANG: 'en_US.UTF-8',
    HOME: '/workspace/session',
    USERPROFILE: '/workspace/session',
    SELECTED_SECRET: 'selected',
    QWEN_EXTENSION_ROOT: '/private/package',
    PYTHONDONTWRITEBYTECODE: '1',
  });
  expect(inherited.HOME).toBe('/private/operator');
});

it('preserves container HOME and USERPROFILE when preserveHome is enabled while still stripping secrets', () => {
  const inherited = {
    PATH: '/bin',
    HOME: '/root',
    LANG: 'en_US.UTF-8',
    QWEN_MANAGED_TOKEN: 'runtime-token',
    NODE_OPTIONS: '--require /private/preload.js',
  };
  expect(
    managedExtensionEnvironment(
      inherited,
      '/workspace/session',
      { SELECTED_SECRET: 'selected' },
      { preserveHome: true },
    ),
  ).toEqual({
    PATH: '/bin',
    LANG: 'en_US.UTF-8',
    HOME: '/root',
    USERPROFILE: '/root',
    SELECTED_SECRET: 'selected',
    PYTHONDONTWRITEBYTECODE: '1',
  });
  expect(
    managedExtensionEnvironment(
      { PATH: '/bin', HOME: '' },
      '/workspace/session',
      {},
      { preserveHome: true },
    ),
  ).toEqual({
    PATH: '/bin',
    HOME: '/workspace/session',
    USERPROFILE: '/workspace/session',
    PYTHONDONTWRITEBYTECODE: '1',
  });
  expect(
    managedExtensionEnvironment(
      inherited,
      '/workspace/session',
      { HOME: '/custom/home' },
      { preserveHome: true },
    )['HOME'],
  ).toBe('/custom/home');
});

describe('opt-in non-secret passthroughEnv', () => {
  it('passes through explicitly allowlisted non-secret variables while stripping unallowlisted and blocked keys', () => {
    const inherited = {
      PATH: '/usr/bin:/bin',
      HOME: '/container/home',
      XDG_CONFIG_HOME: '/etc/sandbox/xdg',
      MYCLI_CONFIG_DIR: '/opt/mycli/config',
      CARGO_HOME: '/opt/cargo',
      UNLISTED_DIR: '/should/not/pass',
      OPENAI_API_KEY: 'sk-secret',
      DASHSCOPE_API_KEY: 'ds-secret',
      QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'broker-secret',
      QWEN_SERVER_TOKEN: 'server-secret',
      QWEN_MANAGED_TOKEN: 'managed-secret',
      NODE_OPTIONS: '--require /evil.js',
      PYTHONDONTWRITEBYTECODE: '0',
    };
    expect(
      managedExtensionEnvironment(
        inherited,
        '/workspace/session',
        {
          EXT_SETTING: 'from-extension',
          CARGO_HOME: '/ext/cargo',
          PYTHONDONTWRITEBYTECODE: '0',
        },
        {
          preserveHome: false,
          passthroughEnv: [
            'XDG_CONFIG_HOME',
            'MYCLI_CONFIG_DIR',
            'CARGO_HOME',
            'MISSING_VAR',
            // Defense in depth: blocked keys are ignored even if passed directly.
            'HOME',
            'USERPROFILE',
            'PYTHONDONTWRITEBYTECODE',
            'OPENAI_API_KEY',
            'DASHSCOPE_API_KEY',
            'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
            'QWEN_SERVER_TOKEN',
            'QWEN_MANAGED_TOKEN',
            'NODE_OPTIONS',
          ],
        },
      ),
    ).toEqual({
      PATH: '/usr/bin:/bin',
      XDG_CONFIG_HOME: '/etc/sandbox/xdg',
      MYCLI_CONFIG_DIR: '/opt/mycli/config',
      CARGO_HOME: '/ext/cargo',
      HOME: '/workspace/session',
      USERPROFILE: '/workspace/session',
      EXT_SETTING: 'from-extension',
      PYTHONDONTWRITEBYTECODE: '1',
    });
  });

  it('caps passthrough keys at MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS', () => {
    const keys = Array.from(
      { length: MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS + 5 },
      (_, index) => `TOOL_DIR_${index}`,
    );
    const inherited = Object.fromEntries(
      keys.map((key, index) => [key, `/opt/${index}`]),
    );
    const result = managedExtensionEnvironment(
      inherited,
      '/workspace/session',
      {},
      { passthroughEnv: keys },
    );
    expect(result['TOOL_DIR_0']).toBe('/opt/0');
    expect(
      result[`TOOL_DIR_${MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS - 1}`],
    ).toBe(`/opt/${MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS - 1}`);
    expect(
      result[`TOOL_DIR_${MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS}`],
    ).toBeUndefined();
  });

  it('ignores prototype property names when copying passthrough keys', () => {
    const result = managedExtensionEnvironment(
      { PATH: '/bin', XDG_CONFIG_HOME: '/etc/xdg' },
      '/workspace/session',
      {},
      { passthroughEnv: ['toString', 'constructor', 'XDG_CONFIG_HOME'] },
    );
    expect(Object.hasOwn(result, 'toString')).toBe(false);
    expect(Object.hasOwn(result, 'constructor')).toBe(false);
    expect(result['XDG_CONFIG_HOME']).toBe('/etc/xdg');
  });

  it.each([
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'MYCLI_CONFIG_DIR',
    'GH_CONFIG_DIR',
    'CARGO_HOME',
    'GOPATH',
    'JAVA_HOME',
    'KUBECONFIG',
    'AWS_SHARED_CREDENTIALS_FILE',
  ])('admits non-secret config/location key %s', (key) => {
    expect(isAllowedManagedExtensionPassthroughEnvKey(key)).toBe(true);
  });

  it.each([
    '',
    '1INVALID',
    'BAD-NAME',
    '*_CONFIG_DIR',
    'A'.repeat(129),
    'PYTHONDONTWRITEBYTECODE',
    'pythondontwritebytecode',
    'HOME',
    'home',
    'USERPROFILE',
    'QWEN_EXTENSION_ROOT',
    'CLAUDE_PLUGIN_ROOT',
    'extensionPath',
    'QWEN_HOME',
    'QWEN_DIR',
    'QWEN_MANAGED_TOKEN',
    'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
    'QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV',
    'QWEN_HOSTED_HARNESS_INSTANCE_ID',
    'QWEN_RUNTIME_DIR',
    'QWEN_SERVER_TOKEN',
    'QWEN_DAEMON_TOKEN',
    'QWEN_CODE_PRIVATE_ACP_CAPABILITY',
    'QWEN_OAUTH_TOKEN',
    'QWEN_UPDATE_BASE_URL',
    'NODE_OPTIONS',
    'node_options',
    'npm_config_node_options',
    'LD_PRELOAD',
    'BASH_ENV',
    'BASH_FUNC_foo%%',
    'OPENAI_API_KEY',
    'openai_api_key',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'DASHSCOPE_API_KEY',
    'GITHUB_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ACCESS_KEY_ID',
    'AWS_SESSION_TOKEN',
    'DB_PASSWORD',
    'SSH_PRIVATE_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'OTHER_EXTENSION_SECRET',
  ])('rejects invalid, reserved, loader, or sensitive key %j', (key) => {
    expect(isAllowedManagedExtensionPassthroughEnvKey(key)).toBe(false);
  });

  it('rejects generated custom-provider model credentials at startup and in the child environment', () => {
    const credentialKey = generateCustomEnvKey(
      AuthType.USE_OPENAI,
      'https://api.example.com/v1',
    );
    // The 12-hex endpoint suffix is what hides this key from the
    // sensitive-suffix rule, so pin the namespace the prefix rule relies on.
    expect(credentialKey.startsWith(CUSTOM_API_KEY_ENV_PREFIX)).toBe(true);
    const auxiliaryKey = `${credentialKey}_AUXILIARY`;

    expect(isAllowedManagedExtensionPassthroughEnvKey(credentialKey)).toBe(
      false,
    );
    expect(isAllowedManagedExtensionPassthroughEnvKey(auxiliaryKey)).toBe(
      false,
    );

    expect(
      parseManagedExtensionPassthroughEnv(['XDG_CONFIG_HOME', credentialKey]),
    ).toBeUndefined();
    expect(() =>
      resolveManagedExtensionPassthroughEnv(['XDG_CONFIG_HOME'], auxiliaryKey),
    ).toThrow(
      'Managed Runtime worker passthrough environment allowlist is invalid.',
    );

    expect(
      managedExtensionEnvironment(
        {
          PATH: '/bin',
          XDG_CONFIG_HOME: '/etc/xdg',
          [credentialKey]: 'sk-custom-provider',
        },
        '/workspace/session',
        {},
        { passthroughEnv: [credentialKey, auxiliaryKey, 'XDG_CONFIG_HOME'] },
      ),
    ).toEqual({
      PATH: '/bin',
      XDG_CONFIG_HOME: '/etc/xdg',
      HOME: '/workspace/session',
      USERPROFILE: '/workspace/session',
      PYTHONDONTWRITEBYTECODE: '1',
    });
  });

  it('parses and deduplicates valid passthrough lists and rejects malformed or oversized inputs', () => {
    expect(
      parseManagedExtensionPassthroughEnv([
        'XDG_CONFIG_HOME, MYCLI_CONFIG_DIR',
        'XDG_CONFIG_HOME',
        'CARGO_HOME',
      ]),
    ).toEqual(['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR', 'CARGO_HOME']);

    expect(parseManagedExtensionPassthroughEnv([''])).toBeUndefined();
    expect(parseManagedExtensionPassthroughEnv(['   '])).toBeUndefined();
    expect(
      parseManagedExtensionPassthroughEnv(['XDG_CONFIG_HOME,']),
    ).toBeUndefined();
    expect(
      parseManagedExtensionPassthroughEnv(['XDG_CONFIG_HOME,OPENAI_API_KEY']),
    ).toBeUndefined();
    const tooMany = Array.from(
      { length: MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS + 1 },
      (_, index) => `TOOL_DIR_${index}`,
    );
    expect(parseManagedExtensionPassthroughEnv(tooMany)).toBeUndefined();
  });

  it('merges CLI and env allowlists, ignores empty env value, and throws on invalid allowlists', () => {
    expect(resolveManagedExtensionPassthroughEnv(undefined, undefined)).toBe(
      undefined,
    );
    expect(resolveManagedExtensionPassthroughEnv(undefined, '   ')).toBe(
      undefined,
    );
    expect(
      resolveManagedExtensionPassthroughEnv(
        ['XDG_CONFIG_HOME'],
        'MYCLI_CONFIG_DIR, XDG_CONFIG_HOME',
      ),
    ).toEqual(['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR']);
    expect(() =>
      resolveManagedExtensionPassthroughEnv(undefined, 'OPENAI_API_KEY'),
    ).toThrow(
      'Managed Runtime worker passthrough environment allowlist is invalid.',
    );
    expect(() =>
      resolveManagedExtensionPassthroughEnv(
        ['PYTHONDONTWRITEBYTECODE'],
        undefined,
      ),
    ).toThrow(
      'Managed Runtime worker passthrough environment allowlist is invalid.',
    );
  });
});
