/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import remarkParse from 'remark-parse';
import { unified } from 'unified';

const markdown = unified().use(remarkParse);
const declaration = /^(?:draft,\s+)?(?:depends|stacked)\s+on(?:\s*:\s*|\s+)/i;
const mergeOrder = /^(?:stacked\s+[—–-]\s+)?merge order:\s*/i;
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
      const line = raw.trim().replace(/^\*\*(.+?)\*\*(?=\s|$)/, '$1');
      const order = mergeOrder.exec(line);
      const prefix = order ?? declaration.exec(line);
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
      const [target, ...notes] = line
        .slice(prefix[0].length)
        .split(/\.(?:\s+|$)/);
      if (
        notes.some((note) =>
          /(?:depends\s+on|stacked\s+on|merge order:)/i.test(note),
        )
      )
        return undefined;
      const predecessor = directParent(
        target,
        !!order,
        baseRepository,
        childNumber,
      );
      if (
        predecessor === undefined ||
        (candidate !== undefined && candidate !== predecessor)
      )
        return undefined;
      for (const note of notes) {
        if (
          /^order:/i.test(note) &&
          directParent(note.slice(6), true, baseRepository, childNumber) !==
            predecessor
        )
          return undefined;
      }
      candidate = predecessor;
    }
  }
  return candidate;
}

function directParent(
  target: string,
  order: boolean,
  baseRepository: string,
  childNumber: number,
): number | undefined {
  const refs = order
    ? target.split(/→|->/).map((part) => part.trim())
    : [target];
  if (order) {
    const last = refs.pop();
    if (
      !refs.length ||
      !last ||
      (last !== `#${childNumber}` &&
        !/^(?:this PR|[\w.-]+ \(this PR\))$/i.test(last))
    )
      return undefined;
  }
  const seen = new Set([childNumber]);
  let predecessor: number | undefined;
  for (const ref of refs) {
    const match = reference.exec(ref);
    if (!match) return undefined;
    const repo = match[1] ?? match[2] ?? baseRepository;
    const number = Number(match[3]);
    if (
      repo.toLowerCase() !== baseRepository.toLowerCase() ||
      !Number.isSafeInteger(number) ||
      seen.has(number)
    )
      return undefined;
    seen.add(number);
    predecessor = number;
  }
  return predecessor;
}
