// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { buildDaemonEnv } from '../e2e/utils/real-daemon-server';

describe('buildDaemonEnv', () => {
  it('scrubs inherited session/config/proxy knobs and pins both config homes', () => {
    const home = join('/tmp', 'rig', 'home');
    const env = buildDaemonEnv(
      {
        HOME: join('/real', 'home'),
        QWEN_HOME: join('/real', 'home', '.qwen'),
        QWEN_CONFIG_DIR: join('/real', 'config'),
        QWEN_CLI_HOME: join('/real', 'cli'),
        QWEN_CONFIG_DIR_NAME: '.real',
        QWEN_CONVERSATIONS_DIR: join('/real', 'conversations'),
        QWEN_CODE_SESSION_ID: 'leaked-session',
        QWEN_CODE_API_KEY: 'leaked-key',
        QWEN_SERVER_TOKEN: 'leaked-token',
        QWEN_MODEL: 'leaked-model',
        OPENAI_API_KEY: 'leaked-openai-key',
        OPENAI_BASE_URL: 'https://real.provider/v1',
        OPENAI_MODEL: 'leaked-openai-model',
        HTTPS_PROXY: 'http://corp.proxy:8080',
        HTTP_PROXY: 'http://corp.proxy:8080',
        ALL_PROXY: 'socks5://corp.proxy:1080',
        NO_PROXY: 'example.com',
        PATH: '/usr/bin',
      },
      home,
    );
    expect(env.QWEN_HOME).toBe(join(home, '.qwen'));
    expect(env.QWEN_RUNTIME_DIR).toBe(join(home, '.qwen'));
    expect(env.HOME).toBe(home);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.NO_PROXY).toBe('127.0.0.1,localhost');
    expect(env.no_proxy).toBe('127.0.0.1,localhost');
    for (const key of [
      'QWEN_CONFIG_DIR',
      'QWEN_CLI_HOME',
      'QWEN_CONFIG_DIR_NAME',
      'QWEN_CONVERSATIONS_DIR',
      'QWEN_CODE_SESSION_ID',
      'QWEN_CODE_API_KEY',
      'QWEN_SERVER_TOKEN',
      'QWEN_MODEL',
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_MODEL',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
    ]) {
      expect(env[key]).toBeUndefined();
    }
  });
});
