/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_BUSINESS_SUB_TASK } from '../config/brand.js';
import { ENV_BUSINESS_PRODUCT, ENV_BUSINESS_TYPE } from '../config/clientIdentity.js';

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  AgentLifecycleState,
  createQueryBusinessInfo,
  resolveBusinessIdentity,
  collectConversationModelDisplayName,
} from './agent-lifecycle-state.js';
import {
  BusinessStageError,
  BusinessProduct,
  BUSINESS_ENV_CLI_VERSION_FIELD,
} from '../qoder/business-info.js';
import type { Config } from '../config/config.js';

describe('business version', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    [undefined, undefined],
    [undefined, '9.8.7-beta.1+build.42'],
    ['cli', undefined],
    ['cli', '9.8.7-beta.1+build.42'],
    ['app', undefined],
    ['app', '9.8.7-beta.1+build.42'],
    ['unknown-product', undefined],
    ['unknown-product', '9.8.7-beta.1+build.42'],
  ] as const)(
    'product=%s 的业务版本为 %s',
    async (product, hostVersion) => {
      vi.resetModules();
      const brand = await import('../config/brand.js');
      const clientIdentity = await import('../config/clientIdentity.js');
      const { getVersion } = await import('../utils/version.js');
      const { AgentLifecycleState, createQueryBusinessInfo } = await import(
        './agent-lifecycle-state.js'
      );
      vi.stubEnv(brand.ENV_AGENT_SDK_ENTRYPOINT, undefined);
      if (product !== undefined) clientIdentity.configureBusinessProduct(product);
      if (hostVersion !== undefined) clientIdentity.configureBusinessVersion(hostVersion);
      const cliVersion = await getVersion();
      const expectedProduct = product === undefined
        ? 'cli'
        : product === 'cli' || product === 'unknown-product'
          ? 'qoder_agent_sdk'
          : product;
      const expected = hostVersion ?? clientIdentity.DEFAULT_BUSINESS_VERSION;
      const info = await createQueryBusinessInfo('version-session', 'hello', 'rs');
      const lifecycle = await AgentLifecycleState.create(
        'version-session',
        'hello',
      );
      const child = await AgentLifecycleState.createForSubagent(
        'version-session',
        'hello',
        lifecycle.businessInfo,
      );
      const orphan = await AgentLifecycleState.createForSubagent(
        'orphan',
        'hello',
      );
      expect(info.version).toBe(expected);
      expect(info.version).toBe(clientIdentity.getClientMetadata().business_version);
      expect(lifecycle.businessInfo.version).toBe(expected);
      expect(child.businessInfo.version).toBe(expected);
      expect(orphan.businessInfo.version).toBe(expected);
      for (const business of [info, lifecycle.businessInfo, child.businessInfo, orphan.businessInfo]) {
        expect(business.product).toBe(expectedProduct);
        if (expected === undefined) {
          expect(business).not.toHaveProperty('version');
          expect(JSON.parse(JSON.stringify(business))).not.toHaveProperty('version');
        }
      }
      expect(lifecycle.snapshot().envInfo).toEqual(
        expect.objectContaining({ [BUSINESS_ENV_CLI_VERSION_FIELD]: cliVersion }),
      );
      expect(await getVersion()).toBe(cliVersion);
    },
  );

  it('新业务直接读取 ClientIdentify 的业务版本', async () => {
    vi.resetModules();
    const clientIdentity = await import('../config/clientIdentity.js');
    const { AgentLifecycleState, createQueryBusinessInfo } = await import('./agent-lifecycle-state.js');
    const metadata = clientIdentity.getClientMetadata();
    vi.spyOn(clientIdentity, 'getClientMetadata').mockReturnValue({
      ...metadata, business_product: BusinessProduct.APP, business_version: 'metadata-version',
    });
    const info = await createQueryBusinessInfo('metadata', 'hello', 'turn');
    const lifecycle = await AgentLifecycleState.create('metadata', 'hello');
    expect(info).toMatchObject({ product: 'app', version: 'metadata-version' });
    expect(lifecycle.businessInfo).toMatchObject({ product: 'app', version: 'metadata-version' });
  });

  it.each(['old-host', undefined])('显式传入的历史业务快照保留原版本（%s）', async (version) => {
    vi.resetModules();
    const clientIdentity = await import('../config/clientIdentity.js');
    const { AgentLifecycleState } = await import('./agent-lifecycle-state.js');
    clientIdentity.configureBusinessProduct('app');
    clientIdentity.configureBusinessVersion('9.8.7');
    const lifecycle = await AgentLifecycleState.create(
      'history',
      'hello',
      undefined,
      undefined,
      undefined,
      { ...(version !== undefined ? { version } : {}), id: 'history-business' }
    );
    expect(lifecycle.businessInfo.version).toBe(version);
    if (version === undefined) expect(lifecycle.businessInfo).not.toHaveProperty('version');
  });
});

describe('optional conversation model display name', () => {
  it('reads the cached catalog without refreshing it through getModel', async () => {
    const getModel = vi.fn(async () => ({ displayName: 'Network result' }));
    const listModels = vi.fn(async () => [
      { key: 'chosen', displayName: ' Cached Choice ' },
    ]);
    const config = {
      getModelProviderManager: () => ({ getModel, listModels }),
    } as unknown as Config;

    await expect(collectConversationModelDisplayName(config, 'chosen'))
      .resolves.toBe('Cached Choice');
    expect(listModels).toHaveBeenCalledWith({ cachedOnly: true });
    expect(getModel).not.toHaveBeenCalled();
  });

  it.each(['deadline', 'parent cancellation'])(
    'stops waiting for an unresolved catalog after %s',
    async (boundary) => {
      vi.useFakeTimers();
      let release!: (value: undefined) => void;
      const lookup = vi.fn(() => new Promise<undefined>((resolve) => {
        release = resolve;
      }));
      const config = {
        getModelProviderManager: () => ({ getModel: lookup, listModels: lookup }),
      } as unknown as Config;
      const controller = new AbortController();
      let settled = false;
      const work = collectConversationModelDisplayName(
        config,
        'chosen',
        controller.signal,
      ).then((name) => {
        settled = true;
        return name;
      });

      try {
        if (boundary === 'parent cancellation') controller.abort();
        await vi.advanceTimersByTimeAsync(boundary === 'deadline' ? 50 : 0);

        expect(settled).toBe(true);
        await expect(work).resolves.toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release(undefined);
        await work;
        vi.useRealTimers();
      }
    },
  );

  it('does not start a lookup after the parent has already cancelled', async () => {
    const lookup = vi.fn(async () => undefined);
    const config = {
      getModelProviderManager: () => ({ getModel: lookup, listModels: lookup }),
    } as unknown as Config;
    const controller = new AbortController();
    controller.abort();

    await expect(collectConversationModelDisplayName(config, 'chosen', controller.signal))
      .resolves.toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });
});

const ENV_KEYS = [
  ENV_BUSINESS_PRODUCT,
  ENV_BUSINESS_SUB_TASK,
  ENV_BUSINESS_TYPE,
] as const;

describe('resolveBusinessIdentity', () => {
  it('并发 Query 的显式业务类型分别固化，不修改全局默认值', async () => {
    const before = resolveBusinessIdentity();
    const [agent, review] = await Promise.all([
      createQueryBusinessInfo('session-a', '分析', 'turn-a', undefined, 'auto', 'agent'),
      createQueryBusinessInfo('session-b', '评审', 'turn-b', undefined, 'auto', 'code_review'),
    ]);
    expect(agent).toMatchObject({ id: 'turn-a', type: 'agent', product: before.product });
    expect(review).toMatchObject({ id: 'turn-b', type: 'code_review', product: before.product });
    expect(resolveBusinessIdentity()).toEqual(before);
  });
  const original: Record<(typeof ENV_KEYS)[number], string | undefined> = {
    [ENV_BUSINESS_PRODUCT]: process.env[ENV_BUSINESS_PRODUCT],
    [ENV_BUSINESS_SUB_TASK]: process.env[ENV_BUSINESS_SUB_TASK],
    [ENV_BUSINESS_TYPE]: process.env[ENV_BUSINESS_TYPE],
  };

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = original[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  function clearAll() {
    for (const key of ENV_KEYS) delete process.env[key];
  }

  async function resolveFromEnv() {
    vi.resetModules();
    const module = await import('./agent-lifecycle-state.js');
    return module.resolveBusinessIdentity();
  }

  it('defaults to cli/agent when no env vars are set', async () => {
    clearAll();
    expect(await resolveFromEnv()).toEqual({ product: 'cli', type: 'agent' });
  });

  it('lets ENV_BUSINESS_TYPE override the default type', async () => {
    clearAll();
    process.env[ENV_BUSINESS_TYPE] = 'custom-type';
    expect(await resolveFromEnv()).toEqual({
      product: 'cli',
      type: 'custom-type',
    });
  });

  it('非 SDK 宿主忽略环境产品覆盖，使用 cli', async () => {
    clearAll();
    process.env[ENV_BUSINESS_PRODUCT] = 'custom-product';
    expect(await resolveFromEnv()).toEqual({
      product: 'cli',
      type: 'agent',
    });
  });

  it('环境业务类型仍独立于产品求解', async () => {
    clearAll();
    process.env[ENV_BUSINESS_PRODUCT] = 'p';
    process.env[ENV_BUSINESS_TYPE] = 't';
    expect(await resolveFromEnv()).toEqual({ product: 'cli', type: 't' });
  });

  it('非 SDK 宿主的自定义业务类型不改变 cli 产品', async () => {
    clearAll();
    process.env[ENV_BUSINESS_PRODUCT] = 'p';
    process.env[ENV_BUSINESS_TYPE] = 't';
    expect(await resolveFromEnv()).toEqual({ product: 'cli', type: 't' });
  });

  it('reads ENV_BUSINESS_SUB_TASK into root business info', async () => {
    clearAll();
    process.env[ENV_BUSINESS_SUB_TASK] = 'code-review-summary';

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'summarize changes',
    );

    expect(lifecycle.businessInfo).toEqual(
      expect.objectContaining({
        product: 'cli',
        type: 'agent',
        sub_task: 'code-review-summary',
      }),
    );
  });

  it('uses a bounded prompt prefix for long root business names', async () => {
    clearAll();
    const prompt = `0123456789${'x'.repeat(200_000)}`;

    const lifecycle = await AgentLifecycleState.create('session-1', prompt);

    expect(lifecycle.businessInfo.name).toBe('0123456789');
  });

  it('omits empty ENV_BUSINESS_SUB_TASK from root business info', async () => {
    clearAll();
    process.env[ENV_BUSINESS_SUB_TASK] = '';

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'summarize changes',
    );

    expect(lifecycle.businessInfo).not.toHaveProperty('sub_task');
  });

  it('lets explicit prompt-suggestion querySource override env sub_task', async () => {
    clearAll();
    process.env[ENV_BUSINESS_SUB_TASK] = 'env-task';

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'suggest next prompt',
      'prompt_suggestion',
    );

    expect(lifecycle.businessInfo).toEqual(
      expect.objectContaining({
        sub_task: 'prompt_suggestion',
      }),
    );
  });

  it('maps a built-in subagent type instead of inheriting the parent sub_task', async () => {
    clearAll();
    process.env[ENV_BUSINESS_SUB_TASK] = 'env-task';

    const lifecycle = await AgentLifecycleState.createForSubagent(
      'session-1',
      'inspect the repository',
      {
        version: '1.2.3',
        id: 'parent-business-id',
        sub_task: 'parent-task',
      },
      'prompt-subagent-1',
      'parent-request-set-1',
      'Explore',
    );

    expect(lifecycle.businessInfo).toEqual(
      expect.objectContaining({
        id: 'parent-business-id',
        sub_task: 'agent_sub_explore',
      }),
    );
    expect(lifecycle.subagentContext?.agentType).toBe('Explore');
  });

  it('uses the custom subagent label when an older caller omits its type', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.createForSubagent(
      'session-1',
      'inspect the repository',
      { version: '1.2.3', id: 'parent-business-id' },
    );

    expect(lifecycle.businessInfo.sub_task).toBe('agent_sub_custom');
    expect(lifecycle.subagentContext?.agentType).toBe('subagent');
  });

  it('does not expose a custom agent name as a business dimension', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.createForSubagent(
      'session-1',
      'review the repository',
      { version: '1.2.3', id: 'parent-business-id' },
      'prompt-subagent-custom',
      'parent-request-set-1',
      'TeamSpecificReviewer',
    );

    expect(lifecycle.businessInfo.sub_task).toBe('agent_sub_custom');
    expect(lifecycle.subagentContext?.agentType).toBe('TeamSpecificReviewer');
  });

  it('uses caller-provided requestSetId for root lifecycle and aligns businessInfo.id', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'trace this turn',
      'sdk',
      'assistant-message-id-1',
    );

    expect(lifecycle.requestSetId).toBe('assistant-message-id-1');
    expect(lifecycle.businessInfo.id).toBe('assistant-message-id-1');
  });

  it('uses a preallocated requestSetId without overriding businessInfo.id', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'trace this turn',
      'sdk',
      undefined,
      'preallocated-request-set-1',
    );

    expect(lifecycle.requestSetId).toBe('preallocated-request-set-1');
    expect(lifecycle.businessInfo.id).not.toBe('preallocated-request-set-1');
  });

  it('keeps the external override precedence over a preallocated requestSetId', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'trace this turn',
      'sdk',
      'external-request-set-1',
      'preallocated-request-set-1',
    );

    expect(lifecycle.requestSetId).toBe('external-request-set-1');
    expect(lifecycle.businessInfo.id).toBe('external-request-set-1');
  });

  it('maps max_turns to an error business stage', async () => {
    clearAll();
    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'continue until the turn limit',
    );

    lifecycle.finalize('max_turns');

    expect(lifecycle.businessInfo).toEqual(
      expect.objectContaining({
        stage: BusinessStageError,
        end_at: expect.any(Number),
      }),
    );
  });
});


describe('preallocated business attribution', () => {
  it('keeps the supplied business independently of task IDs and copies it', async () => {
    const parent = Object.freeze({
      id: 'main-business',
      name: 'original prompt',
      product: 'cli',
      type: 'agent',
      version: '1',
    });
    const state = await AgentLifecycleState.create(
      'session',
      'derived prompt',
      'tui',
      'task-id',
      undefined,
      parent,
    );
    expect(state.businessInfo).toEqual(parent);
    expect(state.businessInfo).not.toBe(parent);
    expect(state.requestSetId).toBe('task-id');
  });
});


it('inherits the frozen user model through lifecycle and subagent routing', async () => {
  const business = await createQueryBusinessInfo(
    'session',
    'prompt',
    'business',
    'tui',
    'ultimate',
  );
  const main = await AgentLifecycleState.create(
    'session',
    'prompt',
    'tui',
    'task',
    undefined,
    business,
  );
  const child = await AgentLifecycleState.createForSubagent(
    'session',
    'child',
    main.businessInfo,
    'child-prompt',
    'task',
    'Explore',
  );
  expect(child.businessInfo).toMatchObject({
    id: 'business',
    model_key: 'ultimate',
    sub_task: 'agent_sub_explore',
  });
  expect(business).toMatchObject({ id: 'business', model_key: 'ultimate' });
  expect(business.sub_task).toBeUndefined();
});
