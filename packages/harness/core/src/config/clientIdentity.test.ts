/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BusinessProduct } from '../qoder/business-info.js';
import {
  BRAND_ENV_PREFIX,
  BRAND_FIXED_ENV_PREFIX,
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_BUSINESS_SUB_TASK,
  ENV_INTEGRATION_ID,
} from './brand.js';
import {
  ClientType,
  DEFAULT_BUSINESS_PRODUCT,
  DEFAULT_BUSINESS_TYPE,
  DEFAULT_BUSINESS_VERSION,
  DEFAULT_CLIENT_TYPE,
  DEFAULT_CLIENT_VERSION,
  DEFAULT_SCENE,
  ENV_BUSINESS_PRODUCT,
  ENV_BUSINESS_TYPE,
  ENV_CLIENT_TYPE,
  ENV_CLIENT_VERSION,
  ENV_SCENE,
  getClientMetadata,
} from './clientIdentity.js';

async function importIdentityForSite(
  site: 'global' | 'cn',
  env: Record<string, string | undefined> = {},
) {
  vi.resetModules();

  const prefix = site === 'cn' ? 'EXAMPLE_CN_' : 'EXAMPLE_';
  vi.stubEnv('BRAND_ENV_PREFIX', prefix);
  vi.stubEnv('BRAND_FIXED_ENV_PREFIX', 'EXAMPLE_');
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }
  const brand = await import('./brand.js');
  const identity = await import('./clientIdentity.js');
  return { brand, identity };
}

describe('ClientType', () => {
  it('独立定义 Cosy-ClientType 编号，SDK 使用更正后的 16', () => {
    expect(ClientType).toEqual({
      IDE: '0',
      JB_PLUGIN: '2',
      VSC: '3',
      CLI: '5',
      QODER_WORK: '6',
      QODER_WAKE: '8',
      QODER_CLOUD_AGENT: '9',
      QODER_APP: '10',
      QODER_MOBILE: '12',
      QCODE: '13',
      QBOT: '14',
      QODER_AGENT_SDK: '16',
    });
    expect(DEFAULT_CLIENT_TYPE).toBe(ClientType.CLI);
  });
});

describe('client identity initialization', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    [undefined, undefined, ClientType.CLI],
    ['sdk-ts', undefined, ClientType.CLI],
    ['sdk-ts', ClientType.IDE, ClientType.IDE],
    [undefined, ClientType.QODER_AGENT_SDK, ClientType.QODER_AGENT_SDK],
    [undefined, '', ClientType.CLI],
    ['sdk-ts', '', ClientType.CLI],
    [undefined, '99', ClientType.CLI],
    ['sdk-ts', '99', ClientType.CLI],
    [undefined, '15', ClientType.CLI],
    ['sdk-ts', '15', ClientType.CLI],
  ] as const)(
    '入口 %s、环境类型 %s 求解为 %s',
    async (entrypoint, clientType, expected) => {
      vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, entrypoint);
      vi.stubEnv(ENV_CLIENT_TYPE, clientType);
      vi.resetModules();
      const identity = await import('./clientIdentity.js');
      expect(Object.values(ClientType).find(
        (value) => value === process.env[ENV_CLIENT_TYPE],
      ) ?? DEFAULT_CLIENT_TYPE).toBe(expected);
      expect(identity.getClientMetadata().client_type).toBe(expected);
      expect(identity.getClientMetadata().business_product).toBe(
        identity.DEFAULT_BUSINESS_PRODUCT,
      );
    },
  );

  it.each([
    [undefined, undefined],
    [undefined, ''],
    [undefined, '0.4.9'],
    ['sdk-ts', undefined],
    ['sdk-ts', ''],
    ['sdk-ts', '0.4.9'],
  ] as const)(
    '入口 %s、环境版本 %s 用于初始化，业务版本保持独立',
    async (entrypoint, clientVersion) => {
      vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, entrypoint);
      vi.stubEnv(ENV_CLIENT_VERSION, clientVersion);
      vi.resetModules();
      const identity = await import('./clientIdentity.js');
      expect(process.env[ENV_CLIENT_VERSION] || DEFAULT_CLIENT_VERSION).toBe(
        clientVersion || identity.DEFAULT_CLIENT_VERSION,
      );
      expect(identity.getClientMetadata().client_version).toBe(
        clientVersion || identity.DEFAULT_CLIENT_VERSION,
      );
      expect(identity.getClientMetadata().business_version).toBe(
        identity.DEFAULT_BUSINESS_VERSION,
      );
    },
  );
});

describe('client identity resolvers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(Object.values(ClientType))('从环境变量求解客户端类型 %s', async (type) => {
    vi.stubEnv(ENV_CLIENT_TYPE, type);
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    expect(Object.values(ClientType).find(
      (value) => value === process.env[ENV_CLIENT_TYPE],
    ) ?? DEFAULT_CLIENT_TYPE).toBe(type);
    expect(identity.getClientMetadata().client_type).toBe(type);
  });

  it.each(['', '15', 'unknown-type'])('无效客户端类型 %s 回退到 CLI', async (type) => {
    vi.stubEnv(ENV_CLIENT_TYPE, type);
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    expect(Object.values(ClientType).find(
      (value) => value === process.env[ENV_CLIENT_TYPE],
    ) ?? DEFAULT_CLIENT_TYPE).toBe(ClientType.CLI);
    expect(identity.getClientMetadata().client_type).toBe(ClientType.CLI);
  });

  it.each(['1.2.3', '2.0.0-beta.1', ''])('从环境变量求解客户端版本 %s', async (version) => {
    vi.stubEnv(ENV_CLIENT_VERSION, version);
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    const expected = version || identity.DEFAULT_CLIENT_VERSION;
    expect(process.env[ENV_CLIENT_VERSION] || DEFAULT_CLIENT_VERSION).toBe(expected);
    expect(identity.getClientMetadata().client_version).toBe(expected);
  });

  it('resolver 读取当前环境，单例保留初始化快照', async () => {
    vi.stubEnv(ENV_CLIENT_TYPE, ClientType.CLI);
    vi.stubEnv(ENV_CLIENT_VERSION, 'initial-version');
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    const metadata = { ...identity.getClientMetadata() };
    vi.stubEnv(ENV_CLIENT_TYPE, ClientType.IDE);
    vi.stubEnv(ENV_CLIENT_VERSION, 'later-version');
    expect(Object.values(ClientType).find(
      (value) => value === process.env[ENV_CLIENT_TYPE],
    ) ?? DEFAULT_CLIENT_TYPE).toBe(ClientType.IDE);
    expect(process.env[ENV_CLIENT_VERSION] || DEFAULT_CLIENT_VERSION).toBe('later-version');
    expect(identity.getClientMetadata()).toEqual(metadata);
    expect(identity.getClientMetadata()).toBe(identity.getClientMetadata());
  });

  it('配置业务产品和版本不改写客户端类型和版本', async () => {
    vi.stubEnv(ENV_CLIENT_TYPE, ClientType.IDE);
    vi.stubEnv(ENV_CLIENT_VERSION, 'client-version');
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    const metadata = { ...identity.getClientMetadata() };
    identity.configureBusinessProduct('app');
    identity.configureBusinessVersion('business-version');
    expect(identity.getClientMetadata()).toEqual({
      ...metadata,
      business_product: BusinessProduct.APP,
      business_version: 'business-version',
    });
  });
});

describe('business product configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(['global', 'cn'] as const)(
    '协议 product 在 %s 优先于环境变量并覆盖当前值',
    async (site) => {
      const prefix = site === 'cn' ? 'EXAMPLE_CN_' : 'EXAMPLE_';
      const { identity } = await importIdentityForSite(site, {
        [`${prefix}BUSINESS_PRODUCT`]: 'legacy-product',
        'EXAMPLE_AGENT_SDK_ENTRYPOINT': '1',
      });
      expect(identity.getClientMetadata().business_product).toBe('cli');
      identity.configureBusinessProduct('app');
      identity.configureBusinessProduct('app');
      expect(identity.getClientMetadata().business_product).toBe('app');
      identity.configureBusinessProduct('web');
      expect(identity.getClientMetadata().business_product).toBe('web');
    },
  );

  it.each(
    Object.values(BusinessProduct).filter((product) => product !== BusinessProduct.CLI),
  )('握手 product=%s 保留对应枚举值', async (product) => {
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    identity.configureBusinessProduct(product);
    expect(identity.getClientMetadata().business_product).toBe(product);
  });

  it.each(['brand', 'business-info', 'version'])(
    '先加载 %s 时枚举与品牌字段均可读取',
    async (entrypoint) => {
      vi.resetModules();
      if (entrypoint === 'brand') await import('./brand.js');
      else if (entrypoint === 'business-info') await import('../qoder/business-info.js');
      else await import('../utils/version.js');
      const brand = await import('./brand.js');
      const identity = await import('./clientIdentity.js');
      const business = await import('../qoder/business-info.js');
      expect(typeof business.BusinessProduct).toBe('object');
      expect(business.BusinessProductCLI).toBe(business.BusinessProduct.CLI);
      expect(business.BUSINESS_ENV_CLI_VERSION_FIELD).toBe(
        brand.BUSINESS_ENV_CLI_VERSION_FIELD,
      );
      identity.configureBusinessProduct(business.BusinessProduct.CLI);
      expect(identity.getClientMetadata().business_product).toBe(
        business.BusinessProduct.QODER_AGENR_SDK,
      );
    },
  );

  it.each(['cli', 'unknown-product', 'agent_sdk', ''])(
    '握手产品 %s 在写入时回退到 qoder_agent_sdk',
    async (product) => {
      vi.resetModules();
      const identity = await import('./clientIdentity.js');
      identity.configureBusinessProduct(product);
      expect(identity.getClientMetadata().business_product).toBe('qoder_agent_sdk');
      expect(identity.getClientMetadata().business_product).toBe('qoder_agent_sdk');
    },
  );

  it('每次配置按归一后的产品覆盖当前值', async () => {
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    identity.configureBusinessProduct('cli');
    identity.configureBusinessProduct('unknown-product');
    identity.configureBusinessProduct('qoder_agent_sdk');
    expect(identity.getClientMetadata().business_product).toBe('qoder_agent_sdk');
    identity.configureBusinessProduct('app');
    expect(identity.getClientMetadata().business_product).toBe('app');
  });

  it.each([undefined, '1'])('无握手产品时忽略 SDK 标记和环境产品，默认 CLI（%s）', async (entrypoint) => {
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, entrypoint);
    vi.stubEnv(ENV_BUSINESS_PRODUCT, 'app');
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    expect(identity.getClientMetadata().business_product).toBe('cli');
  });
});

describe('business version configuration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('未配置时使用默认业务版本', async () => {
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, '1');
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    expect(identity.getClientMetadata().business_version).toBe(
      identity.DEFAULT_BUSINESS_VERSION,
    );
  });

  it('每次配置覆盖当前业务版本', async () => {
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    identity.configureBusinessProduct('app');
    identity.configureBusinessVersion('9.8.7-beta.1+build.42');
    expect(identity.getClientMetadata().business_version).toBe(
      '9.8.7-beta.1+build.42',
    );
    identity.configureBusinessVersion('9.8.7-beta.1+build.42');
    expect(identity.getClientMetadata().business_version).toBe(
      '9.8.7-beta.1+build.42',
    );
    identity.configureBusinessVersion('other');
    expect(identity.getClientMetadata().business_version).toBe('other');
  });

  it.each(['cli', 'app', 'unknown-product'])('按 product=%s 配置宿主业务版本', async (product) => {
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, 'sdk-ts');
    vi.resetModules();
    const identity = await import('./clientIdentity.js');
    identity.configureBusinessProduct(product);
    expect(identity.getClientMetadata().business_version).toBe(
      identity.DEFAULT_BUSINESS_VERSION,
    );
    identity.configureBusinessVersion('host-version');
    expect(identity.getClientMetadata().business_version).toBe('host-version');
  });

  it.each(['cli-version', '', undefined])('CLI 初始业务版本直接使用同步版本，显式配置可覆盖（%s）', async (cliVersion) => {
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, undefined);
    vi.stubEnv(ENV_CLIENT_VERSION, undefined);
    vi.resetModules();
    const version = await import('../utils/version.js');
    vi.spyOn(version, 'getVersionSync').mockReturnValue(cliVersion);
    const identity = await import('./clientIdentity.js');
    expect(identity.getClientMetadata().business_version).toBe(cliVersion);
    identity.configureBusinessVersion('host-version');
    const metadata = identity.getClientMetadata();
    expect(metadata.business_product).toBe(BusinessProduct.CLI);
    expect(metadata.business_version).toBe('host-version');
    expect(metadata.client_version).toBe(cliVersion || 'dev');
  });
});

describe('getClientMetadata', () => {
  const originalEnv = {
    ENV_CLIENT_TYPE: process.env[ENV_CLIENT_TYPE],
    ENV_CLIENT_VERSION: process.env[ENV_CLIENT_VERSION],
    ENV_BUSINESS_PRODUCT: process.env[ENV_BUSINESS_PRODUCT],
    ENV_BUSINESS_TYPE: process.env[ENV_BUSINESS_TYPE],
    ENV_SCENE: process.env[ENV_SCENE],
  };

  afterEach(() => {
    for (const [key, value] of [
      [ENV_CLIENT_TYPE, originalEnv.ENV_CLIENT_TYPE],
      [ENV_CLIENT_VERSION, originalEnv.ENV_CLIENT_VERSION],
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

  it('returns the documented defaults when no env vars are set', async () => {
    delete process.env[ENV_CLIENT_TYPE];
    delete process.env[ENV_CLIENT_VERSION];
    delete process.env[ENV_BUSINESS_PRODUCT];
    delete process.env[ENV_BUSINESS_TYPE];
    delete process.env[ENV_SCENE];
    vi.resetModules();
    const { getClientMetadata } = await import('./clientIdentity.js');

    expect(getClientMetadata()).toEqual({
      client_type: DEFAULT_CLIENT_TYPE,
      client_version: DEFAULT_CLIENT_VERSION,
      business_product: DEFAULT_BUSINESS_PRODUCT,
      business_version: DEFAULT_BUSINESS_VERSION,
      business_type: DEFAULT_BUSINESS_TYPE,
      scene: DEFAULT_SCENE,
    });
  });

  it('returns env overrides when set', async () => {
    process.env[ENV_CLIENT_TYPE] = ClientType.IDE;
    process.env[ENV_CLIENT_VERSION] = '0.4.9';
    process.env[ENV_BUSINESS_PRODUCT] = 'work';
    process.env[ENV_BUSINESS_TYPE] = 'chat';
    process.env[ENV_SCENE] = 'assistant';
    vi.resetModules();
    const { getClientMetadata } = await import('./clientIdentity.js');

    expect(getClientMetadata()).toEqual({
      client_type: ClientType.IDE,
      client_version: '0.4.9',
      business_product: DEFAULT_BUSINESS_PRODUCT,
      business_version: DEFAULT_BUSINESS_VERSION,
      business_type: 'chat',
      scene: 'assistant',
    });
  });

  it('uses default for any field whose env var is not set', async () => {
    delete process.env[ENV_CLIENT_TYPE];
    delete process.env[ENV_CLIENT_VERSION];
    delete process.env[ENV_BUSINESS_PRODUCT];
    delete process.env[ENV_BUSINESS_TYPE];
    process.env[ENV_SCENE] = 'assistant';
    vi.resetModules();
    const { getClientMetadata } = await import('./clientIdentity.js');

    expect(getClientMetadata()).toEqual({
      client_type: DEFAULT_CLIENT_TYPE,
      client_version: DEFAULT_CLIENT_VERSION,
      business_product: DEFAULT_BUSINESS_PRODUCT,
      business_version: DEFAULT_BUSINESS_VERSION,
      business_type: DEFAULT_BUSINESS_TYPE,
      scene: 'assistant',
    });
  });

  it('uses client identity env var names without GEMINI legacy aliases', () => {
    expect(ENV_CLIENT_TYPE).toBe(`${BRAND_ENV_PREFIX}CLIENT_TYPE`);
    expect(ENV_CLIENT_VERSION).toBe(`${BRAND_ENV_PREFIX}CLIENT_VERSION`);
    expect(ENV_BUSINESS_PRODUCT).toBe(`${BRAND_ENV_PREFIX}BUSINESS_PRODUCT`);
    expect(ENV_BUSINESS_TYPE).toBe(`${BRAND_ENV_PREFIX}BUSINESS_TYPE`);
    expect(ENV_BUSINESS_SUB_TASK).toBe(
      `${BRAND_FIXED_ENV_PREFIX}BUSINESS_SUB_TASK`,
    );
    expect(ENV_SCENE).toBe(`${BRAND_ENV_PREFIX}SCENE`);
  });

  it('does not use product attribution as backend client identity', () => {
    const metadata = getClientMetadata();
    vi.stubEnv(ENV_INTEGRATION_ID, '550e8400-e29b-41d4-a716-446655440000');
    expect(getClientMetadata()).toEqual(metadata);
    expect(getClientMetadata()).not.toHaveProperty('integration_id');
  });
});
