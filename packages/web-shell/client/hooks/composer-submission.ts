/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';
import type { ReplyQuote } from '../utils/reply-quote';
import { SLASH_COMMAND_PATTERN } from '../utils/slash-command-action';
import { hasTablePreview } from '../utils/table-preview';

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

interface PreviewScanState {
  depth: number;
  inString: boolean;
  escaped: boolean;
  started: boolean;
}

// Find the end of the serialized preview object without treating braces inside
// string values or a trailing question as structural closes.
function advancePreviewScan(
  line: string,
  from: number,
  state: PreviewScanState,
): { tail: string } | null {
  for (let i = from; i < line.length; i += 1) {
    const ch = line[i]!;
    if (!state.started) {
      if (ch === '{') {
        state.started = true;
        state.depth = 1;
      }
      continue;
    }
    if (state.inString) {
      if (state.escaped) {
        state.escaped = false;
      } else if (ch === '\\') {
        state.escaped = true;
      } else if (ch === '"') {
        state.inString = false;
      }
      continue;
    }
    if (ch === '"') {
      state.inString = true;
    } else if (ch === '{') {
      state.depth += 1;
    } else if (ch === '}') {
      state.depth -= 1;
      if (state.depth > 0) continue;
      const tail = line.slice(i + 1).trim();
      if (tail && /^[,:"\]}{]/.test(tail)) {
        state.depth = 1;
        continue;
      }
      return { tail };
    }
  }
  return null;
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
  const lines: string[] = [];
  let inPreview = false;
  let afterPreview = false;
  let scan: PreviewScanState | null = null;
  for (const line of remaining.split('\n')) {
    if (inPreview || (hasTablePreview(line) && !removed.has(line))) {
      let result: { tail: string } | null = null;
      if (!inPreview) {
        const start = line.indexOf('{');
        if (start < 0) {
          inPreview = true;
          afterPreview = true;
          scan = null;
          continue;
        }
        scan = { depth: 0, inString: false, escaped: false, started: false };
        result = advancePreviewScan(line, start, scan);
        if (result) {
          scan = null;
        } else {
          inPreview = true;
          afterPreview = true;
          continue;
        }
      } else if (scan) {
        result = advancePreviewScan(line, 0, scan);
        if (result) {
          scan = null;
          inPreview = false;
        } else {
          afterPreview = true;
          continue;
        }
      } else {
        afterPreview = true;
        continue;
      }
      afterPreview = true;
      if (result.tail) {
        afterPreview = false;
        lines.push(result.tail);
      }
      continue;
    }
    if (afterPreview && /^@\S+$/.test(line)) continue;
    afterPreview = false;
    lines.push(line);
  }
  return lines.join('\n').trim();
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
