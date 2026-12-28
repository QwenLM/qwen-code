/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, GenerateContentResponse, Part } from '@google/genai';
import { FinishReason } from './genai-compat.js';
import { InvalidStreamError } from './invalid-stream-error.js';
import { isInjectedPromptContext } from './prompt-context-order.js';
import { stripSystemReminderBlocks } from './environmentContext.js';
import { isValidNonThoughtTextPart } from './response-validity.js';

const UPSTREAM_DEGRADED_PLACEHOLDER = '(request timeout)';

function degradedPlaceholderError(): InvalidStreamError {
  return new InvalidStreamError(
    'Model response is an upstream fail-fast placeholder.',
    'UPSTREAM_DEGRADED_RESPONSE',
  );
}

const EMPTY_HEADING = /^#{1,6}$/;

function isUnrequestedHeading(
  text: string,
  prompt: Content | undefined,
): boolean {
  if (!EMPTY_HEADING.test(text) || prompt?.role !== 'user') return false;
  // Only the user's own text can request a literal marker. Reminders and
  // injected context often include Markdown headings of their own.
  const userText = (prompt.parts ?? [])
    .filter(
      (part) =>
        isValidNonThoughtTextPart(part) && !isInjectedPromptContext(part),
    )
    .map((part) => part.text)
    .join('');
  return !stripSystemReminderBlocks(userText).match(/#+/g)?.includes(text);
}

function hasNonTextOutput(parts: Part[]): boolean {
  return parts.some(
    (part) =>
      part.functionCall !== undefined ||
      (!part.thought && part.text === undefined),
  );
}

export function isDegradedPlaceholderTurn(
  content: Content,
  prompt?: Content,
): boolean {
  const parts = content.parts ?? [];
  if (hasNonTextOutput(parts)) return false;
  const text = parts
    .filter((part) => !part.thought)
    .map((part) => part.text ?? '')
    .join('')
    .trim();
  return (
    text === UPSTREAM_DEGRADED_PLACEHOLDER || isUnrequestedHeading(text, prompt)
  );
}

export async function* rejectDegradedPlaceholderResponse(
  stream: AsyncGenerator<GenerateContentResponse>,
  prompt: Content | undefined,
): AsyncGenerator<GenerateContentResponse> {
  const pending: GenerateContentResponse[] = [];
  let text = '';
  let passthrough = false;
  let finishReason: FinishReason | undefined;

  for await (const chunk of stream) {
    if (passthrough) {
      yield chunk;
      continue;
    }

    finishReason = chunk.candidates?.[0]?.finishReason ?? finishReason;
    const parts = chunk.candidates?.[0]?.content?.parts ?? [];
    if (hasNonTextOutput(parts)) {
      yield* pending;
      pending.length = 0;
      yield chunk;
      passthrough = true;
      continue;
    }

    const chunkText = parts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    if (pending.length === 0 && chunkText === '') {
      yield chunk;
      continue;
    }

    pending.push(chunk);
    text += chunkText;
    const trimmed = text.trim();
    if (
      trimmed &&
      !UPSTREAM_DEGRADED_PLACEHOLDER.startsWith(trimmed) &&
      !EMPTY_HEADING.test(trimmed)
    ) {
      yield* pending;
      pending.length = 0;
      passthrough = true;
    }
  }

  if (passthrough) return;
  if (text.trim() === UPSTREAM_DEGRADED_PLACEHOLDER) {
    throw degradedPlaceholderError();
  }
  if (
    finishReason === FinishReason.STOP &&
    isUnrequestedHeading(text.trim(), prompt)
  ) {
    throw new InvalidStreamError(
      'The model returned only an empty Markdown heading. Please try again.',
      'EMPTY_MARKDOWN_HEADING',
    );
  }
  yield* pending;
}
