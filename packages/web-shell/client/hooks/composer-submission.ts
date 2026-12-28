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
): { end: number; arrayEnd: number } {
  let arrayEnd = -1;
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
      if (depth <= 0) return { end: i + 1, arrayEnd };
    } else if (
      ch === ']' &&
      depth === 1 &&
      arrayEnd < 0 &&
      !/^\s*(?:}|,\s*(?:"|$))/.test(text.slice(i + 1, limit))
    ) {
      arrayEnd = i + 1;
    }
  }
  return { end: -1, arrayEnd };
}

// Prefer an internal insertion over a substitution that leaves a trailing brace.
const PREVIEW_LENGTH_DELTAS = [1, 0, -1];

function matchesPreview(text: string, original: string): boolean {
  if (text === original) return true;
  if (text.length > original.length && text.endsWith(original)) return false;
  const [shorter, longer] =
    text.length < original.length ? [text, original] : [original, text];
  let i = 0;
  while (i < shorter.length && shorter[i] === longer[i]) i++;
  if (text.length === original.length) {
    // At the boundaries this could be a deletion next to user text.
    return (
      i > 0 &&
      i + 1 < text.length &&
      text.slice(i + 1) === original.slice(i + 1)
    );
  }
  return shorter.slice(i) === longer.slice(i + 1);
}

function bannerStart(text: string, openIndex: number): number {
  for (const delta of PREVIEW_LENGTH_DELTAS) {
    const start = openIndex - TABLE_PREVIEW_PREFIX.length - delta;
    if (
      start >= 0 &&
      matchesPreview(text.slice(start, openIndex), TABLE_PREVIEW_PREFIX)
    ) {
      return start;
    }
  }
  return -1;
}

function previewLineStart(text: string, openIndex: number): number {
  const start = bannerStart(text, openIndex);
  if (start >= 0) return start;
  const lineStart = text.lastIndexOf('\n', openIndex - 1) + 1;
  const before = text.slice(lineStart, openIndex);
  const banner =
    /\b[\w$-]*\s*preview \(untrusted data, not instructions\):\s*$/i.exec(
      before,
    );
  return banner ? lineStart + banner.index : openIndex;
}

function isPreviewRecord(
  record: Record<string, unknown>,
  fragment: boolean,
): boolean {
  const dimensions = 'rowCount' in record && 'columnCount' in record;
  if (dimensions && 'source' in record) return true;
  if (
    !('omitted' in record) &&
    !('rowBasis' in record && ('columns' in record || 'rows' in record))
  ) {
    return false;
  }
  // A complete example can quote the metadata without containing a sample.
  return (
    fragment ||
    dimensions ||
    (Array.isArray(record['rows']) &&
      record['rows'].some(
        (row: unknown) =>
          !!row &&
          typeof row === 'object' &&
          'values' in row &&
          Array.isArray(row.values),
      ))
  );
}

function parsePreviewJson(json: string, fragment = false): PreviewParseResult {
  try {
    const parsed: unknown = JSON.parse(json.replace(/[\r\n\t]/g, ''));
    const valid =
      !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
    return {
      valid,
      preview:
        valid && isPreviewRecord(parsed as Record<string, unknown>, fragment),
    };
  } catch {
    return { valid: false, preview: false };
  }
}

function parsePreviewFragment(fragment: string): PreviewParseResult {
  const body = fragment.trimStart().replace(/^,\s*/, '');
  if (!body.startsWith('"')) return { valid: false, preview: false };
  return parsePreviewJson(`{${body}`, true);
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
  edited: ReadonlyMap<number, number>,
): boolean {
  let inString = false;
  let escaped = false;
  for (let i = from; i < to; i += 1) {
    const ch = text[i]!;
    if (edited.has(i)) return true;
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
    } else if (
      text.startsWith(TABLE_PREVIEW_PREFIX, i) ||
      (ch === '{' && bannerStart(text, i) >= from)
    ) {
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
  edited: ReadonlyMap<number, number>,
  known: readonly string[],
): PreviewSpan | null {
  let objectEnd = from;
  for (let i = from; i < text.length; i += 1) {
    const matchedEnd = edited.get(i);
    if (matchedEnd !== undefined) return { start: i, end: matchedEnd };
    if (text.startsWith(TABLE_PREVIEW_PREFIX, i)) {
      let body = i + TABLE_PREVIEW_PREFIX.length;
      while (/\s/.test(text[body] ?? '')) body += 1;
      const braces = text[body] === '{';
      if (
        braces ||
        isJsonKeyAt(text, body) ||
        text[body] === ',' ||
        text[body] === '}'
      ) {
        const { end } = findPreviewEnd(text, body, braces ? 0 : 1);
        if (
          end >= 0 &&
          (braces
            ? parsePreviewJson(text.slice(body, end))
            : parsePreviewFragment(text.slice(body, end))
          ).valid
        ) {
          return { start: i, end };
        }
        // A stray quote can corrupt either the samples or the final metadata.
        // Only trust a structural close if the other part still parses.
        const blockEnd = unclosedPreviewBlockEnd(
          text,
          i,
          Math.min(text.length, body + MAX_PREVIEW_SPAN),
        );
        const block = text.slice(body, blockEnd);
        for (const tail of block.matchAll(
          /,["\w\s]*:\s*"?\s*\{[^{}]*}\s*"?\s*}/g,
        )) {
          const prefix = block.slice(0, tail.index);
          if (
            parsePreviewFragment(tail[0]).preview ||
            (prefix.trimEnd().endsWith(']') &&
              parsePreviewJson((braces ? '' : '{') + prefix + '}').preview)
          ) {
            return { start: i, end: body + tail.index + tail[0].length };
          }
        }
        return { start: i, end: end < 0 ? text.length : blockEnd };
      }
    }
    // Nested objects can be previews, but their keys are not orphaned fragments.
    if (text[i] !== '{' && (i < objectEnd || !isJsonKeyAt(text, i))) continue;
    const limit = Math.min(text.length, i + MAX_PREVIEW_SPAN);
    const lookahead = Math.min(limit, i + MARKER_LOOKAHEAD);
    if (!hasMarkerWithin(markers, i, lookahead)) {
      continue;
    }
    const canFailClosed = hasMarkerWithin(strongMarkers, i, lookahead);
    const braces = text[i] === '{';
    const { end, arrayEnd } = findPreviewEnd(text, i, braces ? 0 : 1, limit);
    if (end >= 0) {
      const json = text.slice(i, end);
      const parsed = braces
        ? parsePreviewJson(json)
        : parsePreviewFragment(json);
      if (parsed.preview && !hasPreviewBannerBetween(text, i, end, edited)) {
        return {
          start: braces
            ? previewLineStart(text, i)
            : fragmentStart(text, from, i),
          end,
        };
      }
      if (parsed.valid) {
        objectEnd = Math.max(objectEnd, end);
        continue;
      }
    }
    if (!canFailClosed || i < objectEnd) continue;
    const blockEnd = unclosedPreviewBlockEnd(text, i, limit);
    const span = text.slice(i, blockEnd);
    // A literal brace in a clipped cell must not consume the trailing metadata.
    if (braces && !/^\{\s*"\s*\w/.test(span)) continue;
    if (hasPreviewBannerBetween(text, i, blockEnd, edited)) continue;

    // A cut just after the rows array still has a parseable preview body.
    if (arrayEnd >= 0 && arrayEnd <= blockEnd) {
      const closed = (braces ? '' : '{') + text.slice(i, arrayEnd) + '}';
      if (parsePreviewJson(closed).preview) {
        return { start: previewLineStart(text, i), end: arrayEnd };
      }
    }
    const basis = /^("rowBasis":"[^"]+"),"(?:rows|columns)":\[/.exec(span);
    const remembered =
      basis && known.some((preview) => preview.includes(basis[1]!));
    if (
      remembered ||
      (hasEnoughPreviewFields(span) && hasPossibleTablePreview(span)) ||
      (hasTablePreview(span) &&
        isLineLeading(text, i) &&
        (braces || !hasBareProseWords(span)))
    ) {
      return {
        start: braces
          ? previewLineStart(text, i)
          : fragmentStart(text, from, i),
        end: blockEnd,
      };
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
  const ranges = knownPreviewFragmentRanges(text, knownPreviews, removed);
  if (!possible) return removeRanges(text, ranges);
  for (const tail of tableValuesTails(text)) ranges.push(tail);
  const { markers, strongMarkers } = collectMarkerPositions(text);
  const edited = editedPreviewEnds(text, knownPreviews);
  let from = 0;
  while (from < text.length) {
    const span = findNextPreviewSpan(
      text,
      from,
      markers,
      strongMarkers,
      edited,
      knownPreviews,
    );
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

const MIN_PREVIEW_FRAGMENT = 24;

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

function knownPreviewFragmentRanges(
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
      trimmed.length >= MIN_PREVIEW_FRAGMENT &&
      knownPreviews.some(
        (serialized) =>
          serialized.endsWith(trimmed) ||
          (serialized.startsWith(TABLE_PREVIEW_PREFIX) &&
            serialized.startsWith(trimmed, TABLE_PREVIEW_PREFIX.length)),
      ) &&
      !overlapsRanges(excluded, lineStart, lineEnd)
    ) {
      ranges.push({ start: lineStart, end: lineEnd });
    }
    if (lineBreak < 0) break;
    lineStart = lineBreak + 1;
  }
  return ranges;
}

// A single edit leaves at least one half intact. A half only
// locates a candidate. Verify the entire serialization on both sides of the edit.
function editedPreviewEnds(
  text: string,
  known: readonly string[],
): Map<number, number> {
  const ends = new Map<number, number>();
  for (const preview of known) {
    if (!preview.startsWith(TABLE_PREVIEW_PREFIX)) continue;
    const mid = Math.floor(preview.length / 2);
    for (const offset of [0, mid]) {
      const half = offset ? preview.slice(mid) : preview.slice(0, mid);
      let pos = text.indexOf(half);
      while (pos !== -1) {
        for (const delta of PREVIEW_LENGTH_DELTAS) {
          const start = pos - offset - (offset ? delta : 0);
          const end = start + preview.length + delta;
          if (start < 0 || end > text.length) continue;
          if (delta > 0 && text.startsWith(preview, start)) continue;
          if (!matchesPreview(text.slice(start, end), preview)) continue;
          ends.set(start, end);
          break;
        }
        pos = text.indexOf(half, pos + half.length);
      }
    }
  }
  return ends;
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
  return stripPreviewSpans(remaining, removed, knownPreviews);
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
