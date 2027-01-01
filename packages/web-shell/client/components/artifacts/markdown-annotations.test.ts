// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addMarkdownAnnotation,
  captureSelectionContext,
  clearMarkdownAnnotations,
  findMarkdownAnnotationRange,
  getMarkdownAnnotationDocKey,
  MARKDOWN_ANNOTATION_ACTIVE_HIGHLIGHT_NAME,
  MARKDOWN_ANNOTATION_HIGHLIGHT_NAME,
  MARKDOWN_ANNOTATIONS_STORAGE_KEY,
  refreshMarkdownAnnotationsFromStorage,
  removeMarkdownAnnotation,
  syncMarkdownAnnotationHighlights,
  updateMarkdownAnnotation,
} from './markdown-annotations';
import { formatMarkdownNotesBatchForComposer } from './MarkdownSelectionPrompt';

afterEach(() => {
  window.localStorage.clear();
  refreshMarkdownAnnotationsFromStorage();
  vi.restoreAllMocks();
});

describe('markdown-annotations anchoring', () => {
  it('captures surrounding prefix/suffix and disambiguates duplicate phrases', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<p>First alpha target in section one.</p><p>Second beta target in section two.</p>';
    document.body.append(root);
    try {
      const secondParagraph = root.querySelectorAll('p')[1]!;
      const textNode = secondParagraph.firstChild as Text;
      const start = textNode.data.indexOf('target');
      const range = document.createRange();
      range.setStart(textNode, start);
      range.setEnd(textNode, start + 'target'.length);

      const captured = captureSelectionContext(root, range);
      expect(captured.quoteText).toBe('target');
      expect(captured.prefix).toContain('Second beta ');
      expect(captured.suffix).toContain(' in section two.');

      const resolved = findMarkdownAnnotationRange(root, captured);
      expect(resolved).toBeDefined();
      expect(resolved?.startContainer).toBe(textNode);
      expect(resolved?.toString()).toBe('target');
    } finally {
      root.remove();
    }
  });

  it('captures and re-anchors selections spanning multiple inline nodes and element endpoints', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>Use <strong>strict mode</strong> for safety.</p>';
    document.body.append(root);
    try {
      const paragraph = root.querySelector('p')!;
      const range = document.createRange();
      range.selectNodeContents(paragraph);

      const captured = captureSelectionContext(root, range);
      expect(captured.quoteText).toBe('Use strict mode for safety.');

      const resolved = findMarkdownAnnotationRange(root, captured);
      expect(resolved).toBeDefined();
      expect(resolved?.toString()).toBe('Use strict mode for safety.');
    } finally {
      root.remove();
    }
  });

  it('ignores hidden and data-selection-copy-ignore subtrees when anchoring', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<div data-selection-copy-ignore>target inside bar</div><p>Real target inside doc</p>';
    document.body.append(root);
    try {
      const resolved = findMarkdownAnnotationRange(root, {
        quoteText: 'target',
        prefix: '',
        suffix: '',
      });
      expect(resolved).toBeDefined();
      expect(resolved?.startContainer.parentElement?.tagName).toBe('P');
    } finally {
      root.remove();
    }
  });

  it('returns undefined when the anchored passage is removed or edited', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>Updated architecture content.</p>';
    document.body.append(root);
    try {
      const resolved = findMarkdownAnnotationRange(root, {
        quoteText: 'Old removed sentence',
        prefix: 'Before ',
        suffix: ' after',
      });
      expect(resolved).toBeUndefined();
    } finally {
      root.remove();
    }
  });

  it('registers and cleans up passive and active CSS highlights without clobbering unrelated ranges', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>One two three</p>';
    document.body.append(root);

    class FakeHighlight extends Set<Range> {}
    const registry = new Map<string, FakeHighlight>();
    const existingRange = document.createRange();
    const preExisting = new FakeHighlight([existingRange]);
    registry.set(MARKDOWN_ANNOTATION_HIGHLIGHT_NAME, preExisting);

    const originalCSS = window.CSS;
    const originalHighlight = (window as unknown as Record<string, unknown>)
      .Highlight;
    Object.defineProperty(window, 'CSS', {
      configurable: true,
      value: { highlights: registry },
    });
    Object.defineProperty(window, 'Highlight', {
      configurable: true,
      value: FakeHighlight,
    });

    try {
      const textNode = root.querySelector('p')!.firstChild as Text;
      const r1 = document.createRange();
      r1.setStart(textNode, 0);
      r1.setEnd(textNode, 3);
      const r2 = document.createRange();
      r2.setStart(textNode, 4);
      r2.setEnd(textNode, 7);

      const cleanup = syncMarkdownAnnotationHighlights(document, [r1, r2], r2);
      expect(registry.get(MARKDOWN_ANNOTATION_HIGHLIGHT_NAME)?.has(r1)).toBe(
        true,
      );
      expect(registry.get(MARKDOWN_ANNOTATION_HIGHLIGHT_NAME)?.has(r2)).toBe(
        false,
      );
      expect(
        registry.get(MARKDOWN_ANNOTATION_ACTIVE_HIGHLIGHT_NAME)?.has(r2),
      ).toBe(true);

      cleanup?.();
      expect(
        registry.get(MARKDOWN_ANNOTATION_HIGHLIGHT_NAME)?.has(existingRange),
      ).toBe(true);
      expect(registry.get(MARKDOWN_ANNOTATION_HIGHLIGHT_NAME)?.has(r1)).toBe(
        false,
      );
      expect(registry.has(MARKDOWN_ANNOTATION_ACTIVE_HIGHLIGHT_NAME)).toBe(
        false,
      );
    } finally {
      Object.defineProperty(window, 'CSS', {
        configurable: true,
        value: originalCSS,
      });
      Object.defineProperty(window, 'Highlight', {
        configurable: true,
        value: originalHighlight,
      });
      root.remove();
    }
  });
});

describe('markdown-annotations storage and batch formatting', () => {
  it('persists, updates, removes, and clears notes scoped by workspace and path', () => {
    const keyA = getMarkdownAnnotationDocKey('/ws/a', 'docs/plan.md');
    const keyB = getMarkdownAnnotationDocKey('/ws/b', 'docs/plan.md');
    expect(keyA).not.toBe(keyB);

    const created = addMarkdownAnnotation(keyA, {
      workspacePath: 'docs/plan.md',
      quoteText: 'Alpha',
      quoteMarkdown: '**Alpha**',
      prefix: '',
      suffix: '',
      note: 'Expand this',
    });
    expect(created).not.toBeNull();
    expect(
      window.localStorage.getItem(MARKDOWN_ANNOTATIONS_STORAGE_KEY),
    ).toContain('Expand this');

    updateMarkdownAnnotation(keyA, created!.id, 'Rewrite concisely');
    expect(
      window.localStorage.getItem(MARKDOWN_ANNOTATIONS_STORAGE_KEY),
    ).toContain('Rewrite concisely');

    removeMarkdownAnnotation(keyA, created!.id);
    expect(
      window.localStorage.getItem(MARKDOWN_ANNOTATIONS_STORAGE_KEY),
    ).toBeNull();

    addMarkdownAnnotation(keyA, {
      workspacePath: 'docs/plan.md',
      quoteText: 'Beta',
      quoteMarkdown: 'Beta',
      prefix: '',
      suffix: '',
      note: 'Keep',
    });
    clearMarkdownAnnotations(keyA);
    expect(
      window.localStorage.getItem(MARKDOWN_ANNOTATIONS_STORAGE_KEY),
    ).toBeNull();
  });

  it('formats single and multi-note batches cleanly for the composer', () => {
    expect(
      formatMarkdownNotesBatchForComposer({
        workspacePath: 'docs/architecture.md',
        notes: [
          {
            quoteText: 'Single excerpt',
            quoteMarkdown: '**Single excerpt**',
            note: 'Clarify error path',
          },
        ],
      }),
    ).toBe(
      'From `docs/architecture.md`:\n> **Single excerpt**\n\nClarify error path\n',
    );

    expect(
      formatMarkdownNotesBatchForComposer({
        workspacePath: 'docs/`spec`.md',
        notes: [
          {
            quoteText: 'First',
            quoteMarkdown: 'First line\n\nSecond line',
            note: 'Add metrics',
          },
          {
            quoteText: 'Second',
            quoteMarkdown: '**Retry policy**',
            note: 'Cap retries at 3',
          },
        ],
      }),
    ).toBe(
      'From ``docs/`spec`.md``:\n\n1.\n> First line\n>\n> Second line\n\nAdd metrics\n\n2.\n> **Retry policy**\n\nCap retries at 3\n',
    );
  });
});
