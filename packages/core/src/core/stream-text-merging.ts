/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse, Part } from '@google/genai';
import { getToolCallPreparations } from './tool-call-preparation.js';

/** The only part of a response that carries one piece of text and no more. */
function plainTextPart(response: GenerateContentResponse): Part | undefined {
  const candidate = response.candidates?.[0];
  const parts = candidate?.content?.parts;
  const part = parts?.[0];
  return response.candidates?.length === 1 &&
    parts?.length === 1 &&
    typeof part?.text === 'string' &&
    Object.keys(part).every((key) => key === 'text' || key === 'thought') &&
    !candidate?.finishReason &&
    !response.usageMetadata &&
    getToolCallPreparations(response).length === 0
    ? part
    : undefined;
}

// A copy, because a generator may keep the responses it has yielded.
function withText(
  response: GenerateContentResponse,
  part: Part,
  text: string,
): GenerateContentResponse {
  const candidate = response.candidates![0]!;
  return Object.assign(
    Object.create(Object.getPrototypeOf(response)),
    response,
    {
      candidates: [
        {
          ...candidate,
          content: { ...candidate.content, parts: [{ ...part, text }] },
        },
      ],
    },
  );
}

/**
 * Joins consecutive responses that carry only text, or only thoughts, when they
 * are already decoded. It never waits for more. Knowing that nothing more is
 * ready takes a read that stays open while the consumer works, so a consumer
 * that leaves early ends that read through `abortRequest`.
 */
export async function* mergeDecodedText(
  source: AsyncGenerator<GenerateContentResponse>,
  abortRequest: () => void,
): AsyncGenerator<GenerateContentResponse> {
  const read = () => {
    const result = source.next();
    // Raised by the await below, after the text before the failure.
    result.catch(() => {});
    return result;
  };
  try {
    let next = read();
    for (;;) {
      const result = await next;
      if (result.done) return;
      const response = result.value;
      next = read();
      const part = plainTextPart(response);
      if (!part) {
        yield response;
        continue;
      }
      let text = part.text!;
      const idle = new Promise<undefined>((resolve) => {
        setImmediate(resolve, undefined);
      });
      for (;;) {
        const ready = await Promise.race([next, idle]).catch(() => undefined);
        const more =
          ready && !ready.done ? plainTextPart(ready.value) : undefined;
        if (!more || !more.thought !== !part.thought) break;
        text += more.text!;
        next = read();
      }
      yield text === part.text ? response : withText(response, part, text);
    }
  } finally {
    abortRequest();
    // Not awaited: a read that outlives the abort must not hold the consumer.
    source.return(undefined).catch(() => {});
  }
}
