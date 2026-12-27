/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getServeHost,
  resetServeHost,
  setServeHost,
  type ServeHost,
} from './host.js';

describe('ServeHost registry', () => {
  afterEach(() => {
    resetServeHost();
    vi.unstubAllEnvs();
  });

  it('defaults to CLI_VERSION or unknown when no host is registered', async () => {
    vi.stubEnv('CLI_VERSION', '');
    await expect(getServeHost().getVersion()).resolves.toBe('unknown');
    expect(getServeHost().selfUpdate).toBeUndefined();

    vi.stubEnv('CLI_VERSION', '1.2.3');
    await expect(getServeHost().getVersion()).resolves.toBe('1.2.3');
  });

  it('defaults to the sandbox image the build defines', async () => {
    vi.stubEnv('CLI_SANDBOX_IMAGE_URI', undefined);
    await expect(
      getServeHost().getDefaultSandboxImage?.(),
    ).resolves.toBeUndefined();

    vi.stubEnv('CLI_SANDBOX_IMAGE_URI', 'ghcr.io/qwenlm/qwen-code:1.2.3');
    await expect(getServeHost().getDefaultSandboxImage?.()).resolves.toBe(
      'ghcr.io/qwenlm/qwen-code:1.2.3',
    );
  });

  it('returns the installed host until reset', async () => {
    const customHost: ServeHost = {
      getVersion: async () => '9.9.9',
    };
    setServeHost(customHost);
    expect(getServeHost()).toBe(customHost);
    await expect(getServeHost().getVersion()).resolves.toBe('9.9.9');

    resetServeHost();
    expect(getServeHost()).not.toBe(customHost);
  });
});
