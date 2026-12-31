/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { PublicChildModelRoute } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import {
  HostedReasoningEffortUnsupportedError,
  createHostedLoopFireClassifier,
  runHostedHarnessTextTurn,
} from './hosted-harness-model.js';
import type {
  HostedModelSelection,
  HostedReasoningDeclaration,
} from './hosted-model-selection.js';
import { encodeManagedLocalModelId } from './managed-local-models.js';

const MODEL = 'catalog-model';
const TIERS = {
  efforts: ['low', 'high'],
  defaultEffort: 'high',
} satisfies Partial<HostedReasoningDeclaration>;
const REASONING_FIELDS = [
  'enable_thinking',
  'reasoning',
  'reasoning_effort',
  'thinking',
  'thinking_budget',
  'chat_template_kwargs',
];
/** Every request field that could contradict the selection. */
const LEFTOVERS = {
  enable_thinking: false,
  reasoning_effort: 'none',
  reasoning: { enabled: false },
  thinking: { type: 'disabled' },
  thinking_budget: 7,
  chat_template_kwargs: { enable_thinking: false },
};

describe('Hosted Harness declared reasoning', () => {
  let server: http.Server;
  let baseUrl: string;
  let requests: Array<Record<string, unknown>>;
  let demandsThinking: boolean;
  let tempDir: string;

  beforeEach(async () => {
    requests = [];
    demandsThinking = false;
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-declared-reasoning-'));
    mkdirSync(path.join(tempDir, 'home'));
    vi.stubEnv('QWEN_HOME', path.join(tempDir, 'home'));
    for (const [key, file] of [
      ['QWEN_CODE_SYSTEM_SETTINGS_PATH', 'system.json'],
      ['QWEN_CODE_SYSTEM_DEFAULTS_PATH', 'defaults.json'],
      ['QWEN_CODE_TRUSTED_FOLDERS_PATH', 'trusted.json'],
    ])
      vi.stubEnv(key!, path.join(tempDir, file!));
    vi.stubEnv('TEST_CATALOG_API_KEY', 'synthetic-catalog-key');
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk as Buffer));
      req.on('end', () => {
        const body = JSON.parse(
          Buffer.concat(chunks).toString('utf8') || '{}',
        ) as Record<string, unknown>;
        if (req.method === 'POST') requests.push(body);
        const template = body['chat_template_kwargs'] as
          | { enable_thinking?: boolean }
          | undefined;
        if (
          demandsThinking &&
          (body['enable_thinking'] === false ||
            template?.enable_thinking === false)
        ) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message:
                  'The value of the enable_thinking parameter is restricted to True.',
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            id: 'completion',
            object: 'chat.completion.chunk',
            created: 1,
            model: body['model'],
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop',
              },
            ],
          })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  function configure(
    models: Array<{
      id: string;
      authType?: AuthType;
      baseUrl?: string;
      capabilities?: Record<string, unknown>;
      generationConfig?: Record<string, unknown>;
    }>,
    generationConfig?: Record<string, unknown>,
  ) {
    const modelProviders: Record<string, unknown[]> = {};
    for (const { authType = AuthType.USE_OPENAI, ...model } of models)
      (modelProviders[authType] ??= []).push({
        baseUrl,
        ...model,
        envKey: 'TEST_CATALOG_API_KEY',
      });
    writeFileSync(
      path.join(tempDir, 'home', 'settings.json'),
      JSON.stringify({
        telemetry: { enabled: false },
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'gateway-model', generationConfig },
        modelProviders,
      }),
    );
  }

  const run = (
    modelSelection: Omit<HostedModelSelection, 'revision'>,
    input: Partial<Parameters<typeof runHostedHarnessTextTurn>[0]> = {},
  ) =>
    runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: tempDir,
      history: [],
      prompt: 'say ok',
      promptId: randomUUID(),
      signal: new AbortController().signal,
      modelSelection: { revision: 1, ...modelSelection },
      ...input,
    });

  const sent = () =>
    requests.map((body) =>
      Object.fromEntries(
        REASONING_FIELDS.filter((key) => key in body).map((key) => [
          key,
          body[key],
        ]),
      ),
    );

  const profiles: Array<{
    reasoning: HostedReasoningDeclaration;
    on: (effort: string) => Record<string, unknown>;
    off: Record<string, unknown>;
  }> = [
    {
      reasoning: { profile: 'openai-effort', ...TIERS },
      on: (effort) => ({ reasoning_effort: effort }),
      off: { reasoning_effort: 'none' },
    },
    {
      reasoning: { profile: 'dashscope-effort', ...TIERS },
      on: (effort) => ({ reasoning_effort: effort }),
      off: { reasoning_effort: 'none' },
    },
    {
      reasoning: { profile: 'openai-reasoning', ...TIERS },
      on: (effort) => ({ reasoning: { effort } }),
      off: { reasoning: { enabled: false } },
    },
    {
      reasoning: { profile: 'deepseek-openai', ...TIERS },
      on: (effort) => ({
        thinking: { type: 'enabled' },
        reasoning_effort: effort,
      }),
      off: { thinking: { type: 'disabled' } },
    },
    {
      reasoning: { profile: 'dashscope-thinking' },
      on: () => ({ enable_thinking: true }),
      off: { enable_thinking: false },
    },
    {
      reasoning: { profile: 'qwen-chat-template' },
      on: () => ({ chat_template_kwargs: { enable_thinking: true } }),
      off: { chat_template_kwargs: { enable_thinking: false } },
    },
  ];

  describe.each(profiles)('$reasoning.profile', ({ reasoning, on, off }) => {
    it.each([
      {
        name: 'a model missing from the settings',
        models: [{ id: 'gateway-model' }],
        defaults: undefined,
      },
      {
        name: 'a model whose settings say otherwise',
        models: [
          {
            id: MODEL,
            capabilities: { reasoning: { profile: 'openai-effort', ...TIERS } },
            generationConfig: {
              reasoning: false,
              extra_body: { ...LEFTOVERS, custom: 'kept' },
            },
          },
        ],
        defaults: undefined,
      },
      {
        name: 'leftover sampling parameters',
        models: [{ id: 'gateway-model' }],
        defaults: { samplingParams: { ...LEFTOVERS, custom: 'kept' } },
      },
    ])('sends the selected state for $name', async ({ models, defaults }) => {
      configure(models, defaults);
      const selection = { modelId: MODEL, hostCatalog: true, reasoning };
      await run(selection);
      if (reasoning.efforts)
        await run({ ...selection, reasoningEffort: 'low' });
      await run({ ...selection, reasoningEffort: 'none' });

      expect(sent()).toEqual([
        on('high'),
        ...(reasoning.efforts ? [on('low')] : []),
        off,
      ]);
      if (models[0]!.id === MODEL || defaults)
        for (const body of requests) expect(body['custom']).toBe('kept');
    });
  });

  describe('the review of a loop fire', () => {
    const modelSelection =
      vi.fn<(turnId: string) => Promise<HostedModelSelection>>();
    const review = (
      deps: Partial<Parameters<typeof createHostedLoopFireClassifier>[0]> = {},
    ) =>
      createHostedLoopFireClassifier({
        cwd: tempDir,
        sessionId: randomUUID(),
        model: { id: 'gateway-model' },
        modelSelection,
        ...deps,
      })({ delaySeconds: 0, prompt: 'tick', reason: 'review' }, 'loop:1');
    beforeEach(() => {
      modelSelection.mockReset();
      configure([{ id: 'gateway-model' }, { id: MODEL }]);
    });

    it('runs on the selected model with its declaration', async () => {
      modelSelection.mockResolvedValue({
        modelId: MODEL,
        revision: 1,
        hostCatalog: true,
        reasoning: { profile: 'openai-effort', ...TIERS },
        reasoningEffort: 'none',
      });
      await review();
      expect(modelSelection).toHaveBeenCalledWith('loop:1');
      expect(requests[0]).toMatchObject({
        model: MODEL,
        reasoning_effort: 'none',
      });
    });

    it('runs on a model selected directly', async () => {
      modelSelection.mockResolvedValue({ modelId: MODEL, revision: 2 });
      await review();
      expect(requests[0]).toMatchObject({ model: MODEL });
    });

    it('holds the content back when its model is not available', async () => {
      modelSelection.mockRejectedValue(new Error('model_unavailable'));
      await expect(review()).resolves.toMatchObject({
        allowed: false,
        unavailable: true,
      });
      expect(requests).toEqual([]);
    });

    it('keeps the immutable model config of the Session', async () => {
      modelSelection.mockResolvedValue({ modelId: MODEL, revision: 1 });
      await review({
        modelConfig: async () => ({
          model: 'immutable-model',
          authType: AuthType.USE_OPENAI,
          baseUrl,
          apiKey: 'synthetic-config-key',
        }),
      });
      expect(modelSelection).not.toHaveBeenCalled();
      expect(requests[0]).toMatchObject({ model: 'immutable-model' });
    });
  });

  it('turns thinking on by default for a GPT model that core leaves off', async () => {
    configure([{ id: 'gpt-5.4' }]);
    await run({
      modelId: 'gpt-5.4',
      hostCatalog: true,
      reasoning: { profile: 'dashscope-thinking' },
    });
    expect(sent()).toEqual([{ enable_thinking: true }]);
  });

  it('removes the opposite leftovers when thinking is turned off', async () => {
    configure([
      {
        id: MODEL,
        generationConfig: {
          reasoning: { effort: 'high', budget_tokens: 9 },
          extra_body: {
            enable_thinking: true,
            reasoning_effort: 'high',
            reasoning: { effort: 'high' },
            thinking: { type: 'enabled' },
            thinking_budget: 7,
            chat_template_kwargs: { enable_thinking: true, other: 1 },
          },
        },
      },
    ]);
    await run({
      modelId: MODEL,
      hostCatalog: true,
      reasoning: { profile: 'dashscope-thinking' },
      reasoningEffort: 'none',
    });
    expect(sent()).toEqual([
      { enable_thinking: false, chat_template_kwargs: { other: 1 } },
    ]);
  });

  it.each([
    AuthType.USE_OPENAI_RESPONSES,
    AuthType.USE_ANTHROPIC,
    AuthType.USE_GEMINI,
  ])('refuses a declared model on the %s protocol', async (authType) => {
    configure([{ id: 'gateway-model' }, { id: MODEL, authType }]);
    for (const reasoningEffort of [undefined, 'low', 'none'] as const)
      await expect(
        run({
          modelId: MODEL,
          hostCatalog: true,
          reasoning: { profile: 'openai-reasoning', ...TIERS },
          reasoningEffort,
        }),
      ).rejects.toThrow(HostedReasoningEffortUnsupportedError);
    expect(requests).toEqual([]);
  });

  it.each([
    {
      name: 'the settings mark as always thinking',
      model: { id: MODEL, generationConfig: { thinkingMandatory: true } },
    },
    { name: 'core knows to always think', model: { id: 'gpt-6-astra' } },
  ])('refuses only "none" for a model that $name', async ({ model }) => {
    configure([model]);
    const selection = {
      modelId: model.id,
      hostCatalog: true,
      reasoning: { profile: 'openai-effort', ...TIERS } as const,
    };
    await expect(
      run({ ...selection, reasoningEffort: 'none' }),
    ).rejects.toThrow(HostedReasoningEffortUnsupportedError);
    expect(requests).toEqual([]);

    await run({ ...selection, reasoningEffort: 'low' });
    expect(sent()).toEqual([{ reasoning_effort: 'low' }]);
  });

  it('refuses "none" without a declaration', async () => {
    configure([{ id: MODEL }]);
    await expect(
      run({ modelId: MODEL, reasoningEffort: 'none' }),
    ).rejects.toThrow(HostedReasoningEffortUnsupportedError);
    expect(requests).toEqual([]);
  });

  it('fails once when the gateway demands thinking, and keeps the fallback without an explicit "none"', async () => {
    demandsThinking = true;
    configure([
      {
        id: MODEL,
        generationConfig: {
          reasoning: false,
          extra_body: { enable_thinking: false },
        },
      },
    ]);
    await expect(
      run({
        modelId: MODEL,
        hostCatalog: true,
        reasoning: { profile: 'dashscope-thinking' },
        reasoningEffort: 'none',
      }),
    ).rejects.toThrow(/enable_thinking/);
    expect(sent()).toEqual([{ enable_thinking: false }]);

    requests.length = 0;
    await run({ modelId: MODEL });
    expect(sent()).toEqual([{ enable_thinking: false }, {}]);
  });

  it('leaves another endpoint of the same model ID alone', async () => {
    const otherUrl = `${baseUrl}/other`;
    configure([
      { id: MODEL },
      {
        id: MODEL,
        baseUrl: otherUrl,
        capabilities: { reasoning: { profile: 'dashscope-thinking' } },
      },
    ]);
    let config: Config | undefined;
    await run(
      {
        // Only a local model ID can choose between two endpoints.
        modelId: encodeManagedLocalModelId({
          id: MODEL,
          authType: AuthType.USE_OPENAI,
          registryBaseUrl: baseUrl,
        }),
        reasoning: { profile: 'qwen-chat-template' },
        reasoningEffort: 'none',
      },
      {
        toolTurn: {
          declarations: async () => [],
          consumeResults: async () => undefined,
          execute: vi.fn(),
          setTelemetryConfig: (turnConfig) => {
            config = turnConfig;
          },
        },
      },
    );
    demandsThinking = true;
    const ask = (model: string) =>
      config!.getBaseLlmClient().generateText({
        contents: [{ role: 'user', parts: [{ text: 'say ok' }] }],
        model,
        abortSignal: new AbortController().signal,
        promptId: randomUUID(),
        maxAttempts: 1,
      });
    await ask(`${MODEL}\0${otherUrl}`);
    await expect(ask(MODEL)).rejects.toThrow(/enable_thinking/);

    const off = { chat_template_kwargs: { enable_thinking: false } };
    expect(sent()).toEqual([off, { enable_thinking: false }, {}, off]);
  });

  describe('public child Sessions', () => {
    const reasoning: HostedReasoningDeclaration = {
      profile: 'dashscope-effort',
      ...TIERS,
    };
    const agents: Array<{
      name: string;
      agent?: string;
      generationConfig?: Record<string, unknown>;
      sent: Record<'omitted' | 'low' | 'none', Record<string, unknown>>;
    }> = [
      {
        name: 'inherits the model',
        sent: {
          omitted: { reasoning_effort: 'high' },
          low: { reasoning_effort: 'low' },
          none: { reasoning_effort: 'none' },
        },
      },
      {
        name: 'names a model without settings of its own',
        agent: 'agent-model',
        sent: {
          omitted: {},
          low: { reasoning: { effort: 'low' } },
          none: {},
        },
      },
      {
        name: 'names a model with its own effort',
        agent: 'agent-model',
        generationConfig: {
          reasoning: { effort: 'high' },
          extra_body: { enable_thinking: true },
        },
        sent: {
          omitted: { reasoning: { effort: 'high' }, enable_thinking: true },
          low: { reasoning: { effort: 'low' } },
          none: { enable_thinking: false },
        },
      },
      {
        name: 'names a model that always thinks',
        agent: 'agent-model',
        generationConfig: {
          reasoning: { effort: 'high' },
          thinkingMandatory: true,
        },
        sent: {
          omitted: { reasoning: { effort: 'high' } },
          low: { reasoning: { effort: 'low' } },
          none: { reasoning: { effort: 'high' } },
        },
      },
    ];
    it.each(
      agents.flatMap((agent) =>
        (['omitted', 'low', 'none'] as const).map((effort) => ({
          ...agent,
          effort,
        })),
      ),
    )(
      'runs a child that $name after a parent Turn with effort $effort',
      async ({ agent, generationConfig, effort, sent: expected }) => {
        configure([
          { id: MODEL },
          ...(agent ? [{ id: agent, generationConfig }] : []),
        ]);
        const selected = {
          reasoning,
          ...(effort !== 'omitted' && { reasoningEffort: effort }),
        };
        let child:
          | Promise<{ modelId: string; route: PublicChildModelRoute }>
          | { modelId: string; route: PublicChildModelRoute }
          | undefined;
        await run(
          { modelId: MODEL, hostCatalog: true, ...selected },
          {
            toolTurn: {
              declarations: async () => [{ name: 'agent' }],
              consumeResults: async () => undefined,
              execute: vi.fn(),
              capturesChildModelRoute: () => true,
              setChildModelRoute: (modelId, route) => {
                if (!agent) child = { modelId, route };
              },
              setChildModelResolver: (resolve) => {
                if (agent) child = resolve(`openai:${agent}`);
              },
            },
          },
        );
        const { modelId, route } = (await child)!;
        expect(Boolean(route.origin)).toBe(agent !== undefined);
        requests.length = 0;
        await run(
          {
            modelId,
            // The server copies these from the launching Turn. The catalog flag
            // only goes to a child on the same model.
            ...selected,
            ...(!route.origin && { hostCatalog: true }),
          },
          { publicChildModelRoute: route },
        );
        expect(requests[0]!['model']).toBe(agent ?? MODEL);
        expect(sent()).toEqual([expected[effort]]);
      },
    );

    it('fails a child whose gateway demands thinking after one request', async () => {
      configure([{ id: 'gateway-model' }]);
      const selection = {
        modelId: MODEL,
        hostCatalog: true,
        reasoning: { profile: 'dashscope-thinking' } as const,
        reasoningEffort: 'none' as const,
      };
      let publicChildModelRoute: PublicChildModelRoute | undefined;
      await run(selection, {
        toolTurn: {
          declarations: async () => [{ name: 'agent' }],
          consumeResults: async () => undefined,
          execute: vi.fn(),
          capturesChildModelRoute: () => true,
          setChildModelRoute: (_modelId, route) => {
            publicChildModelRoute = route;
          },
        },
      });
      requests.length = 0;
      demandsThinking = true;
      await expect(run(selection, { publicChildModelRoute })).rejects.toThrow(
        /enable_thinking/,
      );
      expect(sent()).toEqual([{ enable_thinking: false }]);
    });
  });
});
