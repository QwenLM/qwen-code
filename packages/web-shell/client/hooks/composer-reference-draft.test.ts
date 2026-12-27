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
} from './composer-reference-draft';
import { getComposerDraftSession } from './composer-draft-session';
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
