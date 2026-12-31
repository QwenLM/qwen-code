/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXECUTION_POLICY_ENABLED_ENV,
  EXECUTION_POLICY_OPERATOR_ENV_KEYS,
  EXECUTION_POLICY_SESSION_ROOT_ENV,
} from '../services/shell-execution-policy.js';
import {
  ShellExecutionService,
  type ShellExecutionConfig,
} from '../services/shellExecutionService.js';
import { Config } from './config.js';

const policy = {
  enabled: true,
  filesystem: 'read-only',
  writablePaths: [],
  writableCwdSubdirs: ['artifacts'],
  failClosed: true,
} as const;

describe('Config shell execution policy', () => {
  let root: string;
  let initial: string;
  let other: string;
  let config: Config;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'qwen-policy-')));
    initial = path.join(root, 'initial');
    other = path.join(root, 'other');
    mkdirSync(initial);
    mkdirSync(other);
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, '.qwen'));
    for (const key of EXECUTION_POLICY_OPERATOR_ENV_KEYS) {
      vi.stubEnv(key, undefined);
    }
  });

  afterEach(async () => {
    try {
      await config?.shutdown();
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  function createConfig(
    shellExecutionConfig: ShellExecutionConfig,
    cwd = initial,
  ) {
    config = new Config({
      targetDir: initial,
      cwd,
      model: 'test-model',
      debugMode: false,
      chatRecording: false,
      bareMode: true,
      shellExecutionConfig,
    });
  }

  it('rejects a denied background launch before returning a process handle', async () => {
    createConfig({
      executionPolicy: { ...policy, bwrapPath: path.join(root, 'missing') },
    });
    await expect(
      ShellExecutionService.execute(
        'echo test',
        initial,
        () => {},
        new AbortController().signal,
        false,
        config.getShellExecutionConfig(),
      ),
    ).rejects.toThrow(/bwrap|not supported/);
  });

  it('keeps the original shell config shape when disabled', () => {
    createConfig({});
    expect(config.getShellExecutionConfig()).not.toHaveProperty(
      'executionPolicy',
    );
    expect(config.getShellExecutionConfig()).not.toHaveProperty('sessionRoot');
  });

  it('defaults to the initial target directory even when cwd differs', () => {
    createConfig({ executionPolicy: policy }, other);
    expect(config.getShellExecutionConfig()).toMatchObject({
      sessionRoot: initial,
      executionPolicy: { ...policy, sessionRoot: initial },
    });
  });

  it.each(['default', 'top-level', 'nested'])(
    'keeps the %s session root when the working directory changes',
    async (source) => {
      createConfig({
        ...(source === 'top-level' && { sessionRoot: initial }),
        executionPolicy:
          source === 'nested' ? { ...policy, sessionRoot: initial } : policy,
      });

      await config.relocateWorkingDirectory(other, other, {
        skipProcessChdir: true,
        skipArtifactMigration: true,
      });

      expect(config.getCwd()).toBe(other);
      expect(config.getShellExecutionConfig()).toMatchObject({
        sessionRoot: initial,
        executionPolicy: { ...policy, sessionRoot: initial },
      });
    },
  );

  it('rebinds an inherited root after a resize and a shell config round trip', () => {
    createConfig({ sessionRoot: initial, executionPolicy: policy });
    config.setShellExecutionConfig({ terminalWidth: 132 });
    config.setShellExecutionConfig({
      ...config.getShellExecutionConfig(),
      terminalHeight: 48,
    });
    config.setShellExecutionConfig({ sessionRoot: other });

    expect(config.getShellExecutionConfig()).toMatchObject({
      terminalWidth: 132,
      terminalHeight: 48,
      sessionRoot: other,
      executionPolicy: { ...policy, sessionRoot: other },
    });
  });

  it.each(['nested', 'environment'])(
    'preserves the %s policy root when only the top-level root changes',
    (source) => {
      if (source === 'environment') {
        vi.stubEnv(EXECUTION_POLICY_ENABLED_ENV, '1');
        vi.stubEnv(EXECUTION_POLICY_SESSION_ROOT_ENV, initial);
        createConfig({});
      } else {
        createConfig({ executionPolicy: { ...policy, sessionRoot: initial } });
      }

      config.setShellExecutionConfig({ sessionRoot: other });

      expect(config.getShellExecutionConfig()).toMatchObject({
        sessionRoot: other,
        executionPolicy: { enabled: true, sessionRoot: initial },
      });
    },
  );
});
