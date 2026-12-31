/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_CLI_PARENT_SURFACE,
  ENV_JB_IDE,
  ENV_PARENT_SURFACE,
  ENV_REMOTE_WORKER,
  ENV_RUNTIME_ROLE,
} from './brand.js';
import {
  isLocalCliHost,
  isNativeCliTelemetrySource,
} from './native-cli-source.js';

describe('native CLI source classification', () => {
  beforeEach(() => {
    for (const name of [
      ENV_AGENT_SDK_ENTRYPOINT,
      ENV_CLI_PARENT_SURFACE,
      ENV_JB_IDE,
      ENV_PARENT_SURFACE,
      ENV_REMOTE_WORKER,
      ENV_RUNTIME_ROLE,
      'QWEN_CLOUD_WORKER',
      'QWEN_REMOTE_CONTROLLER',
    ]) {
      vi.stubEnv(name, '');
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows ACP and SDK to remain local CLI hosts', () => {
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, 'node-sdk');

    expect(isLocalCliHost()).toBe(true);
    expect(isNativeCliTelemetrySource()).toBe(false);

    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, '');
    expect(isNativeCliTelemetrySource({ getAcpMode: () => true })).toBe(false);
  });

  it.each([
    [ENV_JB_IDE, 'IntelliJ IDEA'],
    [ENV_REMOTE_WORKER, 'true'],
    [ENV_RUNTIME_ROLE, 'cloud_worker'],
    ['QWEN_CLOUD_WORKER', '1'],
    ['QWEN_REMOTE_CONTROLLER', '1'],
  ])('rejects a wrapped or remote host identified by %s', (name, value) => {
    vi.stubEnv(name, value);
    expect(isLocalCliHost()).toBe(false);
  });

  it('accepts only direct CLI and CI parent surfaces', () => {
    vi.stubEnv(ENV_PARENT_SURFACE, 'direct_cli');
    expect(isLocalCliHost()).toBe(true);

    vi.stubEnv(ENV_PARENT_SURFACE, 'ci');
    expect(isLocalCliHost()).toBe(true);

    vi.stubEnv(ENV_PARENT_SURFACE, 'jb_plugin');
    expect(isLocalCliHost()).toBe(false);

    delete process.env[ENV_PARENT_SURFACE];
    vi.stubEnv(ENV_CLI_PARENT_SURFACE, 'mobile_rc');
    expect(isLocalCliHost()).toBe(false);
  });
});
