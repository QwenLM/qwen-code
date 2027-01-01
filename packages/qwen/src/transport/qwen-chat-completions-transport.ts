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
import {
  containsXmlToolCalls,
  recoverXmlToolCalls,
} from './xml-tool-call-fallback.js';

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

function remainingSuffixToEmit(
  emittedText: string,
  remainingText: string,
): string {
  if (!remainingText) return '';
  if (!emittedText) return remainingText;
  if (remainingText.startsWith(emittedText)) {
    return remainingText.slice(emittedText.length);
  }
  const trimmedEmitted = emittedText.trim();
  if (!trimmedEmitted) return remainingText;
  if (remainingText.startsWith(trimmedEmitted)) {
    const suffix = remainingText.slice(trimmedEmitted.length);
    if (!suffix.trim()) return '';
    const trailingWhitespace =
      emittedText.length - emittedText.trimEnd().length;
    return trailingWhitespace > 0
      ? suffix.replace(/^\s+/, (ws) =>
          ws.slice(Math.min(ws.length, trailingWhitespace)),
        )
      : suffix;
  }
  return '';
}

export class QwenChatCompletionsTransport extends ChatCompletionsTransport {
  override async *stream(
    client: CustomClient,
    request: ModelStreamRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const hasDeclaredTools = (request.prompt.tools?.length ?? 0) > 0;
    if (!hasDeclaredTools) {
      yield* super.stream(client, request);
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

    for await (const event of super.stream(client, request)) {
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
          if (!holding && pendingPrefix) {
            for (const out of emitText(pendingPrefix)) yield out;
            pendingPrefix = '';
          }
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
          if (!holding && pendingPrefix) {
            for (const out of emitText(pendingPrefix)) yield out;
            pendingPrefix = '';
          }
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
          const recovery = recoverXmlToolCalls(fullText);
          if (recovery.recovered) {
            pendingPrefix = '';
            heldText = '';
            holding = false;
            const suffix = remainingSuffixToEmit(
              emittedText,
              recovery.remainingText,
            );
            for (const out of emitText(suffix)) yield out;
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

    if (!sawMessageDelta) {
      for (const out of flushBufferedText()) yield out;
      for (const out of closeOpenText()) yield out;
    }
  }
}

export function withQwenModelTransports(
  transports: readonly ModelTransport[],
): readonly ModelTransport[] {
  return transports.map((transport) =>
    transport instanceof ChatCompletionsTransport
      ? new QwenChatCompletionsTransport()
      : transport,
  );
}
