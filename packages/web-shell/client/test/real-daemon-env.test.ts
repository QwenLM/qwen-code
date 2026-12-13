// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildDaemonEnv } from '../e2e/utils/real-daemon-server';

describe('buildDaemonEnv', () => {
  it('scrubs inherited session/config knobs and pins both config homes', () => {
    const env = buildDaemonEnv(
      {
        HOME: '/real/home',
        QWEN_HOME: '/real/home/.qwen',
        QWEN_CONFIG_DIR: '/real/config',
        QWEN_CLI_HOME: '/real/cli',
        QWEN_CONFIG_DIR_NAME: '.real',
        QWEN_CODE_SESSION_ID: 'leaked-session',
        QWEN_CODE_API_KEY: 'leaked-key',
        QWEN_SERVER_TOKEN: 'leaked-token',
        QWEN_MODEL: 'leaked-model',
        OPENAI_API_KEY: 'leaked-openai-key',
        OPENAI_BASE_URL: 'https://real.provider/v1',
        OPENAI_MODEL: 'leaked-openai-model',
        PATH: '/usr/bin',
      },
      '/tmp/rig/home',
    );
    expect(env.QWEN_HOME).toBe('/tmp/rig/home/.qwen');
    expect(env.QWEN_RUNTIME_DIR).toBe('/tmp/rig/home/.qwen');
    expect(env.HOME).toBe('/tmp/rig/home');
    expect(env.PATH).toBe('/usr/bin');
    for (const key of [
      'QWEN_CONFIG_DIR',
      'QWEN_CLI_HOME',
      'QWEN_CONFIG_DIR_NAME',
      'QWEN_CODE_SESSION_ID',
      'QWEN_CODE_API_KEY',
      'QWEN_SERVER_TOKEN',
      'QWEN_MODEL',
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_MODEL',
    ]) {
      expect(env[key]).toBeUndefined();
    }
  });
});
