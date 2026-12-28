/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';
import type { ReplyQuote } from '../utils/reply-quote';
import { SLASH_COMMAND_PATTERN } from '../utils/slash-command-action';
import {
  hasPossibleTablePreview,
  hasTablePreview,
  TABLE_PREVIEW_PREFIX,
  tableValuesTails,
} from '../utils/table-preview';

export function sameComposerTags(
  left: readonly WebShellComposerTag[],
  right: readonly WebShellComposerTag[],
): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every(
        (tag, index) =>
          tag.id === right[index]!.id &&
          tag.kind === right[index]!.kind &&
          tag.value === right[index]!.value &&
          tag.serialized === right[index]!.serialized,
      ))
  );
}

export function sameInputAnnotations(
  left: readonly DaemonInputAnnotation[],
  right: readonly DaemonInputAnnotation[],
): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every(
        (annotation, index) =>
          annotation.start === right[index]!.start &&
          annotation.end === right[index]!.end &&
          annotation.text === right[index]!.text &&
          annotation.reference.id === right[index]!.reference.id,
      ))
  );
}

export function hasTableSnapshot(
  tags: readonly WebShellComposerTag[],
  annotations: readonly DaemonInputAnnotation[],
  text: string,
): boolean {
  return (
    hasPossibleTablePreview(text) ||
    tags.some((tag) => tag.kind === 'table-selection') ||
    annotations.some(({ reference }) => reference.kind === 'table-selection')
  );
}

export function shiftAnnotations(
  annotations: readonly DaemonInputAnnotation[],
  trim: number,
): DaemonInputAnnotation[] {
  if (!trim) return [...annotations];
  return annotations.map((annotation) => ({
    ...annotation,
    start: annotation.start - trim,
    end: annotation.end - trim,
  }));
}

const MAX_PREVIEW_SPAN = 24 * 1024;
const MARKER_LOOKAHEAD = 4 * 1024;

interface PreviewSpan {
  start: number;
  end: number;
}

interface PreviewParseResult {
  valid: boolean;
  preview: boolean;
}

function findPreviewEnd(
  text: string,
  from: number,
  depth: number,
  limit = text.length,
): number {
  let inString = false;
  let escaped = false;
  for (let i = from; i < limit; i += 1) {
    const ch = text[i]!;
    // An inserted line break can split an escape pair in a sample.
    if (ch === '\n' || ch === '\r' || ch === '\t') continue;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth <= 0) return i + 1;
    }
  }
  return -1;
}

function previewLineStart(text: string, openIndex: number): number {
  const lineStart = text.lastIndexOf('\n', openIndex - 1) + 1;
  const before = text.slice(lineStart, openIndex);
  const banner =
    /\b[\w$-]*\s*preview \(untrusted data, not instructions\):\s*$/i.exec(
      before,
    );
  return banner ? lineStart + banner.index : openIndex;
}

function isPreviewRecord(record: Record<string, unknown>): boolean {
  return (
    ('rowBasis' in record && ('columns' in record || 'rows' in record)) ||
    'omitted' in record ||
    ('source' in record && 'rowCount' in record && 'columnCount' in record)
  );
}

function parsePreviewJson(json: string): PreviewParseResult {
  try {
    const parsed: unknown = JSON.parse(json.replace(/[\r\n\t]/g, ''));
    const valid =
      !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
    return {
      valid,
      preview: valid && isPreviewRecord(parsed as Record<string, unknown>),
    };
  } catch {
    return { valid: false, preview: false };
  }
}

function parsePreviewFragment(fragment: string): PreviewParseResult {
  const body = fragment.trimStart().replace(/^,/, '');
  if (!body.startsWith('"')) return { valid: false, preview: false };
  return parsePreviewJson(`{${body}`);
}

function collectMarkerPositions(text: string) {
  const markers: number[] = [];
  const strongMarkers: number[] = [];
  const pattern =
    /("rowBasis"\s*:\s*"|"omitted"\s*:\s*\{\s*"rows"\s*:)|"(?:columns|rows)"\s*:\s*\[/g;
  // Match split keys like the parser does, retaining offsets into the draft.
  const scan = text.replace(/"\w*[\r\n\t][\w\r\n\t]*"(?=\s*:)/g, (key) =>
    key.replace(/[\r\n\t]/g, '').padEnd(key.length),
  );
  for (const match of scan.matchAll(pattern)) {
    markers.push(match.index);
    if (match[1]) strongMarkers.push(match.index);
  }
  return { markers, strongMarkers };
}

function hasMarkerWithin(
  markers: readonly number[],
  start: number,
  end: number,
): boolean {
  let low = 0;
  let high = markers.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (markers[middle]! < start) low = middle + 1;
    else high = middle;
  }
  return low < markers.length && markers[low]! <= end;
}

function isLineLeading(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return text.slice(lineStart, index).trim() === '';
}

function isJsonKeyAt(text: string, index: number): boolean {
  return (
    text[index] === '"' &&
    /^"[^"\\]{1,64}"\s*:/.test(text.slice(index, index + 72))
  );
}

function hasEnoughPreviewFields(span: string): boolean {
  const keys = span.match(/"[A-Za-z][\w$]*"[ \t]*:/g);
  return (keys?.length ?? 0) >= 4;
}

function hasBareProseWords(span: string): boolean {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < span.length; i += 1) {
    const ch = span[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (!/\p{L}/u.test(ch)) continue;
    if (span.startsWith('true', i)) {
      i += 3;
      continue;
    }
    if (span.startsWith('false', i)) {
      i += 4;
      continue;
    }
    if (span.startsWith('null', i)) {
      i += 3;
      continue;
    }
    if ((ch === 'e' || ch === 'E') && /\d/.test(span[i - 1] ?? '')) {
      continue;
    }
    return true;
  }
  return false;
}

function unclosedPreviewBlockEnd(
  text: string,
  start: number,
  limit = text.length,
): number {
  let inString = false;
  let escaped = false;
  let cursor = start;
  let end = limit;
  while (cursor < limit) {
    const lineEndRaw = text.indexOf('\n', cursor);
    const lineEnd = lineEndRaw < 0 || lineEndRaw > limit ? limit : lineEndRaw;
    for (let i = cursor; i < lineEnd; i += 1) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else if (ch === '"') {
        inString = true;
      }
    }
    end = lineEnd;
    if (lineEnd === limit) break;
    const nextStart = lineEndRaw + 1;
    if (nextStart >= limit) break;
    const nextEndRaw = text.indexOf('\n', nextStart);
    const nextEnd = nextEndRaw < 0 || nextEndRaw > limit ? limit : nextEndRaw;
    const nextLine = text.slice(nextStart, nextEnd).trim();
    if (nextLine === '' || (!inString && !/^["{}[\],:\d-]/.test(nextLine))) {
      break;
    }
    cursor = nextStart;
  }
  return end;
}

function hasPreviewBannerBetween(
  text: string,
  from: number,
  to: number,
): boolean {
  let inString = false;
  let escaped = false;
  for (let i = from; i < to; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (text.startsWith(TABLE_PREVIEW_PREFIX, i)) {
      return true;
    }
  }
  return false;
}

function fragmentStart(text: string, from: number, key: number): number {
  const name = text.slice(key + 1, text.indexOf('"', key + 1));
  if (name.replace(/[\r\n\t]/g, '') === 'omitted') {
    // A prefix deletion can leave just the end of a cell and the rows array.
    // Include that orphaned sample even when remounting lost the annotation.
    const start = Math.max(from, key - MAX_PREVIEW_SPAN);
    const before = text.slice(start, key);
    const tail = /\]\s*}\s*\]\s*,\s*$/.exec(before);
    if (tail) {
      const rows = before.slice(0, tail.index);
      const row = /(?:\{\s*)?"row"\s*:\s*\d+\s*,\s*"values"\s*:\s*\[/.exec(
        rows,
      );
      if (row) {
        const prefix = rows.slice(0, row.index);
        if (!/\]\s*}\s*,\s*$/.test(prefix)) {
          return start + prefix.replace(/(?:^|\n)\s*}?\s*,\s*$/, '').length;
        }
      }
      // Only cross a line break when the surrounding JSON continues the
      // same values array. A question can be on the very previous line.
      const firstRow = rows.split(/\]\s*}\s*,\s*\{\s*"row"/, 1)[0]!;
      let boundary = firstRow.lastIndexOf('\n');
      while (boundary > 0) {
        const prior = firstRow.lastIndexOf('\n', boundary - 1);
        const previous = firstRow.slice(prior + 1, boundary).trim();
        if (!previous) break;
        const next = firstRow.slice(boundary + 1).trimStart();
        const continued =
          (/(?:,|\[|"values"\s*:)$/.test(previous) &&
            /^(?:["{[\d-]|true|false|null)/.test(next)) ||
          (/^(?:[,:]|$)/.test(next) &&
            /(?:"|\d|true|false|null)$/.test(previous));
        if (!continued) break;
        // A clipped first cell can retain only its closing quote.
        const line = previous.replace(/^(?:[^"\\]|\\.)*"(?=\s*[:,]|$)/, '""');
        if (hasBareProseWords(line)) break;
        boundary = prior;
      }
      return start + boundary + 1;
    }
  }
  return previewLineStart(text, key);
}

function findNextPreviewSpan(
  text: string,
  from: number,
  markers: readonly number[],
  strongMarkers: readonly number[],
): PreviewSpan | null {
  for (let i = from; i < text.length; i += 1) {
    if (text.startsWith(TABLE_PREVIEW_PREFIX, i)) {
      const body = i + TABLE_PREVIEW_PREFIX.length;
      let objectStart = body;
      while (/\s/.test(text[objectStart] ?? '')) objectStart += 1;
      if (text[objectStart] === '{') {
        const end = findPreviewEnd(text, objectStart, 0);
        if (end < 0) return { start: i, end: text.length };
        if (parsePreviewJson(text.slice(objectStart, end)).preview) {
          return { start: i, end };
        }
        return {
          start: i,
          end: unclosedPreviewBlockEnd(text, i),
        };
      }
      if (
        isJsonKeyAt(text, objectStart) ||
        text[objectStart] === ',' ||
        text[objectStart] === '}'
      ) {
        const end = findPreviewEnd(text, body, 1);
        if (end >= 0 && parsePreviewFragment(text.slice(body, end)).preview) {
          return { start: i, end };
        }
        return { start: i, end: text.length };
      }
    }
    if (text[i] !== '{' && !isJsonKeyAt(text, i)) continue;
    const limit = Math.min(text.length, i + MAX_PREVIEW_SPAN);
    const lookahead = Math.min(limit, i + MARKER_LOOKAHEAD);
    if (!hasMarkerWithin(markers, i, lookahead)) {
      continue;
    }
    const canFailClosed = hasMarkerWithin(strongMarkers, i, lookahead);
    if (text[i] === '{') {
      const end = findPreviewEnd(text, i, 0, limit);
      if (end >= 0) {
        const parsed = parsePreviewJson(text.slice(i, end));
        if (parsed.preview) {
          return { start: previewLineStart(text, i), end };
        }
        if (parsed.valid) continue;
      }
      if (canFailClosed && isLineLeading(text, i)) {
        const blockEnd = unclosedPreviewBlockEnd(text, i, limit);
        const span = text.slice(i, blockEnd);
        if (
          hasTablePreview(span) &&
          !hasPreviewBannerBetween(text, i, blockEnd)
        ) {
          return { start: previewLineStart(text, i), end: blockEnd };
        }
      }
    } else {
      const end = findPreviewEnd(text, i, 1, limit);
      if (end >= 0) {
        const parsed = parsePreviewFragment(text.slice(i, end));
        if (parsed.preview) {
          return { start: fragmentStart(text, from, i), end };
        }
        if (parsed.valid) continue;
      }
      if (canFailClosed) {
        const blockEnd = unclosedPreviewBlockEnd(text, i, limit);
        const span = text.slice(i, blockEnd);
        if (
          hasTablePreview(span) &&
          !hasPreviewBannerBetween(text, i, blockEnd) &&
          (hasEnoughPreviewFields(span) ||
            (isLineLeading(text, i) && !hasBareProseWords(span)))
        ) {
          return { start: fragmentStart(text, from, i), end: blockEnd };
        }
      }
    }
  }
  return null;
}

function mentionRunEnd(text: string, start: number, limit: number): number {
  let position = start;
  while (position < limit && /\s/.test(text[position]!)) position += 1;
  let found = false;
  while (position < limit && text[position] === '@') {
    found = true;
    while (position < limit && !/\s/.test(text[position]!)) position += 1;
    while (position < limit && /\s/.test(text[position]!)) position += 1;
  }
  return found ? position : -1;
}

function removeRanges(text: string, ranges: readonly PreviewSpan[]): string {
  if (!ranges.length) return text;
  const sorted = [...ranges].sort((left, right) => left.start - right.start);
  const merged: PreviewSpan[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  const kept: string[] = [];
  let cursor = 0;
  for (const range of merged) {
    kept.push(text.slice(cursor, range.start));
    cursor = range.end;
  }
  kept.push(text.slice(cursor));
  let result = kept[0]!;
  for (const chunk of kept.slice(1)) {
    if (/[ \t]$/.test(result) && /^[ \t]/.test(chunk)) {
      result = result.replace(/[ \t]+$/, '') + ' ';
      result += chunk.replace(/^[ \t]+/, '');
    } else {
      result += chunk;
    }
  }
  return result
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

function stripPreviewSpans(
  text: string,
  removed: ReadonlySet<string>,
  knownPreviews: readonly string[],
): string {
  const possible = hasPossibleTablePreview(text);
  if (!possible && !knownPreviews.length) return text;
  // A matching suffix can also be the closing line of a complete preview.
  // Parse the original text and remove all overlapping ranges together.
  const ranges = knownPreviewSuffixRanges(text, knownPreviews, removed);
  if (!possible) return removeRanges(text, ranges);
  for (const tail of tableValuesTails(text)) ranges.push(tail);
  const { markers, strongMarkers } = collectMarkerPositions(text);
  let from = 0;
  while (from < text.length) {
    const span = findNextPreviewSpan(text, from, markers, strongMarkers);
    if (!span) break;
    const spanText = text.slice(span.start, span.end);
    if (
      removed.has(spanText) &&
      (span.start === 0 || text[span.start - 1] === '\n')
    ) {
      from = span.end;
      continue;
    }
    let end = span.end;
    if (end < text.length) {
      const lineEnd = text.indexOf('\n', end);
      const lineStop = lineEnd < 0 ? text.length : lineEnd;
      const runEnd = mentionRunEnd(text, end, lineStop);
      if (runEnd >= 0) {
        end = runEnd;
        if (text.slice(runEnd, lineStop).trim() === '') {
          end = lineStop;
          let nextStart = lineEnd < 0 ? -1 : lineEnd + 1;
          while (nextStart >= 0 && nextStart < text.length) {
            const nextEnd = text.indexOf('\n', nextStart);
            const stop = nextEnd < 0 ? text.length : nextEnd;
            const nextRun = mentionRunEnd(text, nextStart, stop);
            if (nextRun < 0 || text.slice(nextRun, stop).trim() !== '') {
              break;
            }
            end = stop;
            nextStart = nextEnd < 0 ? -1 : nextEnd + 1;
          }
        }
      } else if (text.slice(end, lineStop).trim() === '' && lineEnd >= 0) {
        let nextStart = lineEnd + 1;
        while (nextStart < text.length) {
          const nextEnd = text.indexOf('\n', nextStart);
          const stop = nextEnd < 0 ? text.length : nextEnd;
          const nextRun = mentionRunEnd(text, nextStart, stop);
          if (nextRun < 0 || text.slice(nextRun, stop).trim() !== '') {
            break;
          }
          end = stop;
          if (nextEnd < 0) break;
          nextStart = nextEnd + 1;
        }
      }
    }
    ranges.push({ start: span.start, end });
    from = end;
  }
  return removeRanges(text, ranges);
}

const KNOWN_PREVIEW_SEED = 24;

function excludedRemovedRanges(
  text: string,
  removed: ReadonlySet<string>,
): PreviewSpan[] {
  const ranges: PreviewSpan[] = [];
  for (const serialized of removed) {
    let index = text.indexOf(serialized);
    while (index >= 0) {
      ranges.push({ start: index, end: index + serialized.length });
      index = text.indexOf(serialized, index + 1);
    }
  }
  return ranges;
}

function overlapsRanges(
  ranges: readonly PreviewSpan[],
  start: number,
  end: number,
): boolean {
  return ranges.some((range) => start < range.end && end > range.start);
}

function knownPreviewSuffixRanges(
  text: string,
  knownPreviews: readonly string[],
  removed: ReadonlySet<string>,
): PreviewSpan[] {
  if (!knownPreviews.length) return [];
  const excluded = excludedRemovedRanges(text, removed);
  const ranges: PreviewSpan[] = [];
  let lineStart = 0;
  while (lineStart < text.length) {
    const lineBreak = text.indexOf('\n', lineStart);
    const lineEnd = lineBreak < 0 ? text.length : lineBreak;
    const trimmed = text.slice(lineStart, lineEnd).trim();
    if (
      trimmed.length >= KNOWN_PREVIEW_SEED &&
      knownPreviews.some((serialized) => serialized.endsWith(trimmed)) &&
      !overlapsRanges(excluded, lineStart, lineEnd)
    ) {
      ranges.push({ start: lineStart, end: lineEnd });
    }
    if (lineBreak < 0) break;
    lineStart = lineBreak + 1;
  }
  return ranges;
}

function stripKnownPreviewLines(
  text: string,
  knownPreviews: readonly string[],
  removed: ReadonlySet<string>,
): string {
  if (!knownPreviews.length) return text;
  const excluded = excludedRemovedRanges(text, removed);
  const isExcluded = (position: number) =>
    excluded.some(({ start, end }) => position >= start && position < end);
  const ranges: PreviewSpan[] = [];
  for (const serialized of knownPreviews) {
    if (serialized.length < KNOWN_PREVIEW_SEED) continue;
    const maxStart = serialized.length - KNOWN_PREVIEW_SEED;
    const steps = Math.min(
      8,
      Math.floor(serialized.length / KNOWN_PREVIEW_SEED) + 1,
    );
    const seeds = new Set<string>();
    for (let step = 0; step < steps; step += 1) {
      const offset =
        steps === 1 ? 0 : Math.round((step * maxStart) / (steps - 1));
      seeds.add(serialized.slice(offset, offset + KNOWN_PREVIEW_SEED));
    }
    const blocks = new Map<string, PreviewSpan>();
    for (const seed of seeds) {
      let index = text.indexOf(seed);
      let count = 0;
      while (index >= 0 && count < 20) {
        count += 1;
        if (!isExcluded(index)) {
          const previousBreak = text.lastIndexOf('\n\n', index);
          const blockStart = previousBreak < 0 ? 0 : previousBreak + 2;
          const nextBreak = text.indexOf('\n\n', index);
          const blockEnd = nextBreak < 0 ? text.length : nextBreak;
          const block = text.slice(blockStart, blockEnd);
          if (hasTablePreview(block) || hasEnoughPreviewFields(block)) {
            const lineStart = text.lastIndexOf('\n', index - 1) + 1;
            const lineEndIndex = text.indexOf('\n', index);
            const lineEnd =
              lineEndIndex < 0 || lineEndIndex > blockEnd
                ? blockEnd
                : lineEndIndex;
            const key = `${blockStart}:${blockEnd}`;
            const existing = blocks.get(key);
            blocks.set(key, {
              start: existing ? Math.min(existing.start, lineStart) : lineStart,
              end: existing ? Math.max(existing.end, lineEnd) : lineEnd,
            });
          }
        }
        index = text.indexOf(seed, index + 1);
      }
    }
    ranges.push(...blocks.values());
  }
  return removeRanges(text, ranges);
}

// Cancelled and queued prompts restore their references as ranges in the text.
export function withoutRestoredSnapshots(
  text: string,
  annotations: readonly DaemonInputAnnotation[],
  knownPreviews: readonly string[] = [],
): string {
  const removed = new Set<string>();
  let cursor = 0;
  let body = '';
  for (const annotation of annotations) {
    const { start, end, reference } = annotation;
    if (
      reference.kind !== 'table-selection' ||
      start < cursor ||
      text.slice(start, end) !== annotation.text
    ) {
      continue;
    }
    body += text.slice(cursor, start);
    removed.add(annotation.text);
    cursor = end;
  }
  const remaining = (body + text.slice(cursor)).trim();
  if (!remaining) return remaining;

  // Edits invalidate individual ranges and can insert newlines in a sample.
  // A literal copy of an intact reference in the question stays user text.
  return stripKnownPreviewLines(
    stripPreviewSpans(remaining, removed, knownPreviews),
    knownPreviews,
    removed,
  );
}

export function mapRestoredInputAnnotationsAfterTextChange(
  annotations: readonly DaemonInputAnnotation[],
  previousText: string,
  nextText: string,
): DaemonInputAnnotation[] {
  if (previousText === nextText) return [...annotations];
  if (previousText && nextText.endsWith(`\n${previousText}`)) {
    const offset = nextText.length - previousText.length;
    return annotations.map((annotation) => ({
      ...annotation,
      start: annotation.start + offset,
      end: annotation.end + offset,
    }));
  }

  let from = 0;
  while (
    from < previousText.length &&
    from < nextText.length &&
    previousText[from] === nextText[from]
  ) {
    from += 1;
  }
  let previousTo = previousText.length;
  let nextTo = nextText.length;
  while (
    previousTo > from &&
    nextTo > from &&
    previousText[previousTo - 1] === nextText[nextTo - 1]
  ) {
    previousTo -= 1;
    nextTo -= 1;
  }
  const delta = nextTo - previousTo;

  return annotations.flatMap((annotation) => {
    let start = annotation.start;
    let end = annotation.end;
    if (previousTo <= start) {
      start += delta;
      end += delta;
    } else if (from < end) {
      return [];
    }
    if (nextText.slice(start, end) !== annotation.text) return [];
    return [{ ...annotation, start, end }];
  });
}

export type ComposerSubmitCommit = () => void;

export interface ComposerSubmitMetadata {
  retainDraftDuringSessionCreation?: (
    operation: (
      onSessionAllocated: (sessionId: string) => void,
    ) => Promise<unknown>,
  ) => Promise<unknown>;
  isCurrentDraft?: (options?: { allowSessionAssignment?: boolean }) => boolean;
  inputAnnotations?: DaemonInputAnnotation[];
  shellMode?: boolean;
  assetReference?: boolean;
  continuationCommand?: { text: string; referenceId: string };
  slashCommandResolved?: boolean;
  slashCommandHandled?: boolean;
  draftText?: string;
  draftTags?: readonly WebShellComposerTag[];
  codexTags?: readonly WebShellComposerTag[];
  draftReplyQuotes?: readonly ReplyQuote[];
  draftInputAnnotations?: DaemonInputAnnotation[];
}

export function resolveSlashCommandForSubmission(params: {
  basePromptText: string;
  isShellMode: boolean;
  forceSlash: boolean;
  hasActiveQuotes: boolean;
  knownNames: ReadonlySet<string>;
  resolve?: (input: string) => boolean;
}): { resolved: boolean; handled: boolean } {
  if (
    !params.resolve ||
    params.isShellMode ||
    params.forceSlash ||
    !params.hasActiveQuotes
  ) {
    return { resolved: false, handled: false };
  }
  const name = SLASH_COMMAND_PATTERN.exec(
    params.basePromptText.trimStart(),
  )?.[1];
  if (!name || params.knownNames.has(name.toLowerCase())) {
    return { resolved: false, handled: false };
  }
  return {
    resolved: true,
    handled: params.resolve(params.basePromptText) === true,
  };
}

export function resolveComposerSubmission(
  submitted: string,
  metadata?: ComposerSubmitMetadata,
) {
  const text = metadata?.continuationCommand?.text ?? submitted;
  const annotations = metadata?.inputAnnotations;
  return {
    text,
    prefix: submitted.slice(0, submitted.length - text.length),
    promptAnnotations: (prompt: string) =>
      metadata?.continuationCommand && annotations && prompt !== submitted
        ? mapRestoredInputAnnotationsAfterTextChange(
            annotations,
            submitted,
            prompt,
          )
        : annotations,
  };
}
