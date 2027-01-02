/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ChatCompletionsTransport,
  type CustomClient,
  type ModelStreamEvent,
  type ModelStreamRequest,
  type ModelTransport,
} from '@qwen-code/core';
import type { SettingsService } from '@qwen-code/resource';
import type { LegacyGenerationOverrides } from '../legacy-providers.js';
import { QwenSettingsService } from '../settings-preparation.js';
import {
  containsXmlToolCalls,
  recoverXmlToolCalls,
} from './xml-tool-call-fallback.js';

export type LegacyGenerationOverridesResolver = (
  providerId: string,
  modelKey: string,
) => LegacyGenerationOverrides | undefined;

const PROTECTED_WIRE_FIELDS = new Set([
  'model',
  'messages',
  'stream',
  'stream_options',
  'tools',
  'tool_choice',
  '__proto__',
  'constructor',
  'prototype',
]);

function applyRecordLayer(
  merged: Record<string, unknown>,
  layer: Readonly<Record<string, unknown>>,
): void {
  const hasMaxCompletion = layer['max_completion_tokens'] !== undefined;
  const hasMaxTokens = layer['max_tokens'] !== undefined;
  if (hasMaxCompletion && !hasMaxTokens) {
    delete merged['max_tokens'];
  } else if (hasMaxTokens && !hasMaxCompletion) {
    delete merged['max_completion_tokens'];
  }
  for (const [key, value] of Object.entries(layer)) {
    if (value === undefined || PROTECTED_WIRE_FIELDS.has(key)) continue;
    merged[key] = value;
  }
}

export function applyLegacyBodyOverrides<T extends object>(
  req: T,
  overrides: LegacyGenerationOverrides,
): T {
  const merged: Record<string, unknown> = {
    ...(req as Record<string, unknown>),
  };

  if (overrides.samplingParams) {
    applyRecordLayer(merged, overrides.samplingParams);
  }
  if (overrides.extraBody) {
    applyRecordLayer(merged, overrides.extraBody);
  }

  return merged as T;
}

function wrapClientWithBodyOverrides(
  client: CustomClient,
  overrides: LegacyGenerationOverrides,
): CustomClient {
  const originalStream = client.api.inference.chatCompletions.stream.bind(
    client.api.inference.chatCompletions,
  );
  return {
    ...client,
    api: {
      ...client.api,
      inference: {
        ...client.api.inference,
        chatCompletions: {
          ...client.api.inference.chatCompletions,
          stream: (req, options) =>
            originalStream(applyLegacyBodyOverrides(req, overrides), options),
        },
      },
    },
  };
}

const XML_OPEN_MARKERS = [
  '<tool_call',
  '<function_calls',
  '<function=',
  '<invoke',
] as const;

type TagScanResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'prefix'; readonly index: number }
  | { readonly kind: 'marker'; readonly index: number };

function scanPotentialXmlTag(text: string): TagScanResult {
  let prefixIndex = -1;
  for (let i = text.indexOf('<'); i !== -1; i = text.indexOf('<', i + 1)) {
    const tail = text.slice(i);
    for (const marker of XML_OPEN_MARKERS) {
      if (tail.startsWith(marker)) {
        return { kind: 'marker', index: i };
      }
      if (prefixIndex === -1 && marker.startsWith(tail)) {
        prefixIndex = i;
      }
    }
  }
  return prefixIndex === -1
    ? { kind: 'none' }
    : { kind: 'prefix', index: prefixIndex };
}

export class QwenChatCompletionsTransport extends ChatCompletionsTransport {
  constructor(
    private readonly resolveOverrides?: LegacyGenerationOverridesResolver,
  ) {
    super();
  }

  override async *stream(
    client: CustomClient,
    request: ModelStreamRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const overrides = this.resolveOverrides?.(
      request.resolution.model.source,
      request.resolution.model.key,
    );
    const effectiveClient = overrides
      ? wrapClientWithBodyOverrides(client, overrides)
      : client;

    const hasDeclaredTools = (request.prompt.tools?.length ?? 0) > 0;
    const toolCallsPermitted = request.prompt.toolChoice !== 'none';
    if (!hasDeclaredTools || !toolCallsPermitted) {
      yield* super.stream(effectiveClient, request);
      return;
    }

    let nextOutIndex = 0;
    const upstreamToOutIndex = new Map<number, number>();
    let upstreamTextIndex: number | undefined;
    let activeTextOutIndex: number | undefined;
    let hasNativeToolUse = false;
    let fullText = '';
    let emittedText = '';
    let pendingPrefix = '';
    let heldText = '';
    let holding = false;
    let sawMessageDelta = false;

    const emitText = (text: string): ModelStreamEvent[] => {
      if (!text) return [];
      const events: ModelStreamEvent[] = [];
      if (activeTextOutIndex === undefined) {
        activeTextOutIndex = nextOutIndex++;
        events.push({
          type: 'content_block_start',
          index: activeTextOutIndex,
          contentBlock: { type: 'text', text: '' },
        });
      }
      events.push({
        type: 'content_block_delta',
        index: activeTextOutIndex,
        delta: { type: 'text_delta', text },
      });
      emittedText += text;
      return events;
    };

    const closeOpenText = (): ModelStreamEvent[] => {
      if (activeTextOutIndex === undefined) return [];
      const index = activeTextOutIndex;
      activeTextOutIndex = undefined;
      return [{ type: 'content_block_stop', index }];
    };

    const flushBufferedText = (): ModelStreamEvent[] => {
      const buffered = pendingPrefix + heldText;
      pendingPrefix = '';
      heldText = '';
      holding = false;
      return emitText(buffered);
    };

    const consumeTextChunk = (chunk: string): ModelStreamEvent[] => {
      fullText += chunk;
      if (hasNativeToolUse) {
        return emitText(chunk);
      }
      if (holding) {
        heldText += chunk;
        return [];
      }
      const combined = pendingPrefix + chunk;
      pendingPrefix = '';
      const scan = scanPotentialXmlTag(combined);
      if (scan.kind === 'none') {
        return emitText(combined);
      }
      if (scan.kind === 'prefix') {
        const safe = combined.slice(0, scan.index);
        pendingPrefix = combined.slice(scan.index);
        return emitText(safe);
      }
      holding = true;
      const safe = combined.slice(0, scan.index);
      heldText = combined.slice(scan.index);
      return emitText(safe);
    };

    try {
      for await (const event of super.stream(effectiveClient, request)) {
        if (event.type === 'message_start') {
          yield event;
          continue;
        }

        if (event.type === 'content_block_start') {
          if (event.contentBlock.type === 'text') {
            upstreamTextIndex = event.index;
            continue;
          }
          if (event.contentBlock.type === 'tool_use') {
            hasNativeToolUse = true;
            for (const out of flushBufferedText()) yield out;
            for (const out of closeOpenText()) yield out;
          } else {
            // Keep any partial XML opener (`pendingPrefix`) pending across
            // interleaved non-text blocks (e.g. `reasoning_content`) so it is
            // neither leaked into the transcript nor misaligned with
            // `recovery.remainingText`.
            for (const out of closeOpenText()) yield out;
          }
          const outIndex = nextOutIndex++;
          upstreamToOutIndex.set(event.index, outIndex);
          yield { ...event, index: outIndex };
          continue;
        }

        if (event.type === 'content_block_delta') {
          if (
            event.delta.type === 'text_delta' &&
            event.index === upstreamTextIndex
          ) {
            for (const out of consumeTextChunk(event.delta.text)) yield out;
            continue;
          }
          const outIndex = upstreamToOutIndex.get(event.index);
          if (outIndex !== undefined) {
            yield { ...event, index: outIndex };
          }
          continue;
        }

        if (event.type === 'content_block_stop') {
          if (event.index === upstreamTextIndex) {
            upstreamTextIndex = undefined;
            for (const out of closeOpenText()) yield out;
            continue;
          }
          const outIndex = upstreamToOutIndex.get(event.index);
          if (outIndex !== undefined) {
            upstreamToOutIndex.delete(event.index);
            yield { ...event, index: outIndex };
          }
          continue;
        }

        if (event.type === 'message_delta') {
          sawMessageDelta = true;
          const canRecover =
            !hasNativeToolUse &&
            event.delta.stopReason === 'end_turn' &&
            fullText.length > 0 &&
            containsXmlToolCalls(fullText);

          if (canRecover) {
            const recovery = recoverXmlToolCalls(fullText, {
              tools: request.prompt.tools,
            });
            if (recovery.recovered) {
              pendingPrefix = '';
              heldText = '';
              holding = false;
              // Every recovered range starts at an XML opener the tag scan
              // already withheld, so `remainingText` extends `emittedText`.
              // Fail closed if that invariant does not hold instead of slicing
              // at a misaligned offset.
              if (recovery.remainingText.startsWith(emittedText)) {
                const suffix = recovery.remainingText.slice(emittedText.length);
                for (const out of emitText(suffix)) yield out;
              }
              for (const out of closeOpenText()) yield out;

              const timestamp = Date.now();
              for (const [idx, toolCall] of recovery.toolCalls.entries()) {
                const toolIndex = nextOutIndex++;
                yield {
                  type: 'content_block_start',
                  index: toolIndex,
                  contentBlock: {
                    type: 'tool_use',
                    id: `xml-recovered-${idx}-${timestamp}`,
                    name: toolCall.name,
                    input: {},
                  },
                };
                yield {
                  type: 'content_block_delta',
                  index: toolIndex,
                  delta: {
                    type: 'input_json_delta',
                    partial_json: JSON.stringify(toolCall.args),
                  },
                };
                yield {
                  type: 'content_block_stop',
                  index: toolIndex,
                };
              }

              yield {
                ...event,
                delta: { ...event.delta, stopReason: 'tool_use' },
              };
              continue;
            }
          }

          for (const out of flushBufferedText()) yield out;
          for (const out of closeOpenText()) yield out;
          yield event;
          continue;
        }

        if (event.type === 'message_stop') {
          yield event;
        }
      }
    } catch (error) {
      if (!sawMessageDelta) {
        for (const out of flushBufferedText()) yield out;
        for (const out of closeOpenText()) yield out;
      }
      throw error;
    }

    if (!sawMessageDelta) {
      for (const out of flushBufferedText()) yield out;
      for (const out of closeOpenText()) yield out;
    }
  }
}

export function withQwenModelTransports(
  transports: readonly ModelTransport[],
  settingsService?: SettingsService,
): readonly ModelTransport[] {
  const resolver: LegacyGenerationOverridesResolver | undefined =
    settingsService instanceof QwenSettingsService
      ? (providerId, modelKey) =>
          settingsService.resolveLegacyGenerationOverrides(providerId, modelKey)
      : undefined;
  return transports.map((transport) =>
    transport instanceof ChatCompletionsTransport
      ? new QwenChatCompletionsTransport(resolver)
      : transport,
  );
}
