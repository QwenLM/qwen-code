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
const mergeOrderNote = /^[*_\s]*(?:stacked\s+[—–-]\s+)?merge order:\s*/i;
const reference =
  /^(?:([\w.-]+\/[\w.-]+)?#|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/)([1-9]\d*)$/i;

function stripLeadingEmphasis(text: string): {
  line: string;
  marker?: string;
} {
  const match = /^([*_]+)/.exec(text);
  if (!match) return { line: text };
  const rest = text.slice(match[0].length).trimStart();
  if (!/^(?:draft,|depends\b|stacked\b|merge\s+order:|order:)/i.test(rest))
    return { line: text };
  return { line: rest, marker: match[1][0] };
}

function stripClosingEmphasis(
  text: string,
  marker: string | undefined,
): string {
  if (!marker) return text;
  let end = text.length;
  while (end > 0 && text[end - 1] === marker) end -= 1;
  return text.slice(0, end).trim();
}

function stripTrailingOrderMarkup(text: string): string {
  let end = text.length;
  while (end > 0) {
    const char = text[end - 1];
    if (char !== '.' && char !== '_' && char !== '*') break;
    end -= 1;
  }
  return text.slice(0, end).trim();
}

function splitSentences(text: string): string[] {
  const result: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '.') continue;
    let end = index + 1;
    while (end < text.length && (text[end] === '*' || text[end] === '_'))
      end += 1;
    if (end === text.length) {
      result.push(text.slice(start, index), '');
      start = end;
      break;
    }
    if (!/\s/.test(text[end] ?? '')) continue;
    result.push(text.slice(start, index));
    while (end < text.length && /\s/.test(text[end] ?? '')) end += 1;
    start = end;
    index = end - 1;
  }
  if (start < text.length || result.length === 0)
    result.push(text.slice(start));
  return result;
}

function orderClauseText(text: string): string | undefined {
  const chain = mergeOrderNote.exec(text);
  if (chain) return text.slice(chain[0].length).trim();
  const matcher = /order:/gi;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(text)) !== null) {
    let end = match.index;
    while (end > 0) {
      const char = text[end - 1];
      if (char === '*' || char === '_' || /\s/.test(char ?? '')) {
        end -= 1;
        continue;
      }
      break;
    }
    const previous = end > 0 ? text[end - 1] : '';
    if (!previous || /[.!?;,:]/.test(previous)) {
      return text.slice(match.index + match[0].length).trim();
    }
  }
  return undefined;
}

function firstOrderTarget(text: string): string | undefined {
  const clause = orderClauseText(text);
  if (clause === undefined) return undefined;
  const [target] = splitSentences(clause);
  return stripTrailingOrderMarkup(target.trim());
}
const excludedInlineTypes = new Set([
  'inlineCode',
  'link',
  'linkReference',
  'image',
  'imageReference',
  'html',
]);

function collectExcludedInlineRanges(
  node: unknown,
  ranges: Array<[number, number]>,
): void {
  if (!node || typeof node !== 'object') return;
  const value = node as {
    type?: unknown;
    position?: { start?: { line?: unknown }; end?: { line?: unknown } };
    children?: readonly unknown[];
  };
  if (
    typeof value.type === 'string' &&
    excludedInlineTypes.has(value.type) &&
    typeof value.position?.start?.line === 'number' &&
    typeof value.position?.end?.line === 'number' &&
    value.position.start.line < value.position.end.line
  )
    ranges.push([value.position.start.line, value.position.end.line]);
  if (Array.isArray(value.children)) {
    for (const child of value.children)
      collectExcludedInlineRanges(child, ranges);
  }
}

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
  let orderConstraint: number | undefined;
  for (const block of blocks) {
    if (block.type !== 'paragraph' || !block.position) continue;
    const excludedRanges: Array<[number, number]> = [];
    for (const child of block.children)
      collectExcludedInlineRanges(child, excludedRanges);
    excludedRanges.sort((left, right) => left[0] - right[0]);
    let rangeIndex = 0;
    let excludedThrough = -Infinity;
    const { start, end } = block.position;
    const lines = body.slice(start.offset, end.offset).split(/\r\n?|\n/);
    for (const [index, raw] of lines.entries()) {
      const row = start.line + index;
      while (
        rangeIndex < excludedRanges.length &&
        (excludedRanges[rangeIndex]?.[0] ?? Infinity) < row
      ) {
        excludedThrough = Math.max(
          excludedThrough,
          excludedRanges[rangeIndex]?.[1] ?? -Infinity,
        );
        rangeIndex += 1;
      }
      if (row <= excludedThrough) continue;
      let line = raw.trim();
      if (index < lines.length - 1 && line.endsWith('\\'))
        line = line.slice(0, -1).trim();
      const emphasized = stripLeadingEmphasis(line);
      line = emphasized.line;
      const order = mergeOrder.exec(line);
      const prefix = order ?? declaration.exec(line);
      if (!prefix) {
        const clause = orderClauseText(line);
        if (clause !== undefined) {
          const [target, ...notes] = splitSentences(clause);
          if (notes.some((note) => /(?:depends\s+on|stacked\s+on)/i.test(note)))
            return undefined;
          const predecessor = directParent(
            stripTrailingOrderMarkup(target.trim()),
            true,
            baseRepository,
            childNumber,
          );
          if (predecessor === undefined) return undefined;
          for (const note of notes) {
            const noteTarget = firstOrderTarget(note);
            if (noteTarget === undefined) {
              if (mergeOrderNote.test(note)) return undefined;
              continue;
            }
            if (
              directParent(noteTarget, true, baseRepository, childNumber) !==
              predecessor
            )
              return undefined;
          }
          if (
            (candidate !== undefined && candidate !== predecessor) ||
            (orderConstraint !== undefined && orderConstraint !== predecessor)
          )
            return undefined;
          orderConstraint = predecessor;
        }
        continue;
      }
      const [rawTarget, ...notes] = splitSentences(
        line.slice(prefix[0].length),
      );
      const target = stripClosingEmphasis(rawTarget.trim(), emphasized.marker);
      if (notes.some((note) => /(?:depends\s+on|stacked\s+on)/i.test(note)))
        return undefined;
      const predecessor = directParent(
        target,
        !!order,
        baseRepository,
        childNumber,
      );
      if (
        predecessor === undefined ||
        (candidate !== undefined && candidate !== predecessor) ||
        (orderConstraint !== undefined && orderConstraint !== predecessor)
      )
        return undefined;
      for (const note of notes) {
        const noteTarget = firstOrderTarget(note);
        if (noteTarget === undefined) {
          if (mergeOrderNote.test(note)) return undefined;
          continue;
        }
        if (
          directParent(noteTarget, true, baseRepository, childNumber) !==
          predecessor
        )
          return undefined;
      }
      candidate = predecessor;
    }
  }
  if (
    candidate !== undefined &&
    orderConstraint !== undefined &&
    candidate !== orderConstraint
  )
    return undefined;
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
