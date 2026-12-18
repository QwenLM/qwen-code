/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveModelConfig } from '@qwen-code/qwen-code-core/models/modelConfigResolver.js';
import { ModelRegistry } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import type {
  ModelProvidersConfig,
  ProviderProtocolConfig,
} from '@qwen-code/qwen-code-core/models/types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { buildAcpModelOptions } from '@qwen-code/serve/support/utils/acpModelUtils.js';
import { z } from 'zod';

export interface InboxModelConfig {
  modelProviders?: ModelProvidersConfig;
  providerProtocol?: ProviderProtocolConfig;
  env: NodeJS.ProcessEnv;
}

export function inboxRoutes({
  modelProviders,
  providerProtocol,
  env,
}: InboxModelConfig) {
  const registry = new ModelRegistry(modelProviders, providerProtocol);
  const models = registry.getModelsForAuthType(AuthType.USE_OPENAI);
  return buildAcpModelOptions(models).flatMap(({ model, modelId }) => {
    const { id, envKey, registryBaseUrl: baseUrl } = model;
    if (
      model.visionOnly ||
      !baseUrl ||
      !envKey ||
      !Object.hasOwn(env, envKey) ||
      !URL.canParse(baseUrl)
    )
      return [];
    const url = new URL(baseUrl);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          ['127.0.0.1', '[::1]'].includes(url.hostname))
      )
    )
      return [];
    const {
      config: { apiKey },
    } = resolveModelConfig({
      authType: model.authType,
      modelProvider: { id, envKey, baseUrl },
      env: { [envKey]: env[envKey] },
    });
    if (!apiKey?.trim()) return [];
    url.pathname = `${url.pathname.replace(/\/$/, '')}/chat/completions`;
    return [
      {
        id: modelId,
        label: model.label,
        model: id,
        endpoint: url.href,
        apiKey,
      },
    ];
  });
}

export const text = z
  .string()
  .refine((value) => !!value.trim() && Buffer.byteLength(value) <= 32 * 1024);
const reply = z.object({
  choices: z.tuple([
    z.object({
      finish_reason: z.literal('stop').optional(),
      message: z.object({
        role: z.literal('assistant'),
        content: text,
        tool_calls: z.null().optional(),
        function_call: z.null().optional(),
      }),
    }),
  ]),
});

export async function complete(
  route: ReturnType<typeof inboxRoutes>[number],
  messages: Array<{ role: string; content: string }>,
  signal: AbortSignal,
) {
  const response = await fetch(route.endpoint, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${route.apiKey}`,
    },
    body: JSON.stringify({ model: route.model, messages, max_tokens: 4096 }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Inbox model failed');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 256 * 1024) {
      await reader.cancel();
      throw new Error('Oversized inbox response');
    }
    chunks.push(value);
  }
  return reply.parse(JSON.parse(Buffer.concat(chunks).toString())).choices[0]
    .message.content;
}
