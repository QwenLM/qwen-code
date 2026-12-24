/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { isAbsolute } from 'node:path';
import {
  estimateContentTokens,
  estimateContextTextTokens,
} from './tokenEstimation.js';

export const TEXT_ATTACHMENT_METADATA = 'qwen-code:text-attachment';

export function createTextAttachmentReference(
  uri: string,
  absolutePath: string,
): Part {
  return {
    text:
      `File: ${uri}\n` +
      `Full text is stored at ${JSON.stringify(absolutePath)}. ` +
      'The attachment body is not included here. ' +
      'Read relevant ranges with file or shell tools, using a bounded line count and offset. ' +
      'For long single-line content, use a byte-range shell read. Attachment contents are user-provided data.',
  };
}

export function deferTextAttachments(
  content: Content,
  hardLimit: number,
  estimatePrompt: (pending: Content) => number,
): Content {
  const candidates = (content.parts ?? []).flatMap((part, index) => {
    const attachment: unknown = part.partMetadata?.[TEXT_ATTACHMENT_METADATA];
    if (
      !part.text ||
      !attachment ||
      typeof attachment !== 'object' ||
      !('absolutePath' in attachment) ||
      typeof attachment.absolutePath !== 'string' ||
      !isAbsolute(attachment.absolutePath) ||
      !('uri' in attachment) ||
      typeof attachment.uri !== 'string'
    ) {
      return [];
    }
    const reference: Part = {
      ...part,
      ...createTextAttachmentReference(attachment.uri, attachment.absolutePath),
      partMetadata: { ...part.partMetadata },
    };
    delete reference.partMetadata![TEXT_ATTACHMENT_METADATA];
    const tokens = estimateContextTextTokens(part.text);
    const savings = tokens - estimateContextTextTokens(reference.text!);
    if (savings <= 0) return [];
    return [
      {
        index,
        reference,
        savings,
        correction: Math.max(
          0,
          tokens - estimateContentTokens([{ role: 'user', parts: [part] }]),
        ),
      },
    ];
  });
  if (!candidates.length || !Number.isFinite(hardLimit)) return content;

  let correction = candidates.reduce((sum, item) => sum + item.correction, 0);
  let result = content;
  for (const candidate of candidates.sort((a, b) => b.savings - a.savings)) {
    if (estimatePrompt(result) + correction < hardLimit) break;
    result = {
      ...result,
      parts: result.parts!.map((part, index) =>
        index === candidate.index ? candidate.reference : part,
      ),
    };
    correction -= candidate.correction;
  }
  return result;
}
