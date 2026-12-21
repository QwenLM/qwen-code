/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_REMOTE_WORKER,
} from './brand.js';
import type { Config } from './config.js';
import { inferEntrySurface } from './entry-surface.js';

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

function createConfig({ interactive = true, acp = false } = {}): Config {
  return {
    isInteractive: () => interactive,
    getAcpMode: () => acp,
  } as unknown as Config;
}
