/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  WebShellComposerTag,
  WebShellComposerTagOptions,
} from '../customization';

export const MAX_PREVIEW_SELECTION_TAGS = 10;
export const PREVIEW_SELECTION_MARKER = '[Web Preview Element]';
export type PreviewSelectionAddReason =
  | 'command'
  | 'draft-full'
  | 'unavailable';

export function keepPreviewTags(
  tags: readonly WebShellComposerTag[],
): WebShellComposerTag[] {
  return tags.filter(isPreviewSelectionTag);
}

export function hasPreviewTag(tags: readonly WebShellComposerTag[]): boolean {
  return tags.some(isPreviewSelectionTag);
}

export function isPreviewSelectionTag(tag: WebShellComposerTag): boolean {
  return tag.kind === 'preview-selection';
}

export function previewSelectionMetadata(url: string) {
  return { previewUrl: url };
}

export function previewScope(
  workspaceCwd: string | undefined,
  currentSessionId: string | undefined,
): string {
  return JSON.stringify([workspaceCwd, currentSessionId]);
}

export function previewSelectionUrl(
  tag: WebShellComposerTag,
): string | undefined {
  const metadata = tag.metadata;
  if (metadata && typeof metadata === 'object' && 'previewUrl' in metadata) {
    const url = (metadata as { previewUrl?: unknown }).previewUrl;
    if (typeof url === 'string') return url;
  }
  const match = /^- URL: (.*)$/m.exec(tag.serialized ?? '');
  return match?.[1]?.trim();
}

export function samePreviewSelection(
  left: WebShellComposerTag,
  right: WebShellComposerTag,
): boolean {
  return (
    (left.value ?? '') === (right.value ?? '') &&
    previewSelectionUrl(left) === previewSelectionUrl(right)
  );
}

function isPreviewMetadataLine(line: string): boolean {
  const trimmed = line.trimStart();
  return (
    trimmed.startsWith('- URL: ') ||
    trimmed.startsWith('- Selector: ') ||
    trimmed.startsWith('- Element: ') ||
    trimmed.startsWith('- Text: ')
  );
}

function parsePreviewMetadata(lines: string[], start: number): number | null {
  let cursor = start;
  let hasSelector = false;
  let hasElement = false;
  while (cursor < lines.length) {
    const trimmed = lines[cursor]!.trim();
    if (!isPreviewMetadataLine(trimmed)) break;
    if (trimmed.startsWith('- Selector: ')) hasSelector = true;
    if (trimmed.startsWith('- Element: ')) hasElement = true;
    cursor += 1;
  }
  return hasSelector && hasElement ? cursor : null;
}

export function hasPreviewSelectionText(text: string): boolean {
  if (text.includes(PREVIEW_SELECTION_MARKER)) return true;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    if (
      isPreviewMetadataLine(lines[index]!) &&
      parsePreviewMetadata(lines, index) !== null
    ) {
      return true;
    }
  }
  return false;
}

export function hasPreviewEvidence(
  tags: readonly WebShellComposerTag[],
  annotations: readonly { reference?: { kind?: string } }[] = [],
): boolean {
  return (
    tags.some(isPreviewSelectionTag) ||
    annotations.some(({ reference }) => reference?.kind === 'preview-selection')
  );
}

export function hasPreviewSource(
  tags: readonly WebShellComposerTag[],
  annotations: readonly { reference?: { kind?: string } }[] = [],
  text = '',
): boolean {
  return hasPreviewEvidence(tags, annotations) || hasPreviewSelectionText(text);
}

function isOneEditAway(left: string, right: string): boolean {
  if (left === right) return true;
  if (Math.abs(left.length - right.length) > 1) return false;
  let leftIndex = 0;
  let rightIndex = 0;
  let edits = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    if (left[leftIndex] === right[rightIndex]) {
      leftIndex += 1;
      rightIndex += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (left.length > right.length) {
      leftIndex += 1;
    } else if (left.length < right.length) {
      rightIndex += 1;
    } else {
      leftIndex += 1;
      rightIndex += 1;
    }
  }
  if (leftIndex < left.length || rightIndex < right.length) edits += 1;
  return edits <= 1;
}

const MAX_EDITED_PREVIEW_LINES = 4;

function matchPreviewSelectionBlock(
  lines: string[],
  index: number,
  blocks: readonly string[][],
): number | null {
  for (const block of blocks) {
    if (index + block.length > lines.length) continue;
    let exact = 0;
    let edited = 0;
    let matches = true;
    for (let offset = 0; offset < block.length; offset += 1) {
      const line = lines[index + offset]!;
      const expected = block[offset]!;
      if (line === expected) {
        exact += 1;
        continue;
      }
      if (!isOneEditAway(line, expected)) {
        matches = false;
        break;
      }
      edited += 1;
      if (edited > MAX_EDITED_PREVIEW_LINES) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    if (exact === block.length) return block.length;
    if (block.length > 1 && exact >= 1 && edited <= MAX_EDITED_PREVIEW_LINES) {
      return block.length;
    }
  }
  return null;
}

export function stripPreviewSelectionBlocks(
  text: string,
  known: readonly string[] = [],
): string {
  const blocks = known
    .filter((value) => value.startsWith(PREVIEW_SELECTION_MARKER))
    .map((value) =>
      value.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n'),
    );
  if (blocks.length === 0) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  let removedAny = false;
  let index = 0;
  while (index < lines.length) {
    const matchedLength = matchPreviewSelectionBlock(lines, index, blocks);
    if (matchedLength === null) {
      out.push(lines[index]!);
      index += 1;
      continue;
    }
    removedAny = true;
    index += matchedLength;
    while (index < lines.length && lines[index] === '') index += 1;
    if (out.length > 0 && out[out.length - 1] === '') out.pop();
  }
  if (!removedAny) return text;
  while (out.length > 0 && out[0] === '') out.shift();
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

export function withoutPreviewTags(
  tags: readonly WebShellComposerTag[],
): WebShellComposerTag[] {
  return tags.filter((tag) => !isPreviewSelectionTag(tag));
}

export function mergeHistoryTags(
  parkedTags: readonly WebShellComposerTag[],
  currentTags: readonly WebShellComposerTag[],
): WebShellComposerTag[] {
  return [...parkedTags, ...keepPreviewTags(currentTags)];
}

function previewSelectionKey(tag: WebShellComposerTag): string {
  return `${previewSelectionUrl(tag) ?? ''}\u0000${tag.value ?? ''}`;
}

export function planPreviewSelectionAdd(
  existingTags: readonly WebShellComposerTag[],
  incomingTags: readonly WebShellComposerTag[],
): WebShellComposerTag[] | null {
  const existingPreviews = existingTags.filter(isPreviewSelectionTag);
  const existingByKey = new Map(
    existingPreviews.map((tag) => [previewSelectionKey(tag), tag]),
  );
  const addedByKey = new Map<string, WebShellComposerTag>();
  const addedKeys: string[] = [];
  const passThrough: WebShellComposerTag[] = [];
  let newCount = 0;
  for (const tag of incomingTags) {
    if (!isPreviewSelectionTag(tag)) {
      passThrough.push(tag);
      continue;
    }
    const key = previewSelectionKey(tag);
    const existing = existingByKey.get(key);
    if (existing) {
      if (existing.serialized === tag.serialized) continue;
      const replacement = { ...tag, id: existing.id };
      existingByKey.set(key, replacement);
      if (!addedByKey.has(key)) addedKeys.push(key);
      addedByKey.set(key, replacement);
      continue;
    }
    const staged = addedByKey.get(key);
    if (staged) {
      if (staged.serialized !== tag.serialized) {
        addedByKey.set(key, { ...tag, id: staged.id });
      }
      continue;
    }
    if (existingPreviews.length + newCount >= MAX_PREVIEW_SELECTION_TAGS) {
      return null;
    }
    newCount += 1;
    addedKeys.push(key);
    addedByKey.set(key, tag);
  }
  return [
    ...passThrough,
    ...addedKeys
      .map((key) => addedByKey.get(key))
      .filter((tag): tag is WebShellComposerTag => tag !== undefined),
  ];
}

export function addPreviewSelectionTags(
  editor: {
    getTags?: () => readonly WebShellComposerTag[];
    addTags: (
      tags: readonly WebShellComposerTag[],
      options?: WebShellComposerTagOptions,
    ) => void;
  },
  tags: readonly WebShellComposerTag[],
): true | 'draft-full' {
  const additions = planPreviewSelectionAdd(editor.getTags?.() ?? [], tags);
  if (additions === null) return 'draft-full';
  if (additions.length > 0) editor.addTags(additions, { placement: 'top' });
  return true;
}
