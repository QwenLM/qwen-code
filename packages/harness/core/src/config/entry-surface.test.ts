/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRAND_FIXED_ENV_PREFIX,
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_REMOTE_WORKER,
  ENV_RUNTIME_ROLE,
} from './brand.js';
import type { Config } from './config.js';
import { getEntrySurface, inferEntrySurface } from './entry-surface.js';

const CLOUD_WORKER_ENV = `${BRAND_FIXED_ENV_PREFIX}CLOUD_WORKER`;
const REMOTE_CONTROLLER_ENV = `${BRAND_FIXED_ENV_PREFIX}REMOTE_CONTROLLER`;

describe('inferEntrySurface', () => {
  beforeEach(() => {
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, '');
    vi.stubEnv(ENV_REMOTE_WORKER, '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    [{ interactive: true, acp: false }, 'tui'],
    [{ interactive: false, acp: false }, 'headless'],
    [{ interactive: true, acp: true }, 'acp'],
  ] as const)('infers local entry config %o as %s', (input, expected) => {
    expect(inferEntrySurface(createConfig(input))).toBe(expected);
  });

  it('detects SDK and gives remote workers highest precedence', () => {
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, 'node-sdk');
    expect(inferEntrySurface(createConfig())).toBe('sdk');

    vi.stubEnv(ENV_REMOTE_WORKER, 'true');
    expect(inferEntrySurface(createConfig({ acp: true }))).toBe(
      'remote_worker',
    );
  });
});

describe('getEntrySurface', () => {
  const originalArgv = process.argv;
  const stdinIsTTY = process.stdin.isTTY;
  const stdoutIsTTY = process.stdout.isTTY;

  beforeEach(() => {
    process.argv = ['node', 'qoder.js'];
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, '');
    vi.stubEnv(ENV_REMOTE_WORKER, '');
    vi.stubEnv(ENV_RUNTIME_ROLE, '');
    vi.stubEnv(CLOUD_WORKER_ENV, '');
    vi.stubEnv(REMOTE_CONTROLLER_ENV, '');
    vi.stubEnv('CI', '');
    vi.stubEnv('GITHUB_ACTIONS', '');
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
  });

  afterEach(() => {
    process.argv = originalArgv;
    Object.defineProperty(process.stdin, 'isTTY', {
      value: stdinIsTTY,
      configurable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      value: stdoutIsTTY,
      configurable: true,
    });
    vi.unstubAllEnvs();
  });

  it.each([
    [[], 'tui'],
    [['hello'], 'tui'],
    [['--sdk'], 'sdk'],
    [['--sdk', '--acp', '-p'], 'sdk'],
    [['--acp'], 'acp'],
    [['--acp', '-p'], 'acp'],
    [['-p', 'hello'], 'headless'],
    [['-yp', 'hello'], 'headless'],
    [['--print', 'hello'], 'headless'],
    [['--prompt', 'hello'], 'headless'],
    [['--prompt=hello'], 'headless'],
    [['--input-format', 'stream-json'], 'headless'],
    [['--input-format=stream-json'], 'headless'],
    [['--input-format', 'text'], 'tui'],
    [['-i', 'hello'], 'tui'],
    [['--prompt-interactive=--acp'], 'tui'],
    [['--prompt=--sdk'], 'headless'],
    [['--model', 'model-1', '--acp'], 'acp'],
    [['--', '--sdk', '--acp', '-p'], 'tui'],
    [['--prompt'], 'headless'],
  ] as const)('从参数 %j 推导为 %s', (args, expected) => {
    process.argv = ['node', 'qoder.js', ...args];
    expect(getEntrySurface()).toBe(expected);
  });

  it('SDK 环境优先于非交互标记，ACP 参数优先于 SDK 环境', () => {
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, 'sdk-ts');
    process.argv = ['node', 'qoder.js', '-p'];
    expect(getEntrySurface()).toBe('sdk');
    process.argv = ['node', 'qoder.js', '--acp'];
    expect(getEntrySurface()).toBe('acp');
  });

  it.each(['1', 'true', 'yes', 'on'])(
    'Worker 启动标记 %s 优先于角色提示和参数',
    (value) => {
      vi.stubEnv(ENV_REMOTE_WORKER, value);
      vi.stubEnv(ENV_RUNTIME_ROLE, 'cloud_worker');
      process.argv = ['node', 'qoder.js', '--sdk', '--acp'];
      expect(getEntrySurface()).toBe('remote_worker');
    },
  );

  it.each([
    [ENV_RUNTIME_ROLE, 'rc_worker', 'remote_worker'],
    [ENV_RUNTIME_ROLE, 'cloud_worker', 'cloud_worker'],
    [ENV_RUNTIME_ROLE, 'rc_controller', 'remote_controller'],
    [CLOUD_WORKER_ENV, '1', 'cloud_worker'],
    [REMOTE_CONTROLLER_ENV, '1', 'remote_controller'],
  ])('从 %s=%s 上报为 %s', (name, value, expected) => {
    vi.stubEnv(name, value);
    process.argv = ['node', 'qoder.js', '--sdk'];
    expect(getEntrySurface()).toBe(expected);
  });

  it('Worker 的 false 标记不会误判', () => {
    vi.stubEnv(ENV_REMOTE_WORKER, 'false');
    expect(getEntrySurface()).toBe('tui');
  });

  it.each(['stdin', 'stdout'] as const)('%s 非 TTY 时为 headless', (name) => {
    Object.defineProperty(process[name], 'isTTY', {
      value: false,
      configurable: true,
    });
    expect(getEntrySurface()).toBe('headless');
  });

  it.each(['CI', 'GITHUB_ACTIONS'])('%s 环境为 headless', (name) => {
    vi.stubEnv(name, 'true');
    expect(getEntrySurface()).toBe('headless');
    process.argv = ['node', 'qoder.js', '--acp'];
    expect(getEntrySurface()).toBe('acp');
  });
});

function createConfig({ interactive = true, acp = false } = {}): Config {
  return {
    isInteractive: () => interactive,
    getAcpMode: () => acp,
  } as unknown as Config;
}
