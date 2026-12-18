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
import { resolveVoiceTransport } from '@qwen-code/serve/support/services/voice-model.js';
import { buildAcpModelOptions } from '@qwen-code/serve/support/utils/acpModelUtils.js';
import { z } from 'zod';

export type InboxModelProtocol = 'openai' | 'anthropic' | 'gemini';

export interface InboxModelConfig {
  modelProviders?: ModelProvidersConfig;
  providerProtocol?: ProviderProtocolConfig;
  env: NodeJS.ProcessEnv;
  fastModel?: string;
}

export interface InboxModelRoute {
  id: string;
  label: string;
  model: string;
  protocol: InboxModelProtocol;
  endpoint: string;
  apiKey: string;
}

type InboxCompletionRoute = Omit<InboxModelRoute, 'protocol'> & {
  protocol?: InboxModelProtocol;
};

const AUTH_TYPE_PROTOCOLS: ReadonlyArray<
  readonly [AuthType, InboxModelProtocol]
> = [
  [AuthType.USE_OPENAI, 'openai'],
  [AuthType.USE_ANTHROPIC, 'anthropic'],
  [AuthType.USE_GEMINI, 'gemini'],
];

const PROTOCOL_BY_AUTH_TYPE = new Map<AuthType, InboxModelProtocol>(
  AUTH_TYPE_PROTOCOLS,
);

const INBOX_PROTOCOLS: ReadonlySet<string> = new Set<InboxModelProtocol>([
  'openai',
  'anthropic',
  'gemini',
]);

const MAX_TOKENS = 4096;
const MAX_RESPONSE_BYTES = 256 * 1024;
const ANTHROPIC_VERSION = '2023-06-01';

function isInboxModelProtocol(value: string): value is InboxModelProtocol {
  return INBOX_PROTOCOLS.has(value);
}

function buildEndpoint(
  url: URL,
  protocol: InboxModelProtocol,
  modelId: string,
): string {
  const base = url.pathname.replace(/\/+$/, '');
  switch (protocol) {
    case 'openai':
      url.pathname = `${base}/chat/completions`;
      return url.href;
    case 'anthropic':
      url.pathname = base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;
      return url.href;
    case 'gemini': {
      const suffix = `/models/${encodeURIComponent(modelId)}:generateContent`;
      url.pathname = base.endsWith('/v1beta')
        ? `${base}${suffix}`
        : `${base}/v1beta${suffix}`;
      return url.href;
    }
    default: {
      const unreachable: never = protocol;
      void unreachable;
      throw new Error('Inbox model failed');
    }
  }
}

const NON_CHAT_MODEL_ID_PATTERN =
  /(?:^|[-_/.:])(?:realtime|whisper|transcribe|tts)(?:$|[-_/.:])/i;

export function inboxRoutes({
  modelProviders,
  providerProtocol,
  env,
}: InboxModelConfig): InboxModelRoute[] {
  const registry = new ModelRegistry(modelProviders, providerProtocol);
  const models = AUTH_TYPE_PROTOCOLS.flatMap(([authType]) =>
    registry.getModelsForAuthType(authType),
  );
  return buildAcpModelOptions(models).flatMap(({ model, modelId }) => {
    const protocol = PROTOCOL_BY_AUTH_TYPE.get(model.authType);
    const { id, envKey, registryBaseUrl: baseUrl } = model;
    if (
      !protocol ||
      model.visionOnly ||
      model.voiceOnly ||
      model.imageOnly ||
      resolveVoiceTransport(id) !== 'unsupported' ||
      NON_CHAT_MODEL_ID_PATTERN.test(id) ||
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
    return [
      {
        id: modelId,
        label: model.label,
        model: id,
        protocol,
        endpoint: buildEndpoint(url, protocol, id),
        apiKey,
      },
    ];
  });
}

export function resolveDefaultInboxModelId(
  routes: readonly InboxModelRoute[],
  fastModel?: string,
): string | undefined {
  const target = fastModel?.trim();
  if (!target) return undefined;

  const exact = routes.filter((route) => route.id === target);
  if (exact.length === 1) return exact[0].id;
  if (exact.length > 1) return undefined;

  const colon = target.indexOf(':');
  if (colon > 0) {
    const protocol = target.slice(0, colon);
    const model = target.slice(colon + 1);
    if (isInboxModelProtocol(protocol)) {
      if (!model) return undefined;
      const prefixed = routes.filter(
        (route) => route.protocol === protocol && route.model === model,
      );
      return prefixed.length === 1 ? prefixed[0].id : undefined;
    }
  }

  const byModel = routes.filter((route) => route.model === target);
  return byModel.length === 1 ? byModel[0].id : undefined;
}

export const INBOX_PROMPT_MAX_BYTES = 96 * 1024;

export const text = z
  .string()
  .refine((value) => !!value.trim() && Buffer.byteLength(value) <= 32 * 1024);

export const promptText = z
  .string()
  .refine(
    (value) =>
      !!value.trim() && Buffer.byteLength(value) <= INBOX_PROMPT_MAX_BYTES,
  );

const strictMessages = z
  .array(
    z.object({
      role: z.enum(['user', 'assistant']),
      content: z.string(),
    }),
  )
  .min(1);

const openaiReply = z.object({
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

const anthropicReply = z.object({
  type: z.literal('message').optional(),
  role: z.literal('assistant'),
  stop_reason: z
    .string()
    .nullable()
    .optional()
    .refine((value) => value !== 'tool_use'),
  content: z
    .array(
      z.object({
        type: z.literal('text'),
        text: z.string(),
      }),
    )
    .min(1),
});

const geminiPart = z
  .looseObject({
    text: z.string(),
  })
  .refine(
    (part) =>
      !Object.hasOwn(part, 'functionCall') &&
      !Object.hasOwn(part, 'functionResponse'),
  );

const geminiReply = z.object({
  candidates: z.tuple([
    z.object({
      content: z.object({
        role: z.literal('model').optional(),
        parts: z.array(geminiPart).min(1),
      }),
    }),
  ]),
});

function buildRequest(
  route: InboxCompletionRoute,
  protocol: InboxModelProtocol,
  messages: ReadonlyArray<{ role: string; content: string }>,
): { headers: Record<string, string>; body: string } {
  const parsed = strictMessages.safeParse(messages);
  if (!parsed.success) throw new Error('Invalid inbox messages');
  switch (protocol) {
    case 'openai':
      return {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${route.apiKey}`,
        },
        body: JSON.stringify({
          model: route.model,
          messages: parsed.data,
          max_tokens: MAX_TOKENS,
        }),
      };
    case 'anthropic':
      return {
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': route.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model: route.model,
          max_tokens: MAX_TOKENS,
          messages: parsed.data,
        }),
      };
    case 'gemini':
      return {
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': route.apiKey,
        },
        body: JSON.stringify({
          contents: parsed.data.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          generationConfig: { maxOutputTokens: MAX_TOKENS },
        }),
      };
    default:
      throw new Error('Inbox model failed');
  }
}

function parseResponse(protocol: InboxModelProtocol, payload: unknown): string {
  switch (protocol) {
    case 'openai': {
      const parsed = openaiReply.safeParse(payload);
      if (!parsed.success) throw new Error('Invalid inbox response');
      return parsed.data.choices[0].message.content;
    }
    case 'anthropic': {
      const parsed = anthropicReply.safeParse(payload);
      if (!parsed.success) throw new Error('Invalid inbox response');
      const joined = parsed.data.content.map((block) => block.text).join('');
      const validated = text.safeParse(joined);
      if (!validated.success) throw new Error('Invalid inbox response');
      return validated.data;
    }
    case 'gemini': {
      const parsed = geminiReply.safeParse(payload);
      if (!parsed.success) throw new Error('Invalid inbox response');
      const joined = parsed.data.candidates[0].content.parts
        .map((part) => part.text)
        .join('');
      const validated = text.safeParse(joined);
      if (!validated.success) throw new Error('Invalid inbox response');
      return validated.data;
    }
    default:
      throw new Error('Inbox model failed');
  }
}

export async function complete(
  route: InboxCompletionRoute,
  messages: ReadonlyArray<{ role: string; content: string }>,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const protocol = route.protocol ?? 'openai';
  const { headers, body } = buildRequest(route, protocol, messages);
  let response: Response;
  try {
    response = await fetch(route.endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers,
      body,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error('Inbox model failed');
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Inbox model failed');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('Oversized inbox response');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof Error && error.message === 'Oversized inbox response')
    )
      throw error;
    await reader.cancel().catch(() => {});
    throw new Error('Inbox model failed');
  } finally {
    reader.releaseLock();
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Invalid inbox response');
  }
  return parseResponse(protocol, payload);
}
