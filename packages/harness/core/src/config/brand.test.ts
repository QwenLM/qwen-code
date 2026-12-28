/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  BRAND_FIXED_ENV_PREFIX,
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_AGENT_SDK_LANGUAGE,
  ENV_AGENT_SDK_VERSION,
  ENV_INTEGRATION_ID,
  ENV_JB_IDE,
  positiveIntegerFromEnv,
} from './brand.js';

async function importBrandForSite(site: 'global' | 'cn') {
  vi.resetModules();

  vi.stubEnv('BRAND_ENV_PREFIX', site === 'cn' ? 'EXAMPLE_CN_' : 'EXAMPLE_');
  vi.stubEnv('BRAND_FIXED_ENV_PREFIX', 'EXAMPLE_');
  return import('./brand.js');
}

describe('positiveIntegerFromEnv', () => {
  const name = 'TEST_POSITIVE_INTEGER';
  afterEach(() => vi.unstubAllEnvs());

  it('returns a configured positive integer', () => {
    vi.stubEnv(name, '7');
    expect(positiveIntegerFromEnv(name, 50)).toBe(7);
  });

  it.each([undefined, '', '0', '-1', '1.5', '50junk', '9007199254740992'])(
    'falls back for %j',
    (value) => {
      vi.stubEnv(name, value);
      expect(positiveIntegerFromEnv(name, 50)).toBe(50);
    },
  );
});

describe('host integration environment names', () => {
  it('uses the site-independent namespace for host integration env vars', () => {
    expect(ENV_INTEGRATION_ID).toBe(`${BRAND_FIXED_ENV_PREFIX}INTEGRATION_ID`);
    expect(ENV_AGENT_SDK_ENTRYPOINT).toBe(
      `${BRAND_FIXED_ENV_PREFIX}AGENT_SDK_ENTRYPOINT`,
    );
    expect(ENV_AGENT_SDK_VERSION).toBe(
      `${BRAND_FIXED_ENV_PREFIX}AGENT_SDK_VERSION`,
    );
    expect(ENV_AGENT_SDK_LANGUAGE).toBe(
      `${BRAND_FIXED_ENV_PREFIX}AGENT_SDK_LANGUAGE`,
    );
    expect(ENV_JB_IDE).toBe('JB_IDE');
  });
});

describe('config directory environment names', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    ['global', 'EXAMPLE_CONFIG_DIR_NAME'],
    ['cn', 'EXAMPLE_CN_CONFIG_DIR_NAME'],
  ] as const)('exports the %s site variable', async (site, expected) => {
    const brand = await importBrandForSite(site);

    expect(brand.ENV_CONFIG_DIR_NAME).toBe(expected);
  });
});

describe('dispatcher brand contracts', () => {
  afterEach(() => {
    vi.resetModules();
  });

  it.each([
    ['global', { envPrefix: 'EXAMPLE_' }],
    ['cn', { envPrefix: 'EXAMPLE_CN_' }],
  ] as const)('exports the %s config identity', async (site, expected) => {
    const brand = await importBrandForSite(site);

    expect(brand.BRAND_ENV_PREFIX).toBe(expected.envPrefix);
  });
});

describe.each(['global', 'cn'] as const)('HOME override (%s)', (site) => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('uses only the current brand home override and ignores the removed alias', async () => {
    const brand = await importBrandForSite(site);
    const {
      homedir,
      getConfigHomeDir,
      getUserConfigDisplayPath,
      _resetConfigHomeDirCache,
    } = await import('../utils/paths.js');
    const os = await import('node:os');
    const path = await import('node:path');
    vi.stubEnv(brand.ENV_CLI_HOME, undefined);
    vi.stubEnv(brand.ENV_CONFIG_DIR, undefined);
    vi.stubEnv('GEMINI_CLI_HOME', path.resolve('legacy home'));
    expect(homedir()).toBe(os.homedir());
    expect(getUserConfigDisplayPath()).toMatch(/^~/);
    const home = path.resolve('中文 home');
    vi.stubEnv(brand.ENV_CLI_HOME, home);
    _resetConfigHomeDirCache();
    expect(homedir()).toBe(home);
    expect(getConfigHomeDir()).toContain(home);
    expect(getUserConfigDisplayPath()).toContain(home);
  });
});
