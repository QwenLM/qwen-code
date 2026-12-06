/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { BusinessProduct } from '../qoder/business-info.js';
import { getVersionSync } from '../utils/version.js';
import {
  BRAND_ENV_PREFIX,
  BRAND_FIXED_ENV_PREFIX,
  DEFAULT_BUSINESS_PRODUCT,
  DEFAULT_BUSINESS_TYPE,
  DEFAULT_CLIENT_TYPE,
  DEFAULT_SCENE,
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_AGENT_SDK_LANGUAGE,
  ENV_AGENT_SDK_VERSION,
  ENV_BUSINESS_PRODUCT,
  ENV_BUSINESS_SUB_TASK,
  ENV_BUSINESS_TYPE,
  ENV_CLIENT_TYPE,
  ENV_INTEGRATION_ID,
  ENV_JB_IDE,
  ENV_SCENE,
  getClientMetadata,
  positiveIntegerFromEnv,
} from './brand.js';

async function importBrandForSite(site: 'global' | 'cn') {
  vi.resetModules();

  vi.stubEnv('BRAND_ENV_PREFIX', site === 'cn' ? 'EXAMPLE_CN_' : 'EXAMPLE_');
  vi.stubEnv('BRAND_FIXED_ENV_PREFIX', 'EXAMPLE_');
  return import('./brand.js');
}

describe('business product configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(['global', 'cn'] as const)(
    '协议 product 在 %s 优先于环境变量且不可变',
    async (site) => {
      const brand = await importBrandForSite(site);
      const previous = process.env[brand.ENV_BUSINESS_PRODUCT];
      try {
        process.env[brand.ENV_BUSINESS_PRODUCT] = 'legacy-product';
        vi.stubEnv(brand.ENV_AGENT_SDK_ENTRYPOINT, '1');
        expect(brand.getClientMetadata().business_product).toBe('qoder_agent_sdk');
        brand.configureBusinessProduct('app');
        brand.configureBusinessProduct('app');
        expect(brand.getClientMetadata().business_product).toBe('app');
        expect(() => brand.configureBusinessProduct('other')).toThrow(
          'cannot be changed',
        );
      } finally {
        if (previous === undefined)
          delete process.env[brand.ENV_BUSINESS_PRODUCT];
        else process.env[brand.ENV_BUSINESS_PRODUCT] = previous;
      }
    },
  );

  it.each(
    Object.values(BusinessProduct).filter((product) => product !== BusinessProduct.CLI),
  )('握手 product=%s 保留对应枚举值', async (product) => {
    vi.resetModules();
    const brand = await import('./brand.js');
    brand.configureBusinessProduct(product);
    expect(brand.getConfiguredBusinessProduct()).toBe(product);
    expect(brand.resolveBusinessProduct()).toBe(product);
    expect(brand.getClientMetadata().business_product).toBe(product);
  });

  it.each(['brand', 'business-info', 'version'])(
    '先加载 %s 时枚举与品牌字段均可读取',
    async (entrypoint) => {
      vi.resetModules();
      if (entrypoint === 'brand') await import('./brand.js');
      else if (entrypoint === 'business-info') await import('../qoder/business-info.js');
      else await import('../utils/version.js');
      const brand = await import('./brand.js');
      const business = await import('../qoder/business-info.js');
      expect(typeof business.BusinessProduct).toBe('object');
      expect(business.BusinessProductCLI).toBe(business.BusinessProduct.CLI);
      expect(business.BUSINESS_ENV_CLI_VERSION_FIELD).toBe(
        brand.BUSINESS_ENV_CLI_VERSION_FIELD,
      );
      brand.configureBusinessProduct(business.BusinessProduct.CLI);
      expect(brand.getConfiguredBusinessProduct()).toBe(
        business.BusinessProduct.QODER_AGENR_SDK,
      );
    },
  );

  it.each(['cli', 'unknown-product', 'agent_sdk', ''])(
    '握手产品 %s 在写入时回退到 qoder_agent_sdk',
    async (product) => {
      vi.resetModules();
      const brand = await import('./brand.js');
      brand.configureBusinessProduct(product);
      expect(brand.getConfiguredBusinessProduct()).toBe('qoder_agent_sdk');
      expect(brand.getClientMetadata().business_product).toBe('qoder_agent_sdk');
    },
  );

  it('按归一后的产品判断幂等，冲突不覆盖已有产品', async () => {
    vi.resetModules();
    const brand = await import('./brand.js');
    brand.configureBusinessProduct('cli');
    brand.configureBusinessProduct('unknown-product');
    brand.configureBusinessProduct('qoder_agent_sdk');
    expect(brand.getConfiguredBusinessProduct()).toBe('qoder_agent_sdk');
    expect(() => brand.configureBusinessProduct('app')).toThrow('cannot be changed');
    expect(brand.getConfiguredBusinessProduct()).toBe('qoder_agent_sdk');
  });

  it.each([undefined, '1'])('无握手产品时按 SDK 宿主判定兜底（%s）', async (entrypoint) => {
    vi.resetModules();
    const brand = await import('./brand.js');
    vi.stubEnv(brand.ENV_AGENT_SDK_ENTRYPOINT, entrypoint);
    vi.stubEnv(brand.ENV_BUSINESS_PRODUCT, 'app');
    expect(brand.resolveBusinessProduct()).toBe(
      entrypoint ? 'qoder_agent_sdk' : 'cli',
    );
  });
});

describe('business version configuration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('未配置时不提供宿主版本', async () => {
    vi.resetModules();
    const brand = await import('./brand.js');
    expect(brand.getConfiguredBusinessVersion()).toBeUndefined();
  });

  it('重复配置同值幂等，冲突不改写已配置版本', async () => {
    vi.resetModules();
    const brand = await import('./brand.js');
    const metadata = brand.getClientMetadata();
    brand.configureBusinessVersion('9.8.7-beta.1+build.42');
    brand.configureBusinessVersion('9.8.7-beta.1+build.42');
    expect(brand.getConfiguredBusinessVersion()).toBe('9.8.7-beta.1+build.42');
    expect(() => brand.configureBusinessVersion('other')).toThrow(
      expect.objectContaining({ code: 'BUSINESS_VERSION_CONFLICT' }),
    );
    expect(brand.getConfiguredBusinessVersion()).toBe('9.8.7-beta.1+build.42');
    expect(brand.getClientMetadata()).toEqual(metadata);
  });

  it.each(['cli', 'app', 'unknown-product'])('按 product=%s 求解业务版本', async (product) => {
    vi.resetModules();
    const brand = await import('./brand.js');
    brand.configureBusinessProduct(product);
    expect(brand.getClientMetadata()).not.toHaveProperty('business_version');
    brand.configureBusinessVersion('host-version');
    expect(brand.getClientMetadata().business_version).toBe('host-version');
  });

  it.each(['cli-version', undefined])('CLI 业务版本只读同步版本来源（%s）', async (cliVersion) => {
    vi.resetModules();
    const brand = await import('./brand.js');
    const version = await import('../utils/version.js');
    vi.stubEnv(brand.ENV_AGENT_SDK_ENTRYPOINT, undefined);
    vi.spyOn(version, 'getVersionSync').mockReturnValue(cliVersion);
    brand.configureBusinessVersion('host-version');
    const metadata = brand.getClientMetadata();
    expect(metadata.business_product).toBe(BusinessProduct.CLI);
    expect(metadata.business_version).toBe(cliVersion);
    if (cliVersion === undefined) expect(metadata).not.toHaveProperty('business_version');
  });
});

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

describe('getClientMetadata', () => {
  const originalEnv = {
    ENV_CLIENT_TYPE: process.env[ENV_CLIENT_TYPE],
    ENV_BUSINESS_PRODUCT: process.env[ENV_BUSINESS_PRODUCT],
    ENV_BUSINESS_TYPE: process.env[ENV_BUSINESS_TYPE],
    ENV_SCENE: process.env[ENV_SCENE],
  };

  afterEach(() => {
    for (const [key, value] of [
      [ENV_CLIENT_TYPE, originalEnv.ENV_CLIENT_TYPE],
      [ENV_BUSINESS_PRODUCT, originalEnv.ENV_BUSINESS_PRODUCT],
      [ENV_BUSINESS_TYPE, originalEnv.ENV_BUSINESS_TYPE],
      [ENV_SCENE, originalEnv.ENV_SCENE],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('returns the documented defaults when no env vars are set', () => {
    delete process.env[ENV_CLIENT_TYPE];
    delete process.env[ENV_BUSINESS_PRODUCT];
    delete process.env[ENV_BUSINESS_TYPE];
    delete process.env[ENV_SCENE];

    expect(getClientMetadata()).toEqual({
      client_type: DEFAULT_CLIENT_TYPE,
      business_product: DEFAULT_BUSINESS_PRODUCT,
      business_version: getVersionSync(),
      business_type: DEFAULT_BUSINESS_TYPE,
      scene: DEFAULT_SCENE,
    });
  });

  it('returns env overrides when set', () => {
    process.env[ENV_CLIENT_TYPE] = '99';
    process.env[ENV_BUSINESS_PRODUCT] = 'work';
    process.env[ENV_BUSINESS_TYPE] = 'chat';
    process.env[ENV_SCENE] = 'assistant';

    expect(getClientMetadata()).toEqual({
      client_type: '99',
      business_product: DEFAULT_BUSINESS_PRODUCT,
      business_version: getVersionSync(),
      business_type: 'chat',
      scene: 'assistant',
    });
  });

  it('uses default for any field whose env var is not set', () => {
    delete process.env[ENV_CLIENT_TYPE];
    delete process.env[ENV_BUSINESS_PRODUCT];
    delete process.env[ENV_BUSINESS_TYPE];
    process.env[ENV_SCENE] = 'assistant';

    expect(getClientMetadata()).toEqual({
      client_type: DEFAULT_CLIENT_TYPE,
      business_product: DEFAULT_BUSINESS_PRODUCT,
      business_version: getVersionSync(),
      business_type: DEFAULT_BUSINESS_TYPE,
      scene: 'assistant',
    });
  });

  it('uses client identity env var names without GEMINI legacy aliases', () => {
    expect(ENV_CLIENT_TYPE).toBe(`${BRAND_ENV_PREFIX}CLIENT_TYPE`);
    expect(ENV_BUSINESS_PRODUCT).toBe(`${BRAND_ENV_PREFIX}BUSINESS_PRODUCT`);
    expect(ENV_BUSINESS_TYPE).toBe(`${BRAND_ENV_PREFIX}BUSINESS_TYPE`);
    expect(ENV_BUSINESS_SUB_TASK).toBe(
      `${BRAND_FIXED_ENV_PREFIX}BUSINESS_SUB_TASK`,
    );
    expect(ENV_SCENE).toBe(`${BRAND_ENV_PREFIX}SCENE`);
  });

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

  it('does not use product attribution as backend client identity', () => {
    const metadata = getClientMetadata();
    vi.stubEnv(ENV_INTEGRATION_ID, '550e8400-e29b-41d4-a716-446655440000');
    expect(getClientMetadata()).toEqual(metadata);
    expect(getClientMetadata()).not.toHaveProperty('integration_id');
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
