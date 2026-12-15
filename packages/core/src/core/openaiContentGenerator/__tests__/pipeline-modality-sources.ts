/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi, type Mock } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import type OpenAI from 'openai';
import type { Config } from '../../../config/config.js';
import { ContentGenerationPipeline } from '../pipeline.js';
import type { PipelineConfig } from '../types.js';
import type { OpenAIContentConverter } from '../converter.js';

export function testPipelineModalitySources(
  fixture: () => {
    mockConfig: PipelineConfig;
    mockClient: OpenAI;
    mockConverter: typeof OpenAIContentConverter;
    userRequest: () => GenerateContentParameters;
  },
) {
  async function capture(
    cliConfig: {
      getModel: () => string;
      getContentGeneratorConfig?: () => object;
      getContentGeneratorConfigSources: () => object;
    },
    wireModel?: string,
  ) {
    const { mockConfig, mockClient, mockConverter, userRequest } = fixture();
    const pipeline = new ContentGenerationPipeline({
      ...mockConfig,
      cliConfig: cliConfig as unknown as Config,
      ...(wireModel
        ? {
            contentGeneratorConfig: {
              ...mockConfig.contentGeneratorConfig,
              extra_body: { model: wireModel },
            },
          }
        : {}),
    });
    const convert = vi
      .spyOn(mockConverter, 'convertLlmRequestToOpenAI')
      .mockReturnValue([{ role: 'user', content: 'ok' }]);
    (mockClient.chat.completions.create as Mock).mockResolvedValue({
      choices: [{ index: 0, message: { role: 'assistant', content: '' } }],
    });
    await pipeline.execute(userRequest(), 'p');
    return convert.mock.calls.at(-1)![1];
  }

  it('carries the modalities source into the request context', async () => {
    const context = await capture({
      getModel: () => 'test-model',
      // The real Config answers with the config the running generator is
      // built for; the pipeline compares the two configs to decide whose
      // sources apply.
      getContentGeneratorConfig: () => ({ model: 'test-model' }),
      getContentGeneratorConfigSources: () => ({
        modalities: { kind: 'computed' },
      }),
    });

    expect(context).toMatchObject({
      model: 'test-model',
      modalitiesSourceKind: 'computed',
    });
  });

  it('forwards the provider route the computed source was derived through', async () => {
    // Without `via` the converter's refusal falls into the arm that names
    // `model.generationConfig.modalities`, a key a `modelProviders` route
    // never reads (QwenLM/qwen-code#16178).
    const context = await capture({
      getModel: () => 'test-model',
      getContentGeneratorConfig: () => ({ model: 'test-model' }),
      getContentGeneratorConfigSources: () => ({
        modalities: {
          kind: 'computed',
          via: { kind: 'modelProviders' },
        },
      }),
    });

    expect(context).toMatchObject({
      modalitiesSourceKind: 'computed',
      modalitiesSourceViaKind: 'modelProviders',
    });
  });

  it('omits the modalities source for a generator on another model', async () => {
    const context = await capture({
      getModel: () => 'primary-model',
      getContentGeneratorConfigSources: () => ({
        modalities: { kind: 'computed' },
      }),
    });

    expect(context).toMatchObject({
      model: 'test-model',
    });
    expect(context).not.toHaveProperty('modalitiesSourceKind');
  });

  it('omits the primary source for a generator running under a subagent’s runtime view', async () => {
    // Inside a sub-agent frame `getModel()` already answers with the
    // subagent's model, so a name comparison makes the pipeline's own
    // generator look like the primary's; the config identity decides
    // (QwenLM/qwen-code#16185).
    const context = await capture({
      getModel: () => 'test-model',
      getContentGeneratorConfig: () => ({ model: 'subagent-model' }),
      getContentGeneratorConfigSources: () => ({
        modalities: { kind: 'modelProviders' },
      }),
    });

    expect(context).not.toHaveProperty('modalitiesSourceKind');
  });

  it('omits the modalities source when the generator runs on another auth type', async () => {
    // Same model id can be reachable through two protocols; the sources
    // describe the entry the cliConfig resolved, so a generator built for
    // another one must not borrow them (QwenLM/qwen-code#16185).
    const context = await capture({
      getModel: () => 'test-model',
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'anthropic',
      }),
      getContentGeneratorConfigSources: () => ({
        modalities: { kind: 'modelProviders' },
      }),
    });

    expect(context).not.toHaveProperty('modalitiesSourceKind');
  });

  it('omits the modalities source when the wire model overrides the config model', async () => {
    // `extra_body.model` replaces what goes on the wire but not the config
    // whose `modalities` were resolved, so the two must not be paired
    // (QwenLM/qwen-code#16185).
    const context = await capture(
      {
        getModel: () => 'test-model',
        getContentGeneratorConfig: () => ({ model: 'test-model' }),
        getContentGeneratorConfigSources: () => ({
          modalities: { kind: 'computed' },
        }),
      },
      'wire-model',
    );

    expect(context).toMatchObject({
      model: 'wire-model',
    });
    expect(context).not.toHaveProperty('modalitiesSourceKind');
  });
}
