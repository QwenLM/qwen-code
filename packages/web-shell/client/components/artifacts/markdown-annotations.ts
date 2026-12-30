/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import { randomUUID } from '../../utils/random-uuid';

export const MARKDOWN_ANNOTATIONS_STORAGE_KEY =
  'qwen-code-web-shell-markdown-annotations';

export const MARKDOWN_ANNOTATION_HIGHLIGHT_NAME = 'qwen-markdown-annotation';
export const MARKDOWN_ANNOTATION_ACTIVE_HIGHLIGHT_NAME =
  'qwen-markdown-annotation-active';

const MAX_ANNOTATED_DOCUMENTS = 40;
const MAX_NOTES_PER_DOCUMENT = 50;
const SELECTION_CONTEXT_LENGTH = 32;
const IGNORED_TEXT_ANCESTORS =
  '[hidden], [aria-hidden="true"], [data-selection-copy-ignore], button';

export interface MarkdownInlineNote {
  id: string;
  workspacePath: string;
  quoteText: string;
  quoteMarkdown: string;
  prefix: string;
  suffix: string;
  note: string;
  createdAt: number;
}

type NotesByDocument = Record<string, readonly MarkdownInlineNote[]>;

const EMPTY_NOTES: readonly MarkdownInlineNote[] = [];

export function getMarkdownAnnotationDocKey(
  workspaceCwd: string | undefined,
  workspacePath: string,
): string {
  return `${workspaceCwd?.trim() ?? ''}\0${workspacePath.trim()}`;
}

function normalizeNote(raw: unknown): MarkdownInlineNote | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const workspacePath =
    typeof record.workspacePath === 'string' ? record.workspacePath : '';
  const quoteText =
    typeof record.quoteText === 'string' ? record.quoteText : '';
  const quoteMarkdown =
    typeof record.quoteMarkdown === 'string' ? record.quoteMarkdown : '';
  const note = typeof record.note === 'string' ? record.note.trim() : '';
  if (!id || !note || (!quoteText.trim() && !quoteMarkdown.trim())) {
    return null;
  }
  return {
    id,
    workspacePath,
    quoteText,
    quoteMarkdown,
    prefix: typeof record.prefix === 'string' ? record.prefix : '',
    suffix: typeof record.suffix === 'string' ? record.suffix : '',
    note,
    createdAt:
      typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
        ? record.createdAt
        : 0,
  };
}

function normalizeStore(raw: unknown): NotesByDocument {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  const entries: Array<{
    key: string;
    notes: readonly MarkdownInlineNote[];
    latest: number;
  }> = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !Array.isArray(value)) continue;
    const notes: MarkdownInlineNote[] = [];
    let latest = 0;
    for (const item of value) {
      if (notes.length >= MAX_NOTES_PER_DOCUMENT) break;
      const parsed = normalizeNote(item);
      if (!parsed) continue;
      notes.push(parsed);
      if (parsed.createdAt > latest) latest = parsed.createdAt;
    }
    if (notes.length > 0) {
      entries.push({ key, notes, latest });
    }
  }
  entries.sort((a, b) => b.latest - a.latest);
  const result: NotesByDocument = {};
  for (const entry of entries.slice(0, MAX_ANNOTATED_DOCUMENTS)) {
    result[entry.key] = entry.notes;
  }
  return result;
}

function readStoredNotes(): NotesByDocument {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(MARKDOWN_ANNOTATIONS_STORAGE_KEY);
    if (!raw) return {};
    return normalizeStore(JSON.parse(raw));
  } catch {
    return {};
  }
}

let notesByDocument: NotesByDocument = {};
let initialized = false;
let storageListenerAttached = false;
const listeners = new Set<() => void>();

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function ensureInitialized() {
  if (!initialized) {
    initialized = true;
    notesByDocument = readStoredNotes();
  }
  if (!storageListenerAttached && typeof window !== 'undefined') {
    storageListenerAttached = true;
    window.addEventListener('storage', (event) => {
      if (
        event.key !== null &&
        event.key !== MARKDOWN_ANNOTATIONS_STORAGE_KEY
      ) {
        return;
      }
      notesByDocument = readStoredNotes();
      emitChange();
    });
  }
}

function persistStore(next: NotesByDocument) {
  notesByDocument = normalizeStore(next);
  try {
    if (Object.keys(notesByDocument).length === 0) {
      window.localStorage.removeItem(MARKDOWN_ANNOTATIONS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        MARKDOWN_ANNOTATIONS_STORAGE_KEY,
        JSON.stringify(notesByDocument),
      );
    }
  } catch {
    // Keep notes in memory when storage is unavailable or full.
  }
  emitChange();
}

function subscribe(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMarkdownAnnotations(
  docKey: string | undefined,
): readonly MarkdownInlineNote[] {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureInitialized();
      if (!docKey) return EMPTY_NOTES;
      return notesByDocument[docKey] ?? EMPTY_NOTES;
    },
    () => EMPTY_NOTES,
  );
}

export function addMarkdownAnnotation(
  docKey: string,
  input: Omit<MarkdownInlineNote, 'id' | 'createdAt'>,
): MarkdownInlineNote | null {
  ensureInitialized();
  const trimmedNote = input.note.trim();
  if (
    !trimmedNote ||
    (!input.quoteText.trim() && !input.quoteMarkdown.trim())
  ) {
    return null;
  }
  const entry: MarkdownInlineNote = {
    ...input,
    note: trimmedNote,
    id: randomUUID(),
    createdAt: Date.now(),
  };
  const existing = notesByDocument[docKey] ?? [];
  const nextList = [...existing, entry].slice(-MAX_NOTES_PER_DOCUMENT);
  persistStore({
    ...notesByDocument,
    [docKey]: nextList,
  });
  return entry;
}

export function updateMarkdownAnnotation(
  docKey: string,
  id: string,
  note: string,
): void {
  ensureInitialized();
  const trimmed = note.trim();
  if (!trimmed) return;
  const existing = notesByDocument[docKey];
  if (!existing) return;
  const updated = existing.map((item) =>
    item.id === id ? { ...item, note: trimmed } : item,
  );
  persistStore({
    ...notesByDocument,
    [docKey]: updated,
  });
}

export function removeMarkdownAnnotation(docKey: string, id: string): void {
  ensureInitialized();
  const existing = notesByDocument[docKey];
  if (!existing) return;
  const remaining = existing.filter((item) => item.id !== id);
  const next = { ...notesByDocument };
  if (remaining.length === 0) {
    delete next[docKey];
  } else {
    next[docKey] = remaining;
  }
  persistStore(next);
}

export function clearMarkdownAnnotations(docKey: string): void {
  ensureInitialized();
  if (!(docKey in notesByDocument)) return;
  const next = { ...notesByDocument };
  delete next[docKey];
  persistStore(next);
}

export function refreshMarkdownAnnotationsFromStorage(): void {
  initialized = true;
  notesByDocument = readStoredNotes();
  emitChange();
}

interface TextNodeEntry {
  node: Text;
  start: number;
}

function collectVisibleTextNodes(root: HTMLElement): {
  nodes: TextNodeEntry[];
  text: string;
} {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: TextNodeEntry[] = [];
  let text = '';
  for (let next = walker.nextNode(); next; next = walker.nextNode()) {
    const node = next as Text;
    if (node.data && !node.parentElement?.closest(IGNORED_TEXT_ANCESTORS)) {
      nodes.push({ node, start: text.length });
      text += node.data;
    }
  }
  return { nodes, text };
}

export function captureSelectionContext(
  root: HTMLElement,
  range: Range,
  contextLength = SELECTION_CONTEXT_LENGTH,
): { quoteText: string; prefix: string; suffix: string } {
  const { nodes, text } = collectVisibleTextNodes(root);
  const doc = root.ownerDocument;
  const nodeRange = doc.createRange();
  let selectionStart = -1;
  let selectionEnd = -1;

  for (const entry of nodes) {
    nodeRange.selectNodeContents(entry.node);
    // START_TO_END compares this range's end against nodeRange's start.
    if (range.compareBoundaryPoints(Range.START_TO_END, nodeRange) <= 0) {
      break;
    }
    // END_TO_START compares this range's start against nodeRange's end.
    if (range.compareBoundaryPoints(Range.END_TO_START, nodeRange) >= 0) {
      continue;
    }
    const localStart =
      range.startContainer === entry.node ? range.startOffset : 0;
    const localEnd =
      range.endContainer === entry.node ? range.endOffset : entry.node.length;
    if (selectionStart < 0) {
      selectionStart = entry.start + localStart;
    }
    selectionEnd = entry.start + localEnd;
  }

  if (selectionStart < 0 || selectionEnd <= selectionStart) {
    return {
      quoteText: range.toString(),
      prefix: '',
      suffix: '',
    };
  }

  return {
    quoteText: text.slice(selectionStart, selectionEnd),
    prefix: text.slice(
      Math.max(0, selectionStart - contextLength),
      selectionStart,
    ),
    suffix: text.slice(selectionEnd, selectionEnd + contextLength),
  };
}

function findBestMatchOffset(
  text: string,
  quote: string,
  prefix: string,
  suffix: string,
): number {
  if (!quote) return -1;
  let bestStart = -1;
  let bestScore = -1;
  for (let offset = text.indexOf(quote); offset >= 0; ) {
    let left = 0;
    while (
      left < prefix.length &&
      prefix.at(-1 - left) === text[offset - 1 - left]
    ) {
      left++;
    }
    let right = 0;
    while (
      right < suffix.length &&
      suffix[right] === text[offset + quote.length + right]
    ) {
      right++;
    }
    if (left + right > bestScore) {
      bestStart = offset;
      bestScore = left + right;
    }
    if (bestScore === prefix.length + suffix.length) break;
    offset = text.indexOf(quote, offset + 1);
  }
  return bestStart;
}

export function findMarkdownAnnotationRange(
  root: HTMLElement,
  note: Pick<MarkdownInlineNote, 'quoteText' | 'prefix' | 'suffix'>,
): Range | undefined {
  const { nodes, text } = collectVisibleTextNodes(root);
  if (nodes.length === 0) return undefined;

  let quote = note.quoteText;
  let start = findBestMatchOffset(text, quote, note.prefix, note.suffix);
  if (start < 0) {
    const trimmed = quote.trim();
    if (trimmed && trimmed !== quote) {
      quote = trimmed;
      start = findBestMatchOffset(text, quote, note.prefix, note.suffix);
    }
  }
  if (start < 0) return undefined;

  const end = start + quote.length;
  const first = nodes.find((entry) => entry.start + entry.node.length > start);
  const last = nodes.find((entry) => entry.start + entry.node.length >= end);
  if (!first || !last) return undefined;

  const range = root.ownerDocument.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}

export function syncMarkdownAnnotationHighlights(
  doc: Document,
  ranges: readonly Range[],
  activeRange?: Range,
): (() => void) | undefined {
  const view = doc.defaultView;
  const registry = view?.CSS?.highlights;
  if (!registry || !view?.Highlight) return undefined;

  const passiveRanges = activeRange
    ? ranges.filter((range) => range !== activeRange)
    : [...ranges];

  let passiveHighlight: Highlight | undefined;
  if (passiveRanges.length > 0) {
    passiveHighlight =
      registry.get(MARKDOWN_ANNOTATION_HIGHLIGHT_NAME) ?? new view.Highlight();
    for (const range of passiveRanges) {
      passiveHighlight.add(range);
    }
    registry.set(MARKDOWN_ANNOTATION_HIGHLIGHT_NAME, passiveHighlight);
  }

  let activeHighlight: Highlight | undefined;
  if (activeRange) {
    activeHighlight =
      registry.get(MARKDOWN_ANNOTATION_ACTIVE_HIGHLIGHT_NAME) ??
      new view.Highlight();
    activeHighlight.add(activeRange);
    registry.set(MARKDOWN_ANNOTATION_ACTIVE_HIGHLIGHT_NAME, activeHighlight);
  }

  return () => {
    if (passiveHighlight) {
      for (const range of passiveRanges) {
        passiveHighlight.delete(range);
      }
      if (!passiveHighlight.size) {
        registry.delete(MARKDOWN_ANNOTATION_HIGHLIGHT_NAME);
      }
    }
    if (activeHighlight && activeRange) {
      activeHighlight.delete(activeRange);
      if (!activeHighlight.size) {
        registry.delete(MARKDOWN_ANNOTATION_ACTIVE_HIGHLIGHT_NAME);
      }
    }
  };
}
