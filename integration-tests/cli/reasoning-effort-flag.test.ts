/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';

type JsonObject = Record<string, unknown>;

let rig: TestRig | undefined;
let server: FakeOpenAIServer | undefined;

beforeEach(async () => {
  server = await startFakeOpenAIServer(
    () => ({ content: 'EFFORT_OK' }),
    fakeServerHostOptions(),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await server?.close();
  await rig?.cleanup();
  server = undefined;
  rig = undefined;
});

/** A headless rig over the settings given, on the endpoint every case shares. */
async function setup(settings: JsonObject): Promise<void> {
  const nextRig = new TestRig();
  await nextRig.setup('headless reasoning effort', {
    settings: {
      security: { auth: { selectedType: 'openai' } },
      // The background memory extractor shares the route, so it stays off to
      // keep the request count exact.
      memory: { enableManagedAutoMemory: false },
      ...settings,
    },
  });
  rig = nextRig;
  const noProxy = IS_CONTAINER_SANDBOX
    ? CONTAINER_SANDBOX_NO_PROXY
    : '127.0.0.1,localhost';
  vi.stubEnv('HOME', nextRig.testDir!);
  vi.stubEnv('QWEN_HOME', join(nextRig.testDir!, '.qwen'));
  vi.stubEnv('QWEN_RUNTIME_DIR', join(nextRig.testDir!, '.qwen'));
  vi.stubEnv('WIRE_KEY', 'fake-key');
  for (const name of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ]) {
    vi.stubEnv(name, '');
  }
  vi.stubEnv('NO_PROXY', noProxy);
  vi.stubEnv('no_proxy', noProxy);
}

/** One headless run on the shared endpoint. */
function run(args: string[] = [], outputFormat = 'json'): Promise<string> {
  return rig!.run(
    { prompt: 'Check the reasoning effort.' },
    '--auth-type',
    'openai',
    '--openai-base-url',
    server!.baseUrl,
    '--openai-api-key',
    'fake-key',
    '--output-format',
    outputFormat,
    ...args,
  );
}

const sent = () => server!.requests.map(({ body }) => body);

function provider(id: string, reasoning?: JsonObject) {
  return {
    id,
    name: id,
    baseUrl: server!.baseUrl,
    envKey: 'WIRE_KEY',
    ...(reasoning && { capabilities: { reasoning } }),
    generationConfig: {
      maxRetries: 0,
      extra_body: { thinking_budget_tokens: 8123 },
    },
  };
}

const tiered = {
  profile: 'openai-effort',
  efforts: ['low', 'high', 'xhigh'],
  defaultEffort: 'high',
};

describe('qwen --reasoning-effort (headless)', () => {
  it('overrides a saved tier for one invocation only', async () => {
    const id = 'tiered-model';
    await setup({
      modelProviders: { openai: [provider(id, tiered)] },
      model: {
        name: id,
        preferences: {
          [getModelPreferenceKey('openai', id, server!.baseUrl)]: {
            reasoning: { effort: 'xhigh' },
          },
        },
      },
    });
    const omitted = await run();
    expect(omitted).toContain('EFFORT_OK');
    expect(omitted).not.toContain('"reasoning_effort"');
    const selected = await run(['--reasoning-effort', 'low']);
    expect(JSON.parse(selected)).toContainEqual(
      expect.objectContaining({
        type: 'system',
        subtype: 'init',
        reasoning_effort: 'low',
      }),
    );
    await run();
    expect(sent().map((body) => body['reasoning_effort'])).toEqual([
      'xhigh',
      'low',
      'xhigh',
    ]);
    expect(sent()[1]).toMatchObject({
      model: id,
      thinking_budget_tokens: 8123,
    });
    expect(sent()[1]?.['reasoning']).toBeUndefined();
  });

  it.each([
    { legacy: false, budget: 2048 },
    { legacy: true, budget: 2048 },
    { legacy: false, budget: undefined },
  ])(
    'lifts saved thinking-off on a settings-only route %j',
    async ({ legacy, budget }) => {
      const name = 'gpt-5.1';
      const key = getModelPreferenceKey('openai', name, server!.baseUrl);
      await setup({
        model: {
          name,
          ...(budget && {
            generationConfig: { reasoning: { budget_tokens: budget } },
          }),
          ...(legacy
            ? { reasoningEffort: 'none' }
            : { preferences: { [key]: { reasoning: { enabled: false } } } }),
        },
      });
      await run([
        '--reasoning-effort',
        'low',
        ...(legacy ? ['--model', name] : []),
      ]);
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toMatchObject({ model: name, reasoning_effort: 'low' });
      expect(sent()[0]?.['reasoning']).toEqual(
        budget ? { budget_tokens: budget } : undefined,
      );
    },
  );

  it.each([
    ['openai-effort', 'samplingParams'],
    ['openai-effort', 'extra_body'],
    ['openai-reasoning', 'samplingParams'],
    ['openai-reasoning', 'extra_body'],
    [undefined, 'samplingParams'],
  ] as const)(
    'keeps a budget override on %s via %s',
    async (profile, source) => {
      const route = provider('custom-model', profile && { ...tiered, profile });
      const reasoning = { budget_tokens: 2048 };
      await setup({
        modelProviders: {
          openai: [
            {
              ...route,
              generationConfig: {
                reasoning: { budget_tokens: 1024 },
                [source]: { reasoning },
              },
            },
          ],
        },
        model: { name: route.id },
      });
      const effort = profile ? 'low' : 'max';
      await run(['--reasoning-effort', effort]);
      expect(sent()).toHaveLength(1);
      const [body] = sent();
      const nested = profile === 'openai-reasoning';
      expect(body?.['reasoning']).toEqual(
        nested ? { ...reasoning, effort } : reasoning,
      );
      expect(body?.['reasoning_effort']).toBe(nested ? undefined : effort);
    },
  );

  it('passes max through to a custom provider and preserves both independent budgets', async () => {
    const route = provider('custom-model');
    await setup({
      modelProviders: {
        openai: [
          {
            ...route,
            generationConfig: {
              ...route.generationConfig,
              reasoning: { budget_tokens: 2048 },
              samplingParams: {
                temperature: 0.3,
                thinking_budget_tokens: 4096,
              },
            },
          },
        ],
      },
      model: { name: route.id },
    });
    const output = await run(['--reasoning-effort', 'max'], 'stream-json');
    expect(sent()).toEqual([
      expect.objectContaining({
        model: route.id,
        reasoning_effort: 'max',
        reasoning: { budget_tokens: 2048 },
        temperature: 0.3,
        thinking_budget_tokens: 8123,
      }),
    ]);
    const events = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonObject);
    expect(events.find((event) => event['subtype'] === 'init')).toMatchObject({
      type: 'system',
      reasoning_effort: 'max',
    });
  });

  const malformed = { thinking: true, efforts: ['low'] };
  it.each([
    ['tiered-model', tiered, 'medium', /does not support reasoning effort/],
    ['gpt-5.1', malformed, 'high', /unusable reasoning capability/],
    ['deepseek-v4-pro', malformed, 'high', /unusable reasoning capability/],
    ['custom-model', malformed, 'low', /unusable reasoning capability/],
  ] as const)(
    'rejects %s before inference',
    async (id, reasoning, effort, error) => {
      await setup({
        modelProviders: { openai: [provider(id, reasoning)] },
        model: { name: id },
      });
      const result = run(['--reasoning-effort', effort]);
      await expect(result).rejects.toThrow(/Process exited with code 1/);
      await expect(result).rejects.toThrow(error);
      expect(sent()).toHaveLength(0);
    },
  );
});
