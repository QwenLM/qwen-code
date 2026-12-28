/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';
import type { ReplyQuote } from '../utils/reply-quote';
import { SLASH_COMMAND_PATTERN } from '../utils/slash-command-action';
import { hasTablePreview, TABLE_PREVIEW_PREFIX } from '../utils/table-preview';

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
    hasTablePreview(text) ||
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

const PREVIEW_KEY_PATTERN = new RegExp(
  '^,?[ \\t]*"(?:source|path|messageRow|version|sheet|address|' +
    'uncalculated|previewTruncated|result|scope|search|filters|sort|' +
    'rowBasis|rowCount|columnCount|columns|rows|omitted)"[ \\t]*:',
);

interface PreviewSpan {
  start: number;
  end: number;
}

function findPreviewEnd(text: string, from: number, depth: number): number {
  let inString = false;
  let escaped = false;
  for (let i = from; i < text.length; i += 1) {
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

function isPreviewSyntax(span: string): boolean {
  let inString = false;
  let escaped = false;
  let inNumber = false;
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
      inNumber = false;
      inString = true;
      continue;
    }
    if (inNumber && /[0-9eE+.-]/.test(ch)) continue;
    inNumber = false;
    if (/[0-9+-]/.test(ch)) {
      inNumber = true;
      continue;
    }
    if (ch === 't' && span.startsWith('true', i)) {
      i += 3;
      continue;
    }
    if (ch === 'f' && span.startsWith('false', i)) {
      i += 4;
      continue;
    }
    if (ch === 'n' && span.startsWith('null', i)) {
      i += 3;
      continue;
    }
    if (/[\s{}[\]:,]/.test(ch)) continue;
    return false;
  }
  return true;
}

function unclosedPreviewBlockEnd(text: string, start: number): number {
  let inString = false;
  let escaped = false;
  let cursor = start;
  let end = text.length;
  while (cursor < text.length) {
    const lineEndRaw = text.indexOf('\n', cursor);
    const lineEnd = lineEndRaw < 0 ? text.length : lineEndRaw;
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
    if (lineEndRaw < 0) break;
    const nextStart = lineEndRaw + 1;
    if (nextStart >= text.length) break;
    const nextEndRaw = text.indexOf('\n', nextStart);
    const nextEnd = nextEndRaw < 0 ? text.length : nextEndRaw;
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

function isPreviewKeyAnchor(text: string, index: number): boolean {
  if (text[index] !== '"' && text[index] !== ',') return false;
  if (!PREVIEW_KEY_PATTERN.test(text.slice(index))) return false;
  let before = index - 1;
  let separated = false;
  while (before >= 0 && (text[before] === ' ' || text[before] === '\t')) {
    before -= 1;
    separated = true;
  }
  if (before < 0 || text[before] === '\n') return true;
  return separated && !'{}[],:'.includes(text[before]!);
}

function findNextPreviewSpan(text: string, from: number): PreviewSpan | null {
  for (let i = from; i < text.length; i += 1) {
    if (text.startsWith(TABLE_PREVIEW_PREFIX, i)) {
      const body = i + TABLE_PREVIEW_PREFIX.length;
      let objectStart = body;
      while (/\s/.test(text[objectStart] ?? '')) objectStart += 1;
      if (text[objectStart] === '{') {
        const end = findPreviewEnd(text, objectStart, 0);
        return { start: i, end: end < 0 ? text.length : end };
      }
      const virtual = text.slice(objectStart);
      if (PREVIEW_KEY_PATTERN.test(virtual) || virtual.startsWith('}')) {
        const end = findPreviewEnd(text, body, 1);
        return { start: i, end: end < 0 ? text.length : end };
      }
    }
    if (
      text[i] === '{' &&
      PREVIEW_KEY_PATTERN.test(text.slice(i + 1).trimStart())
    ) {
      const end = findPreviewEnd(text, i, 0);
      if (end >= 0) {
        if (hasTablePreview(text.slice(i, end))) {
          return { start: previewLineStart(text, i), end };
        }
      } else {
        const blockEnd = unclosedPreviewBlockEnd(text, i);
        const span = text.slice(i, blockEnd);
        if (
          hasTablePreview(span) &&
          !hasPreviewBannerBetween(text, i, blockEnd)
        ) {
          return { start: previewLineStart(text, i), end: blockEnd };
        }
      }
    }
    if ((text[i] === '"' || text[i] === ',') && isPreviewKeyAnchor(text, i)) {
      const end = findPreviewEnd(text, i, 1);
      if (end >= 0) {
        if (text[end] !== '}') {
          const span = text.slice(i, end);
          if (hasTablePreview(span) && isPreviewSyntax(span)) {
            return { start: previewLineStart(text, i), end };
          }
        }
      } else {
        const blockEnd = unclosedPreviewBlockEnd(text, i);
        const span = text.slice(i, blockEnd);
        if (
          hasTablePreview(span) &&
          isPreviewSyntax(span) &&
          !hasPreviewBannerBetween(text, i, blockEnd)
        ) {
          return { start: previewLineStart(text, i), end: blockEnd };
        }
      }
    }
  }
  return null;
}

function stripPreviewSpans(text: string, removed: ReadonlySet<string>): string {
  const ranges: PreviewSpan[] = [];
  let from = 0;
  while (from < text.length) {
    const span = findNextPreviewSpan(text, from);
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
      const restOfLine = text.slice(end, lineStop);
      const trimmed = restOfLine.trim();
      if (/^@\S+$/.test(trimmed)) {
        end = lineStop;
      } else if (!trimmed) {
        const nextStart = lineEnd < 0 ? -1 : lineEnd + 1;
        if (nextStart >= 0 && nextStart < text.length) {
          const nextEnd = text.indexOf('\n', nextStart);
          const nextLine = text.slice(
            nextStart,
            nextEnd < 0 ? text.length : nextEnd,
          );
          if (/^@\S+$/.test(nextLine)) {
            end = nextEnd < 0 ? text.length : nextEnd;
          }
        }
      }
    }
    ranges.push({ start: span.start, end });
    from = end;
  }
  if (!ranges.length) return text;
  const kept: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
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

// Cancelled and queued prompts restore their references as ranges in the text.
export function withoutRestoredSnapshots(
  text: string,
  annotations: readonly DaemonInputAnnotation[],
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
  if (!hasTablePreview(remaining)) return remaining;

  // Edits invalidate individual ranges and can insert newlines in a sample.
  // A literal copy of an intact reference in the question stays user text.
  return stripPreviewSpans(remaining, removed);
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
