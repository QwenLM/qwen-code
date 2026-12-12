/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { StreamEventType, type StreamEvent } from './llm-chat.js';

/** The events of `type` among `events`. */
export const eventsOfType = (events: StreamEvent[], type: StreamEventType) =>
  events.filter((event) => event.type === type);

/** Whether some CHUNK event's first-candidate parts satisfy `match`. */
export const someChunk = (
  events: StreamEvent[],
  match: (parts: Part[]) => boolean | undefined,
) =>
  events.some(
    (event) =>
      event.type === StreamEventType.CHUNK &&
      match(event.value.candidates?.[0]?.content?.parts ?? []),
  );

/** The text of every part of every CHUNK event, in order. */
export const chunkTexts = (events: StreamEvent[]) =>
  events
    .filter((event) => event.type === StreamEventType.CHUNK)
    .flatMap(
      (event) =>
        event.value.candidates?.[0]?.content?.parts?.map((part) => part.text) ??
        [],
    );

/** Whether any event is a RETRY. */
export const hasRetry = (events: StreamEvent[]) =>
  events.some((event) => event.type === StreamEventType.RETRY);

/** Whether a CHUNK event's first part carries `text`. */
export const hasChunkText = (events: StreamEvent[], text: string) =>
  events.some(
    (event) =>
      event.type === StreamEventType.CHUNK &&
      event.value.candidates?.[0]?.content?.parts?.[0]?.text === text,
  );
