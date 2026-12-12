/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExportSessionData } from '../types.js';

const JSON_CHUNK_TARGET_CHARS = 64 * 1024;
const STANDARD_EXPORT_KEYS = new Set([
  'sessionId',
  'startTime',
  'messages',
  'metadata',
]);

function indentJsonLines(serialized: string, indent: string): string {
  return `${indent}${serialized.replaceAll('\n', `\n${indent}`)}`;
}

/**
 * Streams pretty-printed JSON in bounded chunks without allocating a single
 * full-document string. Byte-for-byte identical to {@link toJson}.
 */
export function* iterateJsonChunks(
  sessionData: ExportSessionData,
): Generator<string> {
  const keys = Object.keys(sessionData);
  if (
    keys.length < 3 ||
    keys[0] !== 'sessionId' ||
    keys[1] !== 'startTime' ||
    keys[2] !== 'messages' ||
    !keys.every((k) => STANDARD_EXPORT_KEYS.has(k))
  ) {
    yield JSON.stringify(sessionData, null, 2);
    return;
  }

  const hasMetadata = sessionData.metadata !== undefined;
  let buffer = `{\n  "sessionId": ${JSON.stringify(sessionData.sessionId)},\n  "startTime": ${JSON.stringify(sessionData.startTime)},\n  "messages": `;

  if (sessionData.messages.length === 0) {
    buffer += '[]';
  } else {
    buffer += '[\n';
    for (let i = 0; i < sessionData.messages.length; i += 1) {
      const serialized =
        JSON.stringify(sessionData.messages[i], null, 2) ?? 'null';
      const prefix = i === 0 ? '' : ',\n';
      buffer += `${prefix}${indentJsonLines(serialized, '    ')}`;
      if (buffer.length >= JSON_CHUNK_TARGET_CHARS) {
        yield buffer;
        buffer = '';
      }
    }
    buffer += '\n  ]';
  }

  if (hasMetadata) {
    const serializedMeta = JSON.stringify(sessionData.metadata, null, 2);
    if (serializedMeta !== undefined) {
      buffer += `,\n  "metadata": ${serializedMeta.replaceAll('\n', '\n  ')}`;
    }
  }

  buffer += '\n}';
  yield buffer;
}

/**
 * Converts ExportSessionData to JSON format.
 * Outputs a single JSON object containing the entire session.
 */
export function toJson(sessionData: ExportSessionData): string {
  return JSON.stringify(sessionData, null, 2);
}
