/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';
import type { ReplyQuote } from '../utils/reply-quote';
import { SLASH_COMMAND_PATTERN } from '../utils/slash-command-action';
import { tablePreviewOffset } from '../utils/table-preview';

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
    tablePreviewOffset(text) >= 0 ||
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

// Cancelled and queued prompts restore their references as ranges in the text.
export function withoutRestoredSnapshots(
  text: string,
  annotations: readonly DaemonInputAnnotation[],
): string {
  // An edit can add blank lines inside the sample. Only recall the question
  // after the closing omission counts and the tag block's blank line.
  let preview = tablePreviewOffset(text);
  while (preview >= 0) {
    const close = text.indexOf('}}\n', preview);
    const end = close < 0 ? -1 : text.indexOf('\n\n', close);
    if (end < 0) return '';
    const next = tablePreviewOffset(text.slice(close + 2, end));
    if (next < 0) return text.slice(end).trim();
    preview = close + 2 + next;
  }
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
    cursor = end;
  }
  return (body + text.slice(cursor)).trim();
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
