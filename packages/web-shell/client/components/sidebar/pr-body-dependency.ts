/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import remarkParse from 'remark-parse';
import { unified } from 'unified';

const markdown = unified().use(remarkParse);
const declaration = /^(?:depends|stacked)[ \t]+on(?:[ \t]*:[ \t]*|[ \t]+)/i;
const reference =
  /^(?:([\w.-]+\/[\w.-]+)?#|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/)([1-9]\d*)$/i;

export function prBodyDependencyCandidate(
  body: string,
  baseRepository: string,
  childNumber: number,
): number | undefined {
  const { children } = markdown.parse(body);
  const blocks = children.flatMap((block): typeof children =>
    block.type === 'list'
      ? block.children.flatMap((item) => item.children)
      : [block],
  );
  let candidate: number | undefined;
  for (const block of blocks) {
    if (block.type !== 'paragraph' || !block.position) continue;
    const { start, end } = block.position;
    const lines = body.slice(start.offset, end.offset).split(/\r\n?|\n/);
    for (const [index, raw] of lines.entries()) {
      const line = raw.trim();
      const prefix = declaration.exec(line);
      if (!prefix) continue;
      // A soft break can fall inside a multiline code span or link label.
      const row = start.line + index;
      if (
        block.children.some(
          ({ type, position }) =>
            type !== 'text' &&
            position &&
            position.start.line < row &&
            row <= position.end.line,
        )
      )
        continue;
      const match = reference.exec(line.slice(prefix[0].length));
      if (!match) return undefined;
      const repo = match[1] ?? match[2] ?? baseRepository;
      const number = Number(match[3]);
      if (
        repo.toLowerCase() !== baseRepository.toLowerCase() ||
        !Number.isSafeInteger(number) ||
        number === childNumber ||
        (candidate !== undefined && candidate !== number)
      )
        return undefined;
      candidate = number;
    }
  }
  return candidate;
}
