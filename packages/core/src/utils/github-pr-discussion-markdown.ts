/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Lexer, type Token, type Tokens } from 'marked';

export interface LeadingHeaderScan {
  markers: string[];
  bodyAfterHeader: string;
}

export interface HtmlCommentSpan {
  start: number;
  end: number;
  content: string;
}

export interface MarkdownStructureAnalysis {
  masked: string;
  commentSpans: HtmlCommentSpan[];
}

export interface DetailsBlock {
  summary: string;
  body: string;
}

export interface MarkdownHeading {
  line: number;
  endLine: number;
  level: number;
  title: string;
}

export function normalizeNewlines(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n');
}

const UNSAFE_CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;

export function stripUnsafeControlChars(raw: string): string {
  return raw.replace(UNSAFE_CONTROL_CHARS_RE, (ch) =>
    ch === '\n' || ch === '\t' ? ch : '',
  );
}

export function indentColumns(line: string): number {
  let cols = 0;
  for (const ch of line) {
    if (ch === ' ') cols += 1;
    else if (ch === '\t') cols += 4 - (cols % 4);
    else break;
  }
  return cols;
}

export function sanitizeMarkdown(raw: string): string {
  const normalized = stripUnsafeControlChars(normalizeNewlines(raw))
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd();
  if (!normalized) return '';
  const firstNewline = normalized.indexOf('\n');
  const firstLine =
    firstNewline === -1 ? normalized : normalized.slice(0, firstNewline);
  return indentColumns(firstLine) >= 4 ? normalized : normalized.trimStart();
}

function buildLineLookup(raw: string): {
  lines: string[];
  lineStarts: number[];
  lineOf: (offset: number) => number;
} {
  const lines = raw.split('\n');
  const lineStarts: number[] = [];
  let off = 0;
  for (const line of lines) {
    lineStarts.push(off);
    off += line.length + 1;
  }
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  return { lines, lineStarts, lineOf };
}

/**
 * Scans ONLY a contiguous leading HTML comment block starting at line 1 of the
 * comment body (ignoring blank lines and up to three leading spaces per
 * CommonMark, never crossing prose, code fences, or four-space/tab indented
 * code blocks). Returns the trimmed content of each marker comment and the
 * remainder of the body after the header.
 */
export function scanLeadingHtmlCommentHeader(body: string): LeadingHeaderScan {
  const normalized = normalizeNewlines(body);
  const markers: string[] = [];
  let pos = 0;
  const len = normalized.length;

  while (pos < len) {
    let lineStart = pos;
    let leadingCols = 0;
    while (pos < len) {
      const ch = normalized[pos]!;
      if (ch === '\n') {
        pos += 1;
        lineStart = pos;
        leadingCols = 0;
        continue;
      }
      if (ch === ' ') {
        leadingCols += 1;
        pos += 1;
        continue;
      }
      if (ch === '\t') {
        leadingCols += 4 - (leadingCols % 4);
        pos += 1;
        continue;
      }
      break;
    }
    if (leadingCols >= 4 || !normalized.startsWith('<!--', pos)) {
      if (lineStart !== pos && normalized.startsWith('<!--', pos)) {
        pos = lineStart;
        break;
      }
      if (!normalized.startsWith('<!--', pos)) {
        break;
      }
    }
    const closeIdx = normalized.indexOf('-->', pos + 4);
    if (closeIdx === -1) {
      break;
    }
    markers.push(normalized.slice(pos + 4, closeIdx).trim());
    pos = closeIdx + 3;
  }

  return {
    markers,
    bodyAfterHeader: normalized.slice(pos),
  };
}

function listItemContentIndent(line: string): number | null {
  const match = /^([ \t]*)([-*+]|\d+[.)])([ \t]+|$)(.*)$/.exec(line);
  if (!match) return null;
  const [, lead, marker, gap, rest] = match;
  const leadCols = indentColumns(lead!);
  if (!gap) {
    return leadCols + marker!.length + 1;
  }
  const gapCols = [...gap].reduce(
    (cols, ch) =>
      cols + (ch === '\t' ? 4 - ((leadCols + marker!.length + cols) % 4) : 1),
    0,
  );
  const spacing = gapCols > 4 || rest!.trim() === '' ? 1 : gapCols;
  return leadCols + marker!.length + spacing;
}

interface ListItemLineInfo {
  innerStart: number;
  innerEnd: number;
  origStartInItem: number;
  origIndent: number;
  isBlank: boolean;
}

interface ListItemFrame {
  contentIndent: number;
  lines: ListItemLineInfo[];
  outerSrc: string;
  outerOffset: (idx: number) => number;
  itemStartInOuter: number;
  itemEndInOuter: number;
  parentFrame: ListItemFrame | null;
}

function blankOrigRange(
  raw: string,
  blank: Uint8Array,
  start: number,
  end: number,
): void {
  const lo = Math.max(0, start);
  const hi = Math.min(raw.length, end);
  for (let i = lo; i < hi; i += 1) {
    if (raw.charCodeAt(i) !== 10) {
      blank[i] = 1;
    }
  }
}

function blankMappedSpan(
  raw: string,
  blank: Uint8Array,
  origOffset: (idx: number) => number,
  start: number,
  end: number,
): void {
  for (let i = start; i < end; i += 1) {
    const orig = origOffset(i);
    if (orig >= 0 && orig < raw.length && raw.charCodeAt(orig) !== 10) {
      blank[orig] = 1;
    }
  }
}

function appendStrippedLineWithMap(
  line: string,
  startIdx: number,
  limitIdx: number,
  initialCols: number,
  targetCols: number,
  lineOrigStart: number,
  outerOffset: (idx: number) => number,
  innerChars: string[],
  innerMap: number[],
): void {
  let cols = initialCols;
  let idx = startIdx;
  while (idx < limitIdx && cols < targetCols) {
    const ch = line[idx]!;
    if (ch === ' ') {
      cols += 1;
      idx += 1;
    } else if (ch === '\t') {
      const tabW = 4 - (cols % 4);
      if (cols + tabW <= targetCols) {
        cols += tabW;
        idx += 1;
      } else {
        const extraSpaces = cols + tabW - targetCols;
        const orig = outerOffset(lineOrigStart + idx);
        for (let s = 0; s < extraSpaces; s += 1) {
          innerChars.push(' ');
          innerMap.push(orig);
        }
        idx += 1;
        break;
      }
    } else {
      break;
    }
  }
  for (let k = idx; k < line.length; k += 1) {
    innerChars.push(line[k]!);
    innerMap.push(outerOffset(lineOrigStart + k));
  }
}

function stripListItemPrefixWithMap(
  itemRaw: string,
  outerOffset: (idx: number) => number,
  itemStartInOuter: number,
): {
  innerSrc: string;
  innerMap: number[];
  contentIndent: number;
  lines: ListItemLineInfo[];
} {
  const innerChars: string[] = [];
  const innerMap: number[] = [];
  const lines: ListItemLineInfo[] = [];

  const firstNl = itemRaw.indexOf('\n');
  const firstLine = firstNl === -1 ? itemRaw : itemRaw.slice(0, firstNl);
  const contentIndent = listItemContentIndent(firstLine) ?? 0;

  let pos = 0;
  let lineIndex = 0;
  while (pos < itemRaw.length || (pos === 0 && itemRaw.length === 0)) {
    const nl = itemRaw.indexOf('\n', pos);
    const lineEnd = nl === -1 ? itemRaw.length : nl;
    const hasNl = nl !== -1;
    const line = itemRaw.slice(pos, lineEnd);
    const innerStart = innerChars.length;
    const isBlank = line.trim() === '';
    const origIndent = indentColumns(line);

    if (lineIndex === 0) {
      const m = /^([ \t]*)([-*+]|\d+[.)])([ \t]+|$)(.*)$/.exec(line);
      if (m) {
        const [, lead, marker, gap] = m;
        const markerEnd = lead!.length + marker!.length;
        appendStrippedLineWithMap(
          line,
          markerEnd,
          markerEnd + gap!.length,
          indentColumns(lead!) + marker!.length,
          contentIndent,
          itemStartInOuter + pos,
          outerOffset,
          innerChars,
          innerMap,
        );
      } else {
        appendStrippedLineWithMap(
          line,
          0,
          0,
          0,
          0,
          itemStartInOuter + pos,
          outerOffset,
          innerChars,
          innerMap,
        );
      }
    } else if (!isBlank) {
      appendStrippedLineWithMap(
        line,
        0,
        line.length,
        0,
        contentIndent,
        itemStartInOuter + pos,
        outerOffset,
        innerChars,
        innerMap,
      );
    }

    if (hasNl) {
      innerChars.push('\n');
      innerMap.push(outerOffset(itemStartInOuter + lineEnd));
    }

    lines.push({
      innerStart,
      innerEnd: innerChars.length,
      origStartInItem: pos,
      origIndent,
      isBlank,
    });

    if (!hasNl) break;
    pos = nl + 1;
    lineIndex += 1;
  }

  return {
    innerSrc: innerChars.join(''),
    innerMap,
    contentIndent,
    lines,
  };
}

function collectCommentsInHtmlToken(
  raw: string,
  tokRaw: string,
  tokStart: number,
  isBlock: boolean,
  origOffset: (idx: number) => number,
  blank: Uint8Array,
  keepComments: boolean,
  commentSpans: HtmlCommentSpan[],
): void {
  let pos = 0;
  while (pos < tokRaw.length) {
    const open = tokRaw.indexOf('<!--', pos);
    if (open === -1) break;
    const close = tokRaw.indexOf('-->', open + 4);
    if (close !== -1) {
      const end = close + 3;
      const origStart = origOffset(tokStart + open);
      const origEnd = origOffset(tokStart + end - 1) + 1;
      if (origStart >= 0 && origEnd > origStart && origEnd <= raw.length) {
        commentSpans.push({
          start: origStart,
          end: origEnd,
          content: raw.slice(origStart + 4, origEnd - 3).trim(),
        });
      }
      if (!keepComments) {
        blankMappedSpan(
          raw,
          blank,
          origOffset,
          tokStart + open,
          tokStart + end,
        );
      }
      pos = end;
      continue;
    }
    if (isBlock) {
      const lineStart = tokRaw.lastIndexOf('\n', open - 1) + 1;
      if (/^ {0,3}$/.test(tokRaw.slice(lineStart, open)) && !keepComments) {
        blankMappedSpan(
          raw,
          blank,
          origOffset,
          tokStart + open,
          tokStart + tokRaw.length,
        );
      }
    }
    break;
  }
}

function splitTableRowCells(
  rowLine: string,
): Array<{ start: number; end: number }> {
  let start = 0;
  let end = rowLine.length;
  while (start < end && (rowLine[start] === ' ' || rowLine[start] === '\t')) {
    start += 1;
  }
  while (
    end > start &&
    (rowLine[end - 1] === ' ' || rowLine[end - 1] === '\t')
  ) {
    end -= 1;
  }
  if (start < end && rowLine[start] === '|') start += 1;
  if (end > start && rowLine[end - 1] === '|') {
    let slashes = 0;
    for (let i = end - 2; i >= start && rowLine[i] === '\\'; i -= 1) {
      slashes += 1;
    }
    if (slashes % 2 === 0) end -= 1;
  }
  const cells: Array<{ start: number; end: number }> = [];
  let cellStart = start;
  let i = start;
  while (i < end) {
    if (rowLine[i] === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (rowLine[i] === '|') {
      cells.push({ start: cellStart, end: i });
      cellStart = i + 1;
    }
    i += 1;
  }
  cells.push({ start: cellStart, end });
  return cells;
}

function maskTableToken(
  raw: string,
  tableRaw: string,
  tableStart: number,
  origOffset: (idx: number) => number,
  blank: Uint8Array,
  keepComments: boolean,
  maskInlineCode: boolean,
  depth: number,
): void {
  let pos = 0;
  let rowIndex = 0;
  while (pos < tableRaw.length) {
    const nl = tableRaw.indexOf('\n', pos);
    const lineEnd = nl === -1 ? tableRaw.length : nl;
    const rowLine = tableRaw.slice(pos, lineEnd);
    if (rowIndex !== 1 && rowLine.trim().length > 0) {
      for (const cell of splitTableRowCells(rowLine)) {
        const unescaped: string[] = [];
        const cellOrigStarts: number[] = [];
        const cellOrigEnds: number[] = [];
        for (let k = cell.start; k < cell.end; k += 1) {
          if (
            rowLine[k] === '\\' &&
            k + 1 < cell.end &&
            rowLine[k + 1] === '|'
          ) {
            unescaped.push('|');
            cellOrigStarts.push(origOffset(tableStart + pos + k));
            cellOrigEnds.push(origOffset(tableStart + pos + k + 1) + 1);
            k += 1;
          } else {
            unescaped.push(rowLine[k]!);
            const o = origOffset(tableStart + pos + k);
            cellOrigStarts.push(o);
            cellOrigEnds.push(o + 1);
          }
        }
        const cellText = unescaped.join('');
        const inlineTokens = Lexer.lexInline(cellText) as Token[];
        const walkCell = (
          tokens: readonly Token[],
          parentStart: number,
          parentEnd: number,
        ) => {
          let cursor = parentStart;
          for (const tok of tokens) {
            const rawTok = tok.raw ?? '';
            if (!rawTok) continue;
            const found = cellText.indexOf(rawTok, cursor);
            if (found === -1 || found + rawTok.length > parentEnd) continue;
            const tokEnd = found + rawTok.length;
            if (tok.type === 'codespan') {
              if (maskInlineCode) {
                for (let idx = found; idx < tokEnd; idx += 1) {
                  blankOrigRange(
                    raw,
                    blank,
                    cellOrigStarts[idx]!,
                    cellOrigEnds[idx]!,
                  );
                }
              }
            } else if (tok.type === 'html') {
              // Table cell comments are cell content, never trailing body
              // markers, so only mask them when `!keepComments` without
              // registering them in `commentSpans`.
              if (!keepComments) {
                let cpos = 0;
                while (cpos < rawTok.length) {
                  const open = rawTok.indexOf('<!--', cpos);
                  if (open === -1) break;
                  const close = rawTok.indexOf('-->', open + 4);
                  if (close === -1) break;
                  const end = close + 3;
                  for (let idx = found + open; idx < found + end; idx += 1) {
                    blankOrigRange(
                      raw,
                      blank,
                      cellOrigStarts[idx]!,
                      cellOrigEnds[idx]!,
                    );
                  }
                  cpos = end;
                }
              }
            } else {
              const children = (tok as { tokens?: Token[] }).tokens;
              if (
                Array.isArray(children) &&
                children.length > 0 &&
                depth < 32
              ) {
                walkCell(children, found, tokEnd);
              }
            }
            cursor = tokEnd;
          }
        };
        walkCell(inlineTokens, 0, cellText.length);
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
    rowIndex += 1;
  }
}

function maskMarkdownRange(
  raw: string,
  src: string,
  origOffset: (idx: number) => number,
  blank: Uint8Array,
  keepComments: boolean,
  maskInlineCode: boolean,
  commentSpans: HtmlCommentSpan[],
  listFrame: ListItemFrame | null,
  depth: number,
): void {
  if (!src || depth > 32) return;
  const tokens = Lexer.lex(src) as Token[];

  const walk = (
    tokList: readonly Token[],
    parentStart: number,
    parentEnd: number,
    topLevel: boolean,
  ): boolean => {
    let cursor = parentStart;
    for (const tok of tokList) {
      const rawTok = tok.raw ?? '';
      if (!rawTok) continue;
      let start = cursor;
      if (!src.startsWith(rawTok, cursor)) {
        const found = src.indexOf(rawTok, cursor);
        if (found === -1 || found + rawTok.length > parentEnd) continue;
        start = found;
      }
      const end = start + rawTok.length;
      cursor = end;

      if (tok.type === 'code') {
        const codeTok = tok as Tokens.Code;
        // CommonMark forbids lazy continuation of fenced code blocks inside a
        // list item: once a non-blank line dedents below the list item's
        // content column, the fence and list item end and the tail parses in
        // the enclosing container.
        if (topLevel && listFrame && codeTok.codeBlockStyle !== 'indented') {
          let seenOpener = false;
          let exitLine: ListItemLineInfo | null = null;
          for (const lineInfo of listFrame.lines) {
            if (lineInfo.innerEnd <= start) continue;
            if (lineInfo.innerStart >= end) break;
            if (!seenOpener) {
              seenOpener = true;
              continue;
            }
            if (
              !lineInfo.isBlank &&
              lineInfo.origIndent < listFrame.contentIndent
            ) {
              exitLine = lineInfo;
              break;
            }
          }
          if (exitLine) {
            blankMappedSpan(raw, blank, origOffset, start, exitLine.innerStart);
            const tailStartInOuter =
              listFrame.itemStartInOuter + exitLine.origStartInItem;
            const tailSrc = listFrame.outerSrc.slice(
              tailStartInOuter,
              listFrame.itemEndInOuter,
            );
            maskMarkdownRange(
              raw,
              tailSrc,
              (i) => listFrame.outerOffset(tailStartInOuter + i),
              blank,
              keepComments,
              maskInlineCode,
              commentSpans,
              listFrame.parentFrame,
              depth + 1,
            );
            return true;
          }
        }
        blankMappedSpan(raw, blank, origOffset, start, end);
        continue;
      }

      if (tok.type === 'blockquote') {
        blankMappedSpan(raw, blank, origOffset, start, end);
        continue;
      }

      if (tok.type === 'codespan') {
        if (maskInlineCode) {
          blankMappedSpan(raw, blank, origOffset, start, end);
        }
        continue;
      }

      if (tok.type === 'html') {
        const htmlTok = tok as Tokens.HTML;
        collectCommentsInHtmlToken(
          raw,
          rawTok,
          start,
          Boolean(htmlTok.block),
          origOffset,
          blank,
          keepComments,
          commentSpans,
        );
        continue;
      }

      if (tok.type === 'list') {
        const listTok = tok as Tokens.List;
        let itemCursor = start;
        for (const item of listTok.items) {
          const itemRaw = item.raw ?? '';
          if (!itemRaw) continue;
          const itemStart = src.indexOf(itemRaw, itemCursor);
          if (itemStart === -1 || itemStart + itemRaw.length > end) continue;
          const itemEnd = itemStart + itemRaw.length;
          itemCursor = itemEnd;
          const stripped = stripListItemPrefixWithMap(
            itemRaw,
            origOffset,
            itemStart,
          );
          maskMarkdownRange(
            raw,
            stripped.innerSrc,
            (i) => stripped.innerMap[i]!,
            blank,
            keepComments,
            maskInlineCode,
            commentSpans,
            {
              contentIndent: stripped.contentIndent,
              lines: stripped.lines,
              outerSrc: src,
              outerOffset: origOffset,
              itemStartInOuter: itemStart,
              itemEndInOuter: itemEnd,
              parentFrame: listFrame,
            },
            depth + 1,
          );
        }
        continue;
      }

      if (tok.type === 'table') {
        maskTableToken(
          raw,
          rawTok,
          start,
          origOffset,
          blank,
          keepComments,
          maskInlineCode,
          depth + 1,
        );
        continue;
      }

      const children = (tok as { tokens?: Token[] }).tokens;
      if (Array.isArray(children) && children.length > 0) {
        if (walk(children, start, end, false)) {
          return true;
        }
      }
    }
    return false;
  };

  walk(tokens, 0, src.length, true);
}

/**
 * Masks fenced code, indented code, blockquotes, inline code spans and HTML
 * comments to spaces while preserving every UTF-16 offset and newline position,
 * driven directly by marked's CommonMark Lexer token tree so callers can slice
 * original text using masked offsets without hand-rolled Markdown heuristics.
 */
export function analyzeMarkdownStructure(
  raw: string,
  keepComments = false,
  maskInlineCode = true,
): MarkdownStructureAnalysis {
  const blank = new Uint8Array(raw.length);
  const commentSpans: HtmlCommentSpan[] = [];
  maskMarkdownRange(
    raw,
    raw,
    (i) => i,
    blank,
    keepComments,
    maskInlineCode,
    commentSpans,
    null,
    0,
  );
  commentSpans.sort((a, b) => a.start - b.start);
  let masked = '';
  let chunkStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (blank[i] === 1) {
      if (i > chunkStart) masked += raw.slice(chunkStart, i);
      masked += ' ';
      chunkStart = i + 1;
    }
  }
  if (chunkStart < raw.length) {
    masked += raw.slice(chunkStart);
  }
  return { masked, commentSpans };
}

export function maskForStructure(
  raw: string,
  keepComments = false,
  maskInlineCode = true,
): string {
  return analyzeMarkdownStructure(raw, keepComments, maskInlineCode).masked;
}

export function collectNonCodeLines(markdown: string): string[] {
  return maskForStructure(normalizeNewlines(markdown))
    .split('\n')
    .filter((line) => line.trim().length > 0);
}

function isOnlyAsciiWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13) return false;
  }
  return true;
}

/**
 * Walks contiguous HTML comments at the tail of `normalized` using the exact
 * spans emitted by marked outside code/blockquotes and verifying only real
 * whitespace separates them from the end of `normalized`.
 */
export function scanTrailingHtmlCommentSpans(
  normalized: string,
): HtmlCommentSpan[] {
  const { commentSpans } = analyzeMarkdownStructure(normalized, true, true);
  if (commentSpans.length === 0) return [];
  const trailing: HtmlCommentSpan[] = [];
  let boundary = normalized.length;
  for (let i = commentSpans.length - 1; i >= 0; i -= 1) {
    const span = commentSpans[i]!;
    if (span.end > boundary) continue;
    if (!isOnlyAsciiWhitespace(normalized.slice(span.end, boundary))) {
      break;
    }
    trailing.push(span);
    boundary = span.start;
  }
  return trailing;
}

/**
 * Strips contiguous HTML comment markers at the tail of a body (such as
 * attribution-off `<!-- qwen-review critical -->` or
 * `<!-- qwen-review-fixed-ruling -->`). Only real HTML comments emitted by
 * CommonMark outside fenced/indented code, blockquotes, inline code and table
 * cells are considered, and only real trailing whitespace in the original text
 * is trimmed — never blanked code blocks.
 */
export function stripTrailingHtmlComments(body: string): string {
  const normalized = normalizeNewlines(body);
  const spans = scanTrailingHtmlCommentSpans(normalized);
  if (spans.length === 0) {
    return normalized.trimEnd();
  }
  const cut = spans[spans.length - 1]!.start;
  return normalized.slice(0, cut).trimEnd();
}

export function stripBoundaryHtmlComments(body: string): string {
  const { bodyAfterHeader } = scanLeadingHtmlCommentHeader(body);
  return stripTrailingHtmlComments(bodyAfterHeader);
}

interface FoldRange {
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
}

interface FoldSpan {
  openStart: number;
  openEnd: number;
  closeStart: number | null;
  closeEnd: number | null;
}

interface RawFoldTag {
  start: number;
  end: number;
  lineStart: number;
  isClose: boolean;
  structural: boolean;
}

function isTagEscapedByBackslash(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function findFoldSpans(masked: string): FoldSpan[] {
  const tags: RawFoldTag[] = [];
  const re = /<details\b[^>]*>|<\/details>/gi;
  const foldTagStripRe = /<details\b[^>]*>|<\/details>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const lineStart = masked.lastIndexOf('\n', m.index - 1) + 1;
    let lineEnd = masked.indexOf('\n', m.index);
    if (lineEnd === -1) lineEnd = masked.length;
    const line = masked.slice(lineStart, lineEnd);
    const col = m.index - lineStart;
    if (isTagEscapedByBackslash(line, col)) continue;
    const isClose = m[0][1] === '/';
    const prefix = line.slice(0, col).replace(foldTagStripRe, '').trim();
    tags.push({
      start: m.index,
      end: m.index + m[0].length,
      lineStart,
      isClose,
      structural: prefix === '',
    });
  }

  const remainingStructuralCloses = new Array<number>(tags.length + 1).fill(0);
  for (let i = tags.length - 1; i >= 0; i -= 1) {
    remainingStructuralCloses[i] =
      remainingStructuralCloses[i + 1]! +
      (tags[i]!.isClose && tags[i]!.structural ? 1 : 0);
  }

  const spans: FoldSpan[] = [];
  const stack: Array<{
    openStart: number;
    openEnd: number;
    lineStart: number;
    inline: boolean;
  }> = [];
  let structuralOpenCount = 0;

  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i]!;
    if (!tag.isClose) {
      stack.push({
        openStart: tag.start,
        openEnd: tag.end,
        lineStart: tag.lineStart,
        inline: !tag.structural,
      });
      if (tag.structural) structuralOpenCount += 1;
      continue;
    }

    if (!tag.structural) {
      const top = stack[stack.length - 1];
      if (top && top.lineStart === tag.lineStart) {
        stack.pop();
        if (!top.inline) structuralOpenCount -= 1;
        spans.push({
          openStart: top.openStart,
          openEnd: top.openEnd,
          closeStart: tag.start,
          closeEnd: tag.end,
        });
      }
      continue;
    }

    const closesAfterThis = remainingStructuralCloses[i + 1]!;
    while (
      stack.length > 0 &&
      stack[stack.length - 1]!.inline &&
      closesAfterThis < structuralOpenCount
    ) {
      stack.pop();
    }
    const open = stack.pop();
    if (open) {
      if (!open.inline) structuralOpenCount -= 1;
      spans.push({
        openStart: open.openStart,
        openEnd: open.openEnd,
        closeStart: tag.start,
        closeEnd: tag.end,
      });
    }
  }

  for (const open of stack) {
    if (!open.inline) {
      spans.push({
        openStart: open.openStart,
        openEnd: open.openEnd,
        closeStart: null,
        closeEnd: null,
      });
    }
  }
  return spans;
}

function findFoldRanges(masked: string): FoldRange[] {
  const ranges: FoldRange[] = [];
  for (const span of findFoldSpans(masked)) {
    if (span.closeStart !== null && span.closeEnd !== null) {
      ranges.push({
        openStart: span.openStart,
        openEnd: span.openEnd,
        closeStart: span.closeStart,
        closeEnd: span.closeEnd,
      });
    }
  }
  return ranges;
}

function topLevelFolds(ranges: readonly FoldRange[]): FoldRange[] {
  return ranges
    .filter(
      (c) =>
        !ranges.some(
          (o) =>
            o !== c &&
            o.openStart <= c.openStart &&
            o.closeEnd >= c.closeEnd &&
            (o.openStart < c.openStart || o.closeEnd > c.closeEnd),
        ),
    )
    .sort((a, b) => a.openStart - b.openStart);
}

const INVISIBLE_SUMMARY_WS_RE =
  /[\s\p{Cc}\p{Cf}\p{Cs}\u00a0\u00ad\u115f\u1160\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u2800\u3000\u3164\ufeff\uffa0]+/gu;

const INVISIBLE_NAMED_ENTITY_RE =
  /&(?:nbsp|ensp|emsp|thinsp|hairsp|zwnj|zwj|lrm|rlm|shy|tab|newline|zerowidthspace|nobreak|mediumspace|thinspace|verythinspace|nonbreakingspace|negativethinspace|negativemediumspace|negativethickspace|negativeverythinspace);|&nbsp(?![A-Za-z0-9;])/gi;

function decodeNumericHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?)/g,
    (match, dec: string | undefined, hex: string | undefined) => {
      const cp = dec !== undefined ? Number(dec) : parseInt(hex ?? '', 16);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : match;
    },
  );
}

function hasVisibleSummaryBody(body: string): boolean {
  const withoutComments = body.replace(/<!--(?:(?!-->)[\s\S])*(?:-->|$)/g, '');
  const withoutEmptyTags = withoutComments.replace(
    /<\/?(?:details|summary|p|div|span|br|hr)\b[^>]*\/?>/gi,
    '',
  );
  const decoded = decodeNumericHtmlEntities(withoutEmptyTags).replace(
    INVISIBLE_NAMED_ENTITY_RE,
    '',
  );
  return decoded.replace(INVISIBLE_SUMMARY_WS_RE, '').length > 0;
}

function detailsBlockFromInner(inner: string): DetailsBlock | null {
  const summaryMatch = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(inner);
  if (!summaryMatch) return null;
  const summary = summaryMatch[1]!.replace(/<[^>]+>/g, '').trim();
  const body = inner.slice(summaryMatch.index + summaryMatch[0].length).trim();
  return { summary, body };
}

function extractTopLevelDetailsBlocks(markdown: string): DetailsBlock[] {
  const raw = normalizeNewlines(markdown);
  const folds = topLevelFolds(findFoldRanges(maskForStructure(raw)));
  const blocks: DetailsBlock[] = [];
  for (const f of folds) {
    const block = detailsBlockFromInner(raw.slice(f.openEnd, f.closeStart));
    if (block) blocks.push(block);
  }
  return blocks;
}

export function stripDetailsBlocks(
  markdown: string,
  predicate?: (block: DetailsBlock) => boolean,
): string {
  const raw = normalizeNewlines(markdown);
  const folds = topLevelFolds(findFoldRanges(maskForStructure(raw)));
  if (folds.length === 0) return raw.trim();
  const parts: string[] = [];
  let cursor = 0;
  for (const f of folds) {
    const block = detailsBlockFromInner(raw.slice(f.openEnd, f.closeStart));
    if (!predicate || (block !== null && predicate(block))) {
      parts.push(raw.slice(cursor, f.openStart));
      cursor = f.closeEnd;
    }
  }
  parts.push(raw.slice(cursor));
  return parts.join('').trim();
}

function inlineTokenText(tok: Token): string {
  if (tok.type === 'html') return '';
  const children = (tok as { tokens?: Token[] }).tokens;
  if (Array.isArray(children) && children.length > 0) {
    return children.map(inlineTokenText).join('');
  }
  const text = (tok as { text?: unknown }).text;
  return typeof text === 'string' ? text : '';
}

function plainHeadingTitle(text: string): string {
  const inline = Lexer.lexInline(text) as Token[];
  const rendered =
    inline.length > 0 ? inline.map(inlineTokenText).join('') : text;
  return rendered.replace(/^`+|`+$/g, '').trim();
}

function findHeadingAtLine(
  lines: readonly string[],
  index: number,
): { level: number; endLine: number; title: string } | null {
  const line = lines[index]!;
  const atx = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line);
  if (atx) {
    return {
      level: atx[1]!.length,
      endLine: index,
      title: plainHeadingTitle(atx[2]!.replace(/[ \t]+#+[ \t]*$/, '').trim()),
    };
  }
  if (index + 1 < lines.length && indentColumns(line) <= 3) {
    const trimmed = line.trim();
    if (
      trimmed.length > 0 &&
      !/^(?:<|>|#|`{3,}|~{3,}|[-*+][ \t]|\d+[.)][ \t])/.test(trimmed)
    ) {
      const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[index + 1]!);
      if (underline) {
        return {
          level: underline[1]![0] === '=' ? 1 : 2,
          endLine: index + 1,
          title: plainHeadingTitle(trimmed),
        };
      }
    }
  }
  return null;
}

export function stripChineseFoldRegions(markdown: string): string {
  const raw = normalizeNewlines(markdown);
  const masked = maskForStructure(raw);
  const { lines: rawLines, lineStarts, lineOf } = buildLineLookup(raw);
  const maskedLines = masked.split('\n');
  if (rawLines.length === 0) return raw;

  const spans = findFoldSpans(masked);
  const ordered = [...spans].sort((a, b) => {
    const aLen = (a.closeEnd ?? raw.length) - a.openStart;
    const bLen = (b.closeEnd ?? raw.length) - b.openStart;
    return aLen - bLen;
  });
  const blank = new Uint8Array(raw.length);
  const removedRanges: Array<{ start: number; end: number }> = [];
  for (const span of ordered) {
    const openLine = lineOf(span.openStart);
    let inner: string;
    let endLine: number;
    let removeEndOffset: number;
    if (span.closeStart !== null && span.closeEnd !== null) {
      inner = raw.slice(span.openEnd, span.closeStart);
      endLine = lineOf(span.closeStart);
      removeEndOffset = span.closeEnd;
    } else {
      inner = raw.slice(span.openEnd);
      const innerStart = lineOf(span.openEnd);
      let cut = rawLines.length;
      for (let i = innerStart; i < rawLines.length; i += 1) {
        const heading = findHeadingAtLine(maskedLines, i);
        if (heading && /^findings\b/i.test(heading.title)) {
          cut = i;
          break;
        }
      }
      endLine = cut - 1;
      removeEndOffset = cut < lineStarts.length ? lineStarts[cut]! : raw.length;
    }
    if (endLine < openLine || removeEndOffset <= span.openStart) continue;
    const block = detailsBlockFromInner(inner);
    const summaryIsChinese =
      block !== null && /中文摘要|中文/.test(block.summary);
    let bodyHasChineseFindings = false;
    if (block === null) {
      const firstInnerLine = lineOf(span.openEnd);
      for (let i = firstInnerLine; i <= endLine; i += 1) {
        const lineStartOff = lineStarts[i]!;
        if (
          removedRanges.some(
            (r) => lineStartOff >= r.start && lineStartOff < r.end,
          )
        ) {
          continue;
        }
        const inChildFold = spans.some(
          (child) =>
            child !== span &&
            child.openStart > span.openStart &&
            child.openStart < (span.closeStart ?? raw.length) &&
            i >= lineOf(child.openStart) &&
            i <= lineOf(child.closeStart ?? raw.length - 1),
        );
        if (inChildFold) continue;
        const heading = findHeadingAtLine(maskedLines, i);
        if (heading && /^发现/.test(heading.title)) {
          bodyHasChineseFindings = true;
          break;
        }
      }
    }
    if (summaryIsChinese || bodyHasChineseFindings) {
      blankOrigRange(raw, blank, span.openStart, removeEndOffset);
      removedRanges.push({ start: span.openStart, end: removeEndOffset });
    }
  }
  let stripped = '';
  let chunkStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (blank[i] === 1) {
      if (i > chunkStart) stripped += raw.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart < raw.length) stripped += raw.slice(chunkStart);

  const out: string[] = [];
  for (const line of stripped.split('\n')) {
    out.push(line);
    if (/^\s*<\/details>\s*$/i.test(line)) out.push('');
  }
  return out.join('\n');
}

export function stripUnclosedFoldWrappers(markdown: string): string {
  const raw = normalizeNewlines(markdown);
  const masked = maskForStructure(raw);
  const unclosed = findFoldSpans(masked)
    .filter((s) => s.closeStart === null)
    .sort((a, b) => a.openStart - b.openStart);
  if (unclosed.length === 0) return raw;
  const parts: string[] = [];
  let cursor = 0;
  for (const span of unclosed) {
    if (span.openStart < cursor) continue;
    parts.push(raw.slice(cursor, span.openStart));
    let nextCursor = span.openEnd;
    const afterOpen = raw.slice(span.openEnd);
    const summaryMatch = /^\s*<summary\b[^>]*>[\s\S]*?<\/summary>/i.exec(
      afterOpen,
    );
    if (summaryMatch) {
      nextCursor = span.openEnd + summaryMatch[0].length;
    }
    cursor = nextCursor;
  }
  parts.push(raw.slice(cursor));
  return parts.join('').trim();
}

function extractUnclosedChineseSummary(markdown: string): string | undefined {
  const raw = normalizeNewlines(markdown);
  const masked = maskForStructure(raw);
  const unclosed = findFoldSpans(masked).filter((s) => s.closeStart === null);
  for (const span of unclosed) {
    const innerRawLines = raw.slice(span.openEnd).split('\n');
    const innerMaskedLines = masked.slice(span.openEnd).split('\n');
    let cut = innerRawLines.length;
    for (let i = 0; i < innerMaskedLines.length; i += 1) {
      const heading = findHeadingAtLine(innerMaskedLines, i);
      if (heading && /^findings\b/i.test(heading.title)) {
        cut = i;
        break;
      }
    }
    const block = detailsBlockFromInner(innerRawLines.slice(0, cut).join('\n'));
    if (
      block &&
      /中文摘要|中文/.test(block.summary) &&
      hasVisibleSummaryBody(block.body)
    ) {
      return block.body.trim();
    }
  }
  return undefined;
}

export function extractPreferredChineseSummary(
  markdown: string,
): string | undefined {
  const blocks = extractTopLevelDetailsBlocks(markdown);
  const exact = blocks.find(
    (b) => /中文摘要/.test(b.summary) && hasVisibleSummaryBody(b.body),
  );
  if (exact) return exact.body.trim();

  const fallback = blocks.find(
    (b) => /中文/.test(b.summary) && hasVisibleSummaryBody(b.body),
  );
  if (fallback) return fallback.body.trim();

  for (const outer of blocks) {
    const nested = extractTopLevelDetailsBlocks(outer.body);
    const nestedChinese = nested.find(
      (b) => /中文摘要|中文/.test(b.summary) && hasVisibleSummaryBody(b.body),
    );
    if (nestedChinese) return nestedChinese.body.trim();
  }
  return extractUnclosedChineseSummary(markdown);
}

export function collectMarkdownHeadings(
  raw: string,
): Map<number, MarkdownHeading> {
  const headings = new Map<number, MarkdownHeading>();
  const codeMaskedLines = maskForStructure(raw, false, false).split('\n');
  const { lineOf } = buildLineLookup(raw);
  let offset = 0;
  for (const tok of Lexer.lex(raw) as Token[]) {
    const rawTok = tok.raw ?? '';
    if (tok.type === 'heading' && rawTok) {
      const heading = tok as Tokens.Heading;
      const line = lineOf(offset);
      if (codeMaskedLines[line]?.trim()) {
        const content = rawTok.replace(/\n+$/, '');
        const endLine = lineOf(offset + Math.max(0, content.length - 1));
        const title = (
          Array.isArray(heading.tokens) && heading.tokens.length > 0
            ? heading.tokens.map(inlineTokenText).join('')
            : (heading.text ?? '')
        )
          .replace(/^`+|`+$/g, '')
          .trim();
        headings.set(line, { line, endLine, level: heading.depth, title });
      }
    }
    offset += rawTok.length;
  }
  return headings;
}

export function extractMarkdownSection(
  markdown: string,
  headingPattern: RegExp,
  options?: {
    ignoreHeadingInFold?: (
      heading: MarkdownHeading,
      insideFold: boolean,
    ) => boolean;
  },
): string | undefined {
  const raw = normalizeNewlines(markdown);
  const masked = maskForStructure(raw);
  const { lines: rawLines, lineOf } = buildLineLookup(raw);
  const folds = findFoldRanges(masked).map((f) => ({
    openLine: lineOf(f.openStart),
    closeLine: lineOf(f.closeStart),
  }));
  const allFoldSpans = findFoldSpans(masked).map((s) => ({
    openLine: lineOf(s.openStart),
    closeLine: s.closeStart === null ? null : lineOf(s.closeStart),
  }));
  const headings = collectMarkdownHeadings(raw);
  let capturingLevel: number | null = null;
  let capturingStartLine = -1;
  let enclosingEndLine: number | null = null;
  const captured: string[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    if (capturingLevel !== null && enclosingEndLine === i) break;
    const heading = headings.get(i);
    if (heading) {
      if (capturingLevel !== null) {
        const insideFold = folds.some(
          (f) =>
            f.openLine > capturingStartLine &&
            i > f.openLine &&
            i < f.closeLine,
        );
        if (!insideFold && heading.level <= capturingLevel) break;
        for (let j = i; j <= heading.endLine; j += 1) {
          captured.push(rawLines[j]!);
        }
        i = heading.endLine;
        continue;
      }
      if (headingPattern.test(heading.title)) {
        if (options?.ignoreHeadingInFold) {
          const insideAnyFold = allFoldSpans.some(
            (f) => i > f.openLine && (f.closeLine === null || i < f.closeLine),
          );
          if (options.ignoreHeadingInFold(heading, insideAnyFold)) {
            continue;
          }
        }
        capturingLevel = heading.level;
        capturingStartLine = i;
        let innerEnd: number | null = null;
        for (const f of folds) {
          if (f.openLine < i && f.closeLine > i) {
            if (innerEnd === null || f.closeLine < innerEnd)
              innerEnd = f.closeLine;
          }
        }
        enclosingEndLine = innerEnd;
        i = heading.endLine;
        continue;
      }
    }
    if (capturingLevel !== null) captured.push(rawLines[i]!);
  }

  const joined = captured.join('\n').trim();
  return joined || undefined;
}
