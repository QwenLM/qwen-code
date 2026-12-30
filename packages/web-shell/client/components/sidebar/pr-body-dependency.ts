/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import remarkParse from 'remark-parse';
import { unified } from 'unified';

const markdown = unified().use(remarkParse);
const declaration =
  /^(?:draft,\s+)?(?:depends|stacked)\s+on\s*(?:[*_]*\s*:\s*|\s+)/i;
const declarationHeader =
  /^(?:draft,\s+)?(?:depends|stacked)\s+on\s*(?:[*_]*\s*:\s*)?[*_\s]*$/i;
const mergeOrder = /^(?:stacked\s+[—–-]\s+)?merge\s+order[*_\s]*:[*_\s]*/i;
const mergeOrderNote =
  /^[*_\s]*(?:stacked\s+[—–-]\s+)?merge\s+order[*_\s]*:[*_\s]*/i;
const reference =
  /^(?:([\w.-]+\/[\w.-]+)?#|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/)([1-9]\d*)$/i;

function stripLeadingEmphasis(text: string): {
  line: string;
  marker?: string;
} {
  const match = /^([*_]+)/.exec(text);
  if (!match) return { line: text };
  const rest = text.slice(match[0].length).trimStart();
  if (
    !/^(?:draft,|depends\b|stacked\b|merge\s+order[*_\s]*:|order[*_\s]*:)/i.test(
      rest,
    )
  )
    return { line: text };
  return { line: rest, marker: match[1][0] };
}

function stripWrappedEmphasis(text: string): string {
  let result = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const marker of ['**', '__', '*', '_']) {
      if (
        result.length > marker.length * 2 &&
        result.startsWith(marker) &&
        result.endsWith(marker)
      ) {
        result = result.slice(marker.length, -marker.length).trim();
        changed = true;
        break;
      }
    }
  }
  return result;
}

function unwrapLeadingEmphasis(text: string): string {
  const leading = /^(\*+|_+)/.exec(text);
  if (!leading) return text;
  const marker = leading[1].length >= 2 ? leading[1].slice(0, 2) : leading[1];
  const close = text.indexOf(marker, marker.length);
  if (close < 0) return text;
  return (
    text.slice(marker.length, close) + text.slice(close + marker.length)
  ).trim();
}

function stripTargetEmphasis(text: string, marker: string | undefined): string {
  let target = stripWrappedEmphasis(text);
  target = stripClosingEmphasis(target, marker);
  return target.trim();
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
  const matcher =
    /(?:(?:stacked\s+[—–-]\s+)?merge\s+order|order)[*_\s]*:[*_\s]*/gi;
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
  const [target] = splitSentences(unwrapLeadingEmphasis(clause));
  return stripTrailingOrderMarkup(
    stripTargetEmphasis(target.trim(), undefined),
  );
}

function isDependencyDeclarationNote(note: string): boolean {
  const stripped = note.trim().replace(/^[*_\s]+/, '');
  return /^(?:draft,\s+)?(?:depends|stacked)\s+on\b/i.test(stripped);
}

function isAmbiguousContinuationLine(line: string): boolean {
  const token = line.replace(/^[*_\s]+/, '');
  if (
    !/^(?:[,&+]|(?:and|or|plus)\b|https?:\/\/|#\d|[\w.-]+\/[\w.-]+#)/i.test(
      token,
    )
  )
    return false;
  return /(?:#\d|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|\b[\w.-]+\/[\w.-]+#\d)/i.test(
    token,
  );
}

const MAX_BODY_LENGTH = 20_000;
const MAX_EMPHASIS_RUN = 1024;
const MAX_EMPHASIS_MARKERS = 4096;

function hasPathologicalEmphasisRun(body: string): boolean {
  let marker = '';
  let run = 0;
  let total = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char !== '*' && char !== '_') {
      marker = '';
      run = 0;
      continue;
    }
    total += 1;
    if (total > MAX_EMPHASIS_MARKERS) return true;
    if (char === marker) run += 1;
    else {
      marker = char;
      run = 1;
    }
    if (run > MAX_EMPHASIS_RUN) return true;
  }
  return false;
}

function isOrderChildTail(
  last: string,
  baseRepository: string,
  childNumber: number,
): boolean {
  const token = stripTargetEmphasis(last, undefined);
  if (token === `#${childNumber}` || /^this PR$/i.test(token)) return true;
  const ref = reference.exec(token);
  if (ref) {
    const repo = ref[1] ?? ref[2] ?? baseRepository;
    return (
      repo.toLowerCase() === baseRepository.toLowerCase() &&
      Number(ref[3]) === childNumber
    );
  }
  const label = /^(.*?)\s*\(this PR\)$/i.exec(token);
  if (!label) return false;
  const name = label[1].trim();
  if (!name) return false;
  const numeric = /^(?:#\s*|PR\s*#?\s*)?(\d+)$/i.exec(name);
  if (numeric) return Number(numeric[1]) === childNumber;
  return /^[\w.-]+$/.test(name);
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
  const pending: unknown[] = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== 'object') continue;
    const value = current as {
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
      for (const child of value.children) pending.push(child);
    }
  }
}

export function prBodyDependencyCandidate(
  body: string,
  baseRepository: string,
  childNumber: number,
): number | undefined {
  if (body.length > MAX_BODY_LENGTH || hasPathologicalEmphasisRun(body))
    return undefined;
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
    let pendingDeclaration: string | undefined;
    let pendingMarker: string | undefined;
    let blockSawDeclaration = false;
    let blockAmbiguousContinuation = false;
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
      let emphasized = stripLeadingEmphasis(line);
      line = emphasized.line;
      if (emphasized.marker) {
        const marker = emphasized.marker === '*' ? '\\*+' : '_+';
        line = line
          .replace(new RegExp(`(on\\s*[*_]*\\s*:)${marker}`, 'i'), '$1')
          .replace(new RegExp(`(\\bon)${marker}(?=\\s)`, 'i'), '$1');
        emphasized = { line, marker: emphasized.marker };
      }
      if (pendingDeclaration !== undefined) {
        line = `${pendingDeclaration} ${line}`.trim();
        emphasized = { line, marker: pendingMarker ?? emphasized.marker };
        pendingDeclaration = undefined;
        pendingMarker = undefined;
      } else if (declarationHeader.test(line)) {
        pendingDeclaration = line.replace(/[*_\s]+$/, '').trim();
        pendingMarker = emphasized.marker;
        continue;
      }
      const order = mergeOrder.exec(line);
      const prefix = order ?? declaration.exec(line);
      if (!prefix) {
        const clause = orderClauseText(line);
        if (clause !== undefined) {
          const [target, ...notes] = splitSentences(
            unwrapLeadingEmphasis(clause),
          );
          if (notes.some(isDependencyDeclarationNote)) return undefined;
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
          blockSawDeclaration = true;
          continue;
        }
        if (isAmbiguousContinuationLine(line))
          blockAmbiguousContinuation = true;
        continue;
      }
      const [rawTarget, ...notes] = splitSentences(
        unwrapLeadingEmphasis(line.slice(prefix[0].length)),
      );
      const target = stripTargetEmphasis(rawTarget.trim(), emphasized.marker);
      if (notes.some(isDependencyDeclarationNote)) return undefined;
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
      blockSawDeclaration = true;
    }
    if (pendingDeclaration !== undefined) return undefined;
    if (blockAmbiguousContinuation && blockSawDeclaration) return undefined;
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
      !isOrderChildTail(last, baseRepository, childNumber)
    )
      return undefined;
  }
  const seen = new Set([childNumber]);
  let predecessor: number | undefined;
  for (const ref of refs) {
    const match = reference.exec(stripTargetEmphasis(ref, undefined));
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
