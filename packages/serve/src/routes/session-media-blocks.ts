/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgePromptContentBlock } from '../acp-session-bridge.js';

// Keep a single request from expanding an unbounded number of content blocks.
export const MEDIA_CONTENT_MAX_BLOCKS = 256;

// SVG is allowed as an ordinary file resource but never as an inline image.
// Compare the normalized media type so spelling variants cannot bypass the
// image-block check.
function isSvgMimeType(mimeType: string | undefined): boolean {
  return mimeType?.split(';', 1)[0]?.trim().toLowerCase() === 'image/svg+xml';
}

// Shared per-block validation for the prompt and mid-turn routes.
type MediaBlockParseResult =
  | { valid: true; block: BridgePromptContentBlock }
  | { valid: false; code: 'not-object' | 'invalid-shape' | 'svg' };

export function parseMediaContentBlock(block: unknown): MediaBlockParseResult {
  if (typeof block !== 'object' || block === null || Array.isArray(block)) {
    return { valid: false, code: 'not-object' };
  }
  const record = block as Record<string, unknown>;
  const type = record['type'];
  const data = record['data'];
  const attachmentId = record['attachmentId'];
  const mimeType = record['mimeType'];
  const size = record['size'];
  const inline = typeof data === 'string' && data.length > 0;
  const reference =
    typeof attachmentId === 'string' &&
    attachmentId.length > 0 &&
    typeof size === 'number' &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    (type !== 'image' || size > 0);
  if (type === 'resource' && !reference) {
    const resource = record['resource'];
    if (typeof resource !== 'object' || resource === null) {
      return { valid: false, code: 'invalid-shape' };
    }
    const value = resource as Record<string, unknown>;
    const hasText = typeof value['text'] === 'string';
    const hasBlob = typeof value['blob'] === 'string';
    if (
      typeof value['uri'] !== 'string' ||
      value['uri'].length === 0 ||
      hasText === hasBlob
    ) {
      return { valid: false, code: 'invalid-shape' };
    }
    return { valid: true, block: block as BridgePromptContentBlock };
  }
  if (
    (type !== 'image' && type !== 'resource') ||
    (type === 'image' ? inline === reference : inline || !reference) ||
    typeof mimeType !== 'string' ||
    (type === 'image' && !mimeType.startsWith('image/'))
  ) {
    return { valid: false, code: 'invalid-shape' };
  }
  if (type === 'image' && isSvgMimeType(mimeType)) {
    return { valid: false, code: 'svg' };
  }
  return {
    valid: true,
    block: inline
      ? ({ type, data, mimeType } as BridgePromptContentBlock)
      : ({
          type,
          attachmentId,
          mimeType,
          size,
          ...(type === 'resource' && record['pathOnly'] === true
            ? { pathOnly: true }
            : {}),
        } as BridgePromptContentBlock),
  };
}

export function mediaBlockParseError(
  code: 'not-object' | 'invalid-shape' | 'svg',
  entryLabel: string,
): string {
  if (code === 'not-object') {
    return `each ${entryLabel} must be a media content block`;
  }
  if (code === 'svg') {
    return 'SVG images are not supported';
  }
  return `each ${entryLabel} must be an inline content block or carry \`attachmentId\`, \`size\`, and \`mimeType\``;
}
