/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { markTypedPrompt } from '@qwen-code/qwen-code-core/utils/typed-prompt.js';
import { parseExtensionRef } from '../../utils/extension-mention.js';
import { parseMcpServerRef } from '../../utils/mcp-server-mention.js';

const AT_TOKEN_RE = /@([^\s,;!?()[\]{}]+)/g;

export function collectExtensionMentionRefs(
  text: string,
  mentions: Map<string, string>,
): void {
  for (const match of text.matchAll(AT_TOKEN_RE)) {
    const pathName = match[1];
    if (!pathName) continue;
    const ref = parseExtensionRef(pathName);
    if (ref) {
      mentions.set(ref.name.toLowerCase(), ref.name);
    }
  }
}

export function collectMcpServerMentionRefs(
  text: string,
  mentions: Map<string, string>,
): void {
  for (const match of text.matchAll(AT_TOKEN_RE)) {
    const pathName = match[1];
    if (!pathName) continue;
    const ref = parseMcpServerRef(pathName);
    if (ref) {
      mentions.set(ref.name.toLowerCase(), ref.name);
    }
  }
}

/**
 * The text blocks of a request, apart from the pointers built for resources
 * and files. When a person wrote them they are marked, so a compaction that
 * has to cut the turn down keeps their words; every other caller leaves them
 * unmarked (#9455).
 */
export interface TypedTextTracker {
  /** A text part for one of the request's text blocks. */
  text(text: string): Part;
  /** `parts`, with the text blocks among them that hold text marked. */
  mark(parts: Part[]): Part[];
  /**
   * The instruction part. It carries the person's text blocks and the
   * pointers to what they attached, so it is marked when a text block holds
   * text; the attached content itself follows unmarked.
   */
  prompt(text: string): Part;
}

/** A tracker that marks only when `markTyped`: a person wrote the blocks. */
export function trackTypedText(
  markTyped: boolean | undefined,
): TypedTextTracker {
  const typedTextParts = new Set<Part>();
  return {
    text(text) {
      const part: Part = { text };
      typedTextParts.add(part);
      return part;
    },
    mark(parts) {
      return markTyped
        ? parts.map((part) =>
            typedTextParts.has(part) && part.text?.trim()
              ? markTypedPrompt(part)
              : part,
          )
        : parts;
    },
    prompt(text) {
      const hasTypedText = [...typedTextParts].some((part) =>
        part.text?.trim(),
      );
      return markTyped && hasTypedText ? markTypedPrompt({ text }) : { text };
    },
  };
}
