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

export function stripPreviewSelectionBlocks(text: string): string {
  if (!hasPreviewSelectionText(text)) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  let removedAny = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const trimmed = line.trim();
    let blockStart = -1;
    let metadataEnd: number | null = null;
    if (trimmed === PREVIEW_SELECTION_MARKER) {
      metadataEnd = parsePreviewMetadata(lines, index + 1);
      if (metadataEnd !== null) blockStart = index;
    } else if (isPreviewMetadataLine(line)) {
      metadataEnd = parsePreviewMetadata(lines, index);
      if (metadataEnd !== null) {
        const previousTrim = index > 0 ? lines[index - 1]!.trim() : '';
        if (
          index > 0 &&
          (/^\[.*\]$/.test(previousTrim) ||
            previousTrim.includes('Web Preview'))
        ) {
          blockStart = index - 1;
          if (out.length > 0 && out[out.length - 1] === lines[index - 1]) {
            out.pop();
          }
        } else {
          blockStart = index;
        }
      }
    }
    if (blockStart === -1 || metadataEnd === null) {
      out.push(line);
      index += 1;
      continue;
    }
    let end = metadataEnd;
    if (end < lines.length) {
      const fenceMatch = /^(`{3,})html$/.exec(lines[end]!.trim());
      if (fenceMatch) {
        const fence = fenceMatch[1]!;
        let close = end + 1;
        while (close < lines.length && lines[close]!.trim() !== fence) {
          close += 1;
        }
        if (close < lines.length) end = close + 1;
      }
    }
    removedAny = true;
    index = end;
    while (index < lines.length && lines[index]!.trim() === '') index += 1;
    while (out.length > 0 && out[out.length - 1]!.trim() === '') out.pop();
  }
  return removedAny ? out.join('\n').trim() : text;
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
