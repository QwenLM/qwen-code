// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  REFERENCE_DRAFT_PREFIX,
  loadComposerDraftData,
  restorableDraftTags,
} from './composer-draft-storage';
import { getComposerDraftSession } from './composer-draft-session';
import { rememberPreviewTexts } from './composer-preview-texts';
import { withoutRestoredSnapshots } from './composer-submission';
import type { InlineTagPlacement } from '../utils/composerTag';

const fileTag = {
  id: 'file:notes',
  kind: 'file' as const,
  label: 'notes.txt',
  value: 'src/notes.txt',
  serialized: '@src/notes.txt',
  metadata: { text: 'private' },
};
const codexTag = {
  id: 'builtin:codex',
  label: '@codex',
  value: 'scope',
  serialized: '@codex',
  metadata: { sessionId: 's', cwd: '/w', extra: 'drop' },
};
const previewTag = {
  id: 'preview:cta',
  kind: 'preview-selection' as const,
  label: '<button> Submit',
  value: '#cta-btn',
  serialized: '[Web Preview Element]\n#cta-btn',
  removable: true,
};
const text = 'check @src/notes.txt and @codex';
const inlineTags: InlineTagPlacement[] = [
  {
    start: text.indexOf('@src/notes.txt'),
    end: text.indexOf('@src/notes.txt') + '@src/notes.txt'.length,
    tag: fileTag,
  },
  {
    start: text.indexOf('@codex'),
    end: text.indexOf('@codex') + '@codex'.length,
    tag: codexTag,
  },
];

afterEach(() => {
  localStorage.clear();
});

describe('loadComposerDraftData', () => {
  it('keeps only surviving sample indices when moving a table tag to the top', () => {
    const key = 'qwen-draft-table';
    const serialized = '{"rows":[{"values":["Alice"]}]}';
    const tag = {
      id: 'selection',
      kind: 'table-selection',
      serialized,
      value: 'A2',
    };
    const question = 'compare\n\n"values":["Bob",27]}]}\n\nwhy?';
    const remaining = question + '\n\n"values":["Carol"]}]}\n\nexplain';
    localStorage.setItem(
      key,
      REFERENCE_DRAFT_PREFIX +
        JSON.stringify({
          text: serialized + ' ' + remaining,
          inlineTags: [{ start: 0, end: serialized.length, tag }],
          tags: [codexTag],
          previewValueIndices: [0, 2],
        }),
    );
    const draft = loadComposerDraftData(key, true)!;
    expect(draft.text).toBe(' ' + remaining);
    expect(draft.previewValueIndices).toEqual([1]);
    const known = new Set<string>();
    rememberPreviewTexts(known, [], draft);
    expect(withoutRestoredSnapshots(draft.text, [], [...known])).toBe(
      question + '\n\nexplain',
    );
    expect(loadComposerDraftData(key)?.previewValueIndices).toEqual([0, 2]);
  });

  it('strips file payloads and codex metadata from a stored draft without persisted files', () => {
    const key = 'qwen-draft-stored';
    localStorage.setItem(
      key,
      REFERENCE_DRAFT_PREFIX +
        JSON.stringify({ text, inlineTags, tags: [fileTag, codexTag] }),
    );
    const loaded = loadComposerDraftData(key, true, false);
    expect(loaded?.tags).toEqual([
      {
        id: 'file:notes',
        kind: 'file',
        label: 'notes.txt',
        value: 'src/notes.txt',
        serialized: '@src/notes.txt',
      },
      {
        id: 'builtin:codex',
        label: '@codex',
        value: 'scope',
        serialized: '@codex',
        metadata: { sessionId: 's', cwd: '/w' },
      },
    ]);
    expect(restorableDraftTags(loaded!, false)).toEqual(loaded!.tags);
  });

  it('keeps persisted file tags but still trims codex metadata', () => {
    const key = 'qwen-draft-persisted';
    localStorage.setItem(
      key,
      REFERENCE_DRAFT_PREFIX +
        JSON.stringify({ text, inlineTags, tags: [fileTag, codexTag] }),
    );
    const loaded = loadComposerDraftData(key, false, true);
    expect(loaded?.tags[0]).toEqual(fileTag);
    expect(loaded?.tags[1]).toEqual({
      ...codexTag,
      metadata: { sessionId: 's', cwd: '/w' },
    });
    expect(loaded?.inlineTags).toHaveLength(2);
  });

  it('drops and keeps a stored file-only reference by persistence mode', () => {
    const key = 'qwen-draft-file-only';
    localStorage.setItem(
      key,
      REFERENCE_DRAFT_PREFIX +
        JSON.stringify({
          text: '@src/notes.txt review',
          inlineTags: [
            { start: 0, end: '@src/notes.txt'.length, tag: fileTag },
          ],
          tags: [fileTag],
        }),
    );
    const dropped = loadComposerDraftData(key, false, false);
    expect(dropped?.tags).toEqual([]);
    expect(dropped?.inlineTags).toEqual([]);
    expect(dropped?.text).toBe('@src/notes.txt review');
    const kept = loadComposerDraftData(key, false, true);
    expect(kept?.tags).toEqual([fileTag]);
    expect(kept?.inlineTags).toHaveLength(1);
  });

  it('restores preview-selection tags without persisted files', () => {
    const key = 'qwen-draft-preview-selection';
    localStorage.setItem(
      key,
      REFERENCE_DRAFT_PREFIX +
        JSON.stringify({
          text: 'Make it green',
          inlineTags: [],
          tags: [previewTag],
        }),
    );
    const loaded = loadComposerDraftData(key, false, false);
    expect(loaded?.tags).toEqual([previewTag]);
    expect(restorableDraftTags(loaded!, false)).toEqual([previewTag]);
  });

  it('keeps custom inline references from a shared draft', () => {
    const key = 'qwen-draft-shared';
    const custom = {
      id: 'orders',
      value: 'Orders',
      kind: 'custom-reference',
      serialized: '<ref:orders>',
    };
    const sharedText = `open ${custom.serialized}`;
    const start = sharedText.indexOf(custom.serialized);
    const inline: InlineTagPlacement[] = [
      { start, end: start + custom.serialized.length, tag: custom },
    ];
    const session = getComposerDraftSession(
      key,
      {
        text: sharedText,
        inlineTags: inline,
        tags: [],
        inputAnnotations: [],
      },
      null,
    );
    try {
      expect(loadComposerDraftData(key, false, false)?.inlineTags).toEqual(
        inline,
      );
    } finally {
      session.subscribe(() => {})();
    }
  });
});
