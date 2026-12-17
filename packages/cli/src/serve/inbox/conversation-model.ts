/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveModelConfig } from '@qwen-code/qwen-code-core/models/modelConfigResolver.js';
import { ModelRegistry } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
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

const ANTHROPIC_VERSION = '2023-06-01';
const MAX_TOKENS = 8192;

function isAnthropicNativeEndpoint(endpoint: string): boolean {
  const hostname = new URL(endpoint).hostname.toLowerCase();
  return (
    hostname === 'api.anthropic.com' || hostname.endsWith('.anthropic.com')
  );
}

export function inboxRoutes({
  modelProviders,
  providerProtocol,
  env,
}: InboxModelConfig) {
  const registry = new ModelRegistry(modelProviders, providerProtocol);
  const models = [
    ...registry.getModelsForAuthType(AuthType.USE_OPENAI),
    ...registry.getModelsForAuthType(AuthType.USE_ANTHROPIC),
  ];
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
    const anthropic = model.authType === AuthType.USE_ANTHROPIC;
    url.pathname = `${url.pathname.replace(/\/$/, '')}${anthropic ? '/v1/messages' : '/chat/completions'}`;
    return [
      {
        id: modelId,
        protocol: anthropic ? ('anthropic' as const) : ('openai' as const),
        registryRouteKey: getModelPreferenceKey(model.authType, id, baseUrl),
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
const anthropicBlock = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('thinking') }),
  z.object({ type: z.literal('redacted_thinking') }),
]);
const anthropicReply = z.object({
  type: z.literal('message').optional(),
  role: z.literal('assistant'),
  stop_reason: z.literal('end_turn'),
  content: z
    .array(anthropicBlock)
    .min(1)
    .refine((blocks) => blocks.some((block) => block.type === 'text')),
});

export class CompletionError extends Error {
  constructor(
    readonly code: 'rateLimited' | 'timeout' | 'unavailable' | 'invalid',
  ) {
    super('Inbox model failed');
  }
}

export async function complete(
  route: ReturnType<typeof inboxRoutes>[number],
  messages: Array<{ role: string; content: string }>,
  signal: AbortSignal,
) {
  let headers: Record<string, string>;
  let body: string;
  if (route.protocol === 'anthropic') {
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const turns = messages.filter((m) => m.role !== 'system');
    if (
      !turns.length ||
      turns.some((m) => m.role !== 'user' && m.role !== 'assistant')
    )
      throw new CompletionError('invalid');
    const version = process.env['CLI_VERSION'] || 'unknown';
    const native = isAnthropicNativeEndpoint(route.endpoint);
    headers = native
      ? {
          'Content-Type': 'application/json',
          'anthropic-version': ANTHROPIC_VERSION,
          'x-api-key': route.apiKey,
          'User-Agent': `QwenCode/${version} (${process.platform}; ${process.arch})`,
        }
      : {
          'Content-Type': 'application/json',
          'anthropic-version': ANTHROPIC_VERSION,
          Authorization: `Bearer ${route.apiKey}`,
          'x-app': 'cli',
          'User-Agent': `claude-cli/${version} (external, cli)`,
        };
    body = JSON.stringify({
      model: route.model,
      ...(system ? { system } : {}),
      messages: turns.map(({ role, content }) => ({ role, content })),
      max_tokens: MAX_TOKENS,
    });
  } else {
    headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${route.apiKey}`,
    };
    body = JSON.stringify({
      model: route.model,
      messages,
      max_tokens: MAX_TOKENS,
    });
  }
  const response = await fetch(route.endpoint, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers,
    body,
  });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new CompletionError('rateLimited');
    if (response.status === 408 || response.status === 504)
      throw new CompletionError('timeout');
    throw new CompletionError(response.ok ? 'invalid' : 'unavailable');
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
      throw new CompletionError('invalid');
    }
    chunks.push(value);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    if (route.protocol === 'anthropic') {
      const message = anthropicReply.parse(parsed);
      return text.parse(
        message.content
          .filter(
            (block): block is { type: 'text'; text: string } =>
              block.type === 'text',
          )
          .map((block) => block.text)
          .join(''),
      );
    }
    return reply.parse(parsed).choices[0].message.content;
  } catch {
    throw new CompletionError('invalid');
  }
}
