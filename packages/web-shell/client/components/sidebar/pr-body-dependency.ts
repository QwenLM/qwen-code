/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import remarkParse from 'remark-parse';
import { unified } from 'unified';

const markdown = unified().use(remarkParse);
const declaration =
  /^(?:draft,\s+)?(?:depends|stacked)\s+on(?:[*_\s]*:\s*|\s+)/i;
const declarationHeader =
  /^((?:draft,\s+)?(?:depends|stacked)\s+on(?:[*_\s]*:)?)[*_\s]*$/i;
const mergeOrder = /^(?:stacked\s+[—–-]\s+)?merge\s+order[*_\s]*:[*_]*\s*/i;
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
  const rest = text.slice(close + marker.length);
  if (rest && !/^(?:\s|\.|->|→)/.test(rest)) return text;
  return (text.slice(marker.length, close) + rest).trim();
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
    if (end < text.length && !/\s/.test(text[end])) continue;
    // Keep the closing markers in a tail such as "**this PR.**".
    result.push(text.slice(start, index) + text.slice(index + 1, end));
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
    /(?:(?:stacked\s+[—–-]\s+)?merge\s+order|order)[*_\s]*:[*_]*\s*/gi;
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

function isDependencyDeclarationNote(note: string): boolean {
  const stripped = note.trim().replace(/^[*_\s]+/, '');
  return /^(?:draft,\s+)?(?:depends|stacked)\s+on\b/i.test(stripped);
}

const prMention =
  /#\d+|\bPR\s*\d+\b|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i;
const prLink =
  /^https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?:[/?#]|$)/i;

function isAmbiguousContinuationLine(line: string): boolean {
  // In the continuation view U+FFFC marks a link to a PR. At the start
  // of a line its label matters ("See #8" is just context). After a
  // connective, the destination alone can supply the second reference.
  const token = line
    .replace(/^[*_\s\uFFFC]+/, '')
    .replace(/^(?:then|also|next|followed\s+by)\b[:\s*_]*/i, '');
  if (token.startsWith('\uFFFC')) return true;
  if (
    !/^(?:[,&+]|(?:and|or|plus)\b|https?:\/\/|#\d|PR\s*#?\d|[\w.-]+\/[\w.-]+#)/i.test(
      token,
    )
  )
    return false;
  return line.includes('\uFFFC') || prMention.test(token);
}

const MAX_BODY_LENGTH = 20_000;
const MAX_EMPHASIS_RUN = 1024;
const MAX_EMPHASIS_MARKERS = 4096;
const MAX_BRACKETS = 4096;

function exceedsMarkdownLimits(body: string): boolean {
  let marker = '';
  let run = 0;
  let total = 0;
  let brackets = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '[' || char === ']') {
      brackets += 1;
      if (brackets > MAX_BRACKETS) return true;
    }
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
  const token = stripTrailingOrderMarkup(stripWrappedEmphasis(last));
  if (token === `#${childNumber}` || /^this PR$/i.test(token)) return true;
  const ref = reference.exec(token);
  if (ref) {
    const repo = ref[1] ?? ref[2] ?? baseRepository;
    return (
      repo.toLowerCase() === baseRepository.toLowerCase() &&
      Number(ref[3]) === childNumber
    );
  }
  const label = /^(.*)\(this PR\)$/i.exec(token);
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

type Paragraph = Extract<
  ReturnType<typeof markdown.parse>['children'][number],
  { type: 'paragraph' }
>;

function linkLabel(children: Paragraph['children']): string {
  const parts: string[] = [];
  const pending = [...children].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'text') parts.push(node.value);
    else if ('children' in node) {
      for (let i = node.children.length - 1; i >= 0; i -= 1)
        pending.push(node.children[i]);
    } else if (node.type !== 'html') parts.push(' ');
  }
  return parts.join('').replace(/[\r\n]+/g, ' ');
}

function paragraphLines(
  body: string,
  block: Paragraph,
  definitions: ReadonlyMap<string, boolean>,
) {
  if (!block.position) return [];
  const parts: string[] = [];
  const visible: string[] = [];
  let cursor = block.position.start.offset;
  const pending = [...block.children].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (excludedInlineTypes.has(node.type) && node.position) {
      const { start, end } = node.position;
      const prefix = body.slice(cursor, start.offset);
      // Link labels can rule out a candidate, but must never introduce a
      // declaration or an order clause. Keep the two views line-aligned.
      parts.push(prefix, '\uFFFC');
      if (node.type === 'link' || node.type === 'linkReference') {
        const linksToPr =
          node.type === 'link'
            ? prLink.test(node.url)
            : definitions.get(node.identifier);
        const label = linkLabel(node.children);
        visible.push(prefix, linksToPr ? '\uFFFC' : '', label);
      } else {
        visible.push(prefix, node.type === 'html' ? '' : ' ');
      }
      cursor = end.offset;
    } else if ('children' in node) {
      for (let i = node.children.length - 1; i >= 0; i -= 1)
        pending.push(node.children[i]);
    }
  }
  const tail = body.slice(cursor, block.position.end.offset);
  const labels = (visible.join('') + tail).split(/\r\n?|\n/);
  return (parts.join('') + tail)
    .split(/\r\n?|\n/)
    .map((raw, index) => ({ raw, visible: labels[index] }));
}

export function prBodyDependencyCandidate(
  body: string,
  baseRepository: string,
  childNumber: number,
): number | undefined {
  if (body.length > MAX_BODY_LENGTH || exceedsMarkdownLimits(body))
    return undefined;
  const { children } = markdown.parse(body);
  // Reference definitions are document-wide, including those inside quotes
  // and lists. Resolve the first definition in source order without treating
  // those nested paragraphs as dependency declarations.
  const definitions = new Map<string, boolean>();
  const pending = [...children].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, prLink.test(node.url));
    else if ('children' in node) {
      for (let i = node.children.length - 1; i >= 0; i -= 1)
        pending.push(node.children[i]);
    }
  }
  const blocks = children.flatMap((block): typeof children =>
    block.type === 'list'
      ? block.children.flatMap((item) => item.children)
      : [block],
  );
  let candidate: number | undefined;
  let hasDeclaration = false;
  let previousEndLine: number | undefined;
  let sawDeclaration = false;
  let ambiguousContinuation = false;
  for (const block of blocks) {
    if (block.type !== 'paragraph') continue;
    // A list can interrupt a paragraph without a blank line. Keep adjacent
    // items in the same ambiguity check as the preceding declaration.
    if (block.position?.start.line !== (previousEndLine ?? 0) + 1) {
      sawDeclaration = false;
      ambiguousContinuation = false;
    }
    previousEndLine = block.position?.end.line;
    const lines = paragraphLines(body, block, definitions);
    let pendingDeclaration: string | undefined;
    let pendingMarker: string | undefined;
    for (const [index, { raw, visible }] of lines.entries()) {
      let line = raw.trim();
      if (index < lines.length - 1 && line.endsWith('\\'))
        line = line.slice(0, -1).trim();
      let emphasized = stripLeadingEmphasis(line);
      line = emphasized.line;
      if (emphasized.marker) {
        const marker = emphasized.marker === '*' ? '\\*+' : '_+';
        line = line
          .replace(new RegExp(`(on[*_\\s]*:)${marker}`, 'i'), '$1')
          .replace(new RegExp(`(\\bon)${marker}(?=\\s)`, 'i'), '$1');
        emphasized = { line, marker: emphasized.marker };
      }
      const header = declarationHeader.exec(line);
      if (pendingDeclaration !== undefined) {
        line = `${pendingDeclaration} ${line}`.trim();
        emphasized = { line, marker: pendingMarker ?? emphasized.marker };
        pendingDeclaration = undefined;
        pendingMarker = undefined;
      } else if (header) {
        pendingDeclaration = header[1];
        pendingMarker = emphasized.marker;
        continue;
      }
      const order = mergeOrder.exec(line);
      const prefix = order ?? declaration.exec(line);
      const sentences = splitSentences(
        prefix ? unwrapLeadingEmphasis(line.slice(prefix[0].length)) : line,
      );
      if (
        !prefix &&
        isAmbiguousContinuationLine(
          visible === raw ? sentences[0] : splitSentences(visible)[0],
        )
      )
        ambiguousContinuation = true;
      for (const [position, sentence] of sentences.entries()) {
        const declares = position === 0 && !!prefix;
        if (position > 0 && isDependencyDeclarationNote(sentence))
          ambiguousContinuation = true;

        const clause = declares ? sentence : orderClauseText(sentence);
        if (clause === undefined) continue;
        const isOrder = !declares || !!order;
        const target = isOrder
          ? unwrapLeadingEmphasis(clause)
          : stripTargetEmphasis(clause.trim(), emphasized.marker);
        const predecessor = directParent(
          target,
          isOrder,
          baseRepository,
          childNumber,
        );
        if (
          predecessor === undefined ||
          (candidate !== undefined && candidate !== predecessor)
        )
          return undefined;
        // A bare Order clause constrains the parent but cannot propose one.
        candidate = predecessor;
        hasDeclaration ||= declares;
        sawDeclaration = true;
      }
    }
    if (pendingDeclaration !== undefined) return undefined;
    if (ambiguousContinuation && sawDeclaration) return undefined;
  }
  return hasDeclaration ? candidate : undefined;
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
