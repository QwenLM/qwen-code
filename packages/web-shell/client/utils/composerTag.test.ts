import { describe, expect, it } from 'vitest';
import {
  createInputAnnotationsFromComposerTags,
  getComposerTagIconUrl,
  getComposerTagViewModel,
  isBuiltinComposerTagIconUrl,
  isPreviewableFileComposerTag,
  parseUserMessageContentSafely,
  splitComposerTagContentByAnnotations,
} from './composerTag';
import { normalizeDraftTags } from '../hooks/composer-codex-tags';

function referenceAnnotation(
  content: string,
  text: string,
  reference: {
    id: string;
    kind?: string;
    label?: string;
    value?: string;
    serialized?: string;
    removable?: boolean;
  },
) {
  const start = content.indexOf(text);
  if (start < 0) {
    throw new Error(`Missing annotation text: ${text}`);
  }
  return {
    type: 'reference' as const,
    start,
    end: start + text.length,
    text,
    reference,
  };
}

describe('composer tag icon URLs', () => {
  it('uses registered icons for custom tag kinds', () => {
    expect(getComposerTagIconUrl('table', { table: '/icons/table.svg' })).toBe(
      '/icons/table.svg',
    );
  });

  it('falls back to built-in tag icons', () => {
    expect(getComposerTagIconUrl('file')).toBeTruthy();
  });

  it('recognizes only exact built-in tag icon URLs', () => {
    for (const kind of ['extension', 'file', 'mcp', 'skill'] as const) {
      const iconUrl = getComposerTagIconUrl(kind);
      expect(iconUrl).toMatch(/^data:image\/svg\+xml/);
      expect(isBuiltinComposerTagIconUrl(iconUrl)).toBe(true);
    }
    expect(
      isBuiltinComposerTagIconUrl(
        'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" />',
      ),
    ).toBe(false);
    expect(isBuiltinComposerTagIconUrl('javascript:alert(1)')).toBe(false);
  });

  it('ignores inherited object properties', () => {
    const icons = Object.create({ table: '/icons/table.svg' }) as Record<
      string,
      string
    >;

    expect(getComposerTagIconUrl('table', icons)).toBeUndefined();
    expect(getComposerTagIconUrl('toString')).toBeUndefined();
  });
});

describe('getComposerTagViewModel', () => {
  it('returns display fields for custom tags', () => {
    expect(
      getComposerTagViewModel({
        id: 'custom:1',
        label: '  Dataset  ',
        value: '  users.csv  ',
      }),
    ).toEqual({
      tagLabel: 'Dataset',
      tagValue: 'users.csv',
      fallback: 'custom:1',
      iconUrl: undefined,
    });
  });

  it('hides labels for built-in tag kinds and resolves icons', () => {
    const model = getComposerTagViewModel({
      id: 'file:@.qwen/',
      kind: 'file',
      label: 'File',
      value: '.qwen/',
    });

    expect(model.tagLabel).toBe('');
    expect(model.tagValue).toBe('.qwen/');
    expect(model.fallback).toBe('file:@.qwen/');
    expect(model.iconUrl).toBeTruthy();
  });

  it('uses custom icon maps when provided', () => {
    expect(
      getComposerTagViewModel(
        {
          id: 'file:@src/index.ts',
          kind: 'file',
          value: 'src/index.ts',
        },
        { file: '/custom-file.svg' },
      ).iconUrl,
    ).toBe('/custom-file.svg');
  });

  it('uses fallback when tag has no display text', () => {
    expect(getComposerTagViewModel({ id: 'tag-id' })).toEqual({
      tagLabel: '',
      tagValue: '',
      fallback: 'tag-id',
      iconUrl: undefined,
    });
  });

  it('keeps labels for custom tag kinds', () => {
    expect(
      getComposerTagViewModel({
        id: 'dataset:users',
        kind: 'dataset',
        label: 'Dataset',
        value: 'users',
      }),
    ).toEqual({
      tagLabel: 'Dataset',
      tagValue: 'users',
      fallback: 'dataset:users',
      iconUrl: undefined,
    });
  });
});

describe('isPreviewableFileComposerTag', () => {
  it('accepts files and rejects directories', () => {
    expect(
      isPreviewableFileComposerTag({
        id: 'file:@notes.txt',
        kind: 'file',
        value: 'notes.txt',
        metadata: { fileKind: 'file' },
      }),
    ).toBe(true);
    expect(
      isPreviewableFileComposerTag({
        id: 'file:@docs/',
        kind: 'file',
        value: 'docs',
        metadata: { fileKind: 'directory' },
      }),
    ).toBe(false);
  });
});

describe('parseUserMessageContentSafely', () => {
  it('rejects an empty parser result', () => {
    expect(
      parseUserMessageContentSafely('original', () => [], 'test warning'),
    ).toBeNull();
  });

  it('rejects a non-array parser result', () => {
    const parser = (() => 'not an array') as unknown as Parameters<
      typeof parseUserMessageContentSafely
    >[1];

    expect(
      parseUserMessageContentSafely('original', parser, 'test warning'),
    ).toBeNull();
  });

  it('rejects a text part with non-string text', () => {
    const parser = (() => [{ type: 'text', text: 1 }]) as unknown as Parameters<
      typeof parseUserMessageContentSafely
    >[1];

    expect(
      parseUserMessageContentSafely('original', parser, 'test warning'),
    ).toBeNull();
  });

  it('rejects a tag without an id', () => {
    const parser = (() => [
      { type: 'tag', tag: { value: 'orders' } },
    ]) as unknown as Parameters<typeof parseUserMessageContentSafely>[1];

    expect(
      parseUserMessageContentSafely('original', parser, 'test warning'),
    ).toBeNull();
  });

  it('allows valid non-round-tripping parts when source preservation is omitted', () => {
    const parts = parseUserMessageContentSafely(
      'original',
      () => [{ type: 'text', text: 'rewritten' }],
      'test warning',
    );

    expect(parts).toEqual([{ type: 'text', text: 'rewritten' }]);
  });

  it('rejects valid non-round-tripping parts when source preservation is required', () => {
    const parts = parseUserMessageContentSafely(
      'original',
      () => [{ type: 'text', text: 'rewritten' }],
      'test warning',
      { requireSourcePreservation: true },
    );

    expect(parts).toBeNull();
  });
});

describe('composer tag input annotations', () => {
  it('preserves file kinds for replayed tags', () => {
    const content = '@docs/';
    const annotations = createInputAnnotationsFromComposerTags(content, [
      {
        id: 'file:@docs/',
        kind: 'file',
        value: 'docs',
        metadata: { fileKind: 'directory' },
        serialized: content,
      },
    ]);

    expect(annotations[0]?.reference.metadata).toEqual({
      fileKind: 'directory',
    });
    expect(splitComposerTagContentByAnnotations(content, annotations)).toEqual([
      {
        type: 'reference',
        tag: expect.objectContaining({
          metadata: { fileKind: 'directory' },
        }),
      },
    ]);
  });

  it('creates reference annotations using ranges from final prompt text', () => {
    expect(
      createInputAnnotationsFromComposerTags('@dataset:users\n\nshow rows', [
        {
          id: 'dataset:users',
          kind: 'dataset',
          label: 'Dataset',
          value: 'users',
          serialized: '@dataset:users',
        },
      ]),
    ).toEqual([
      {
        type: 'reference',
        start: 0,
        end: 14,
        text: '@dataset:users',
        reference: {
          id: 'dataset:users',
          kind: 'dataset',
          label: 'Dataset',
          value: 'users',
          serialized: '@dataset:users',
        },
      },
    ]);
  });

  it('creates annotations for extensionless file references', () => {
    expect(
      createInputAnnotationsFromComposerTags(
        '@Makefile @LICENSE @src/Makefile',
        [
          {
            id: 'file:@Makefile',
            kind: 'file',
            value: 'Makefile',
            serialized: '@Makefile',
          },
          {
            id: 'file:@LICENSE',
            kind: 'file',
            value: 'LICENSE',
            serialized: '@LICENSE',
          },
          {
            id: 'file:@src/Makefile',
            kind: 'file',
            value: 'src/Makefile',
            serialized: '@src/Makefile',
          },
        ],
      ),
    ).toEqual([
      {
        type: 'reference',
        start: 0,
        end: 9,
        text: '@Makefile',
        reference: {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        },
      },
      {
        type: 'reference',
        start: 10,
        end: 18,
        text: '@LICENSE',
        reference: {
          id: 'file:@LICENSE',
          kind: 'file',
          value: 'LICENSE',
          serialized: '@LICENSE',
        },
      },
      {
        type: 'reference',
        start: 19,
        end: 32,
        text: '@src/Makefile',
        reference: {
          id: 'file:@src/Makefile',
          kind: 'file',
          value: 'src/Makefile',
          serialized: '@src/Makefile',
        },
      },
    ]);
  });

  it('returns no annotations for empty tags', () => {
    expect(
      createInputAnnotationsFromComposerTags('show @Makefile', []),
    ).toEqual([]);
  });

  it('skips tags whose serialized text is absent from the prompt', () => {
    expect(
      createInputAnnotationsFromComposerTags('show @Makefile', [
        {
          id: 'file:@LICENSE',
          kind: 'file',
          value: 'LICENSE',
          serialized: '@LICENSE',
        },
        {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        },
      ]),
    ).toEqual([
      {
        type: 'reference',
        start: 5,
        end: 14,
        text: '@Makefile',
        reference: {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        },
      },
    ]);
  });

  it('matches repeated serialized references in order', () => {
    expect(
      createInputAnnotationsFromComposerTags('@file @file', [
        {
          id: 'file:first',
          kind: 'file',
          value: 'first',
          serialized: '@file',
        },
        {
          id: 'file:second',
          kind: 'file',
          value: 'second',
          serialized: '@file',
        },
      ]),
    ).toEqual([
      {
        type: 'reference',
        start: 0,
        end: 5,
        text: '@file',
        reference: {
          id: 'file:first',
          kind: 'file',
          value: 'first',
          serialized: '@file',
        },
      },
      {
        type: 'reference',
        start: 6,
        end: 11,
        text: '@file',
        reference: {
          id: 'file:second',
          kind: 'file',
          value: 'second',
          serialized: '@file',
        },
      },
    ]);
  });

  it('uses known placements instead of matching earlier identical text', () => {
    // Issue #12980: plain text spelled like a chip's serialized text must
    // not steal the chip's annotation.
    const content = 'literal @foo then @foo';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [],
        [
          {
            start: 18,
            end: 22,
            tag: { id: 'file:@foo', kind: 'file', value: '@foo' },
          },
        ],
      ),
    ).toEqual([
      {
        type: 'reference',
        start: 18,
        end: 22,
        text: '@foo',
        reference: { id: 'file:@foo', kind: 'file', value: '@foo' },
      },
    ]);
  });

  it('combines searched tags with known inline placements', () => {
    const content = '@ctx\n\nliteral @foo then @foo';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [{ id: 'file:@ctx', kind: 'file', value: '@ctx' }],
        [
          {
            start: 24,
            end: 28,
            tag: { id: 'file:@foo', kind: 'file', value: '@foo' },
          },
        ],
      ).map(({ start, end, reference }) => [start, end, reference.id]),
    ).toEqual([
      [0, 4, 'file:@ctx'],
      [24, 28, 'file:@foo'],
    ]);
  });

  it('skips known placements whose range does not match the prompt text', () => {
    const content = 'literal @foo then @foo';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [],
        [
          {
            start: 0,
            end: 4,
            tag: { id: 'file:@foo', kind: 'file', value: '@foo' },
          },
          {
            start: 8,
            end: 30,
            tag: { id: 'file:@bar', kind: 'file', value: '@bar' },
          },
        ],
      ),
    ).toEqual([]);
  });

  it('falls back to a unique textual match when a known placement is stale', () => {
    // The editor range no longer matches the prompt text (the document text
    // under a chip drifted from its serialized form, e.g. an edit inside the
    // chip's range): a serialized form occurring exactly once can still be
    // annotated without risking the wrong span, while a repeated one stays
    // plain text.
    const content = 'open @foo and @bar then @foo';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [],
        [
          {
            start: 0,
            end: 3,
            tag: { id: 'file:@bar', kind: 'file', value: '@bar' },
          },
          {
            start: 0,
            end: 3,
            tag: { id: 'file:@foo', kind: 'file', value: '@foo' },
          },
        ],
      ),
    ).toEqual([
      {
        type: 'reference',
        start: 14,
        end: 18,
        text: '@bar',
        reference: { id: 'file:@bar', kind: 'file', value: '@bar' },
      },
    ]);
  });

  it('recovers a stale placement whose true occurrence is behind its recorded start', () => {
    // The first chip's inserted text was longer than its serialized form, so
    // every later chip's recorded range sits past its true position. The
    // fallback therefore has to search the whole prompt: anchoring the search
    // at the stale start would silently drop the later chip's annotation.
    const content = '@alpha X @beta';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [],
        [
          {
            start: 0,
            end: 12,
            tag: { id: 'file:@alpha', kind: 'file', value: '@alpha' },
          },
          {
            start: 15,
            end: 21,
            tag: { id: 'file:@beta', kind: 'file', value: '@beta' },
          },
        ],
      ).map(({ start, end, reference }) => [start, end, reference.id]),
    ).toEqual([
      [0, 6, 'file:@alpha'],
      [9, 14, 'file:@beta'],
    ]);
  });

  it('uses annotations for custom provider references', () => {
    expect(
      splitComposerTagContentByAnnotations('open @dataset:users now', [
        {
          type: 'reference',
          start: 5,
          end: 19,
          text: '@dataset:users',
          reference: {
            id: 'dataset:users',
            kind: 'dataset',
            label: 'Dataset',
            value: 'users',
            serialized: '@dataset:users',
          },
        },
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'dataset:users',
          kind: 'dataset',
          label: 'Dataset',
          value: 'users',
          serialized: '@dataset:users',
        },
      },
      { type: 'text', text: ' now' },
    ]);
  });

  it('uses annotations for extensionless file references', () => {
    const content = 'open @Makefile and @src/Makefile';

    expect(
      splitComposerTagContentByAnnotations(content, [
        referenceAnnotation(content, '@Makefile', {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        }),
        referenceAnnotation(content, '@src/Makefile', {
          id: 'file:@src/Makefile',
          kind: 'file',
          value: 'src/Makefile',
          serialized: '@src/Makefile',
        }),
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        },
      },
      { type: 'text', text: ' and ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@src/Makefile',
          kind: 'file',
          value: 'src/Makefile',
          serialized: '@src/Makefile',
        },
      },
    ]);
  });

  it('keeps MCP resource trailing punctuation from annotations', () => {
    const serialized = '@docs\\:res\\://doc.';
    const content = `open ${serialized} now`;

    expect(
      splitComposerTagContentByAnnotations(content, [
        referenceAnnotation(content, serialized, {
          id: `mcp:${serialized}`,
          kind: 'mcp',
          value: 'docs:res://doc.',
          serialized,
        }),
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'mcp:@docs\\:res\\://doc.',
          kind: 'mcp',
          value: 'docs:res://doc.',
          serialized: '@docs\\:res\\://doc.',
        },
      },
      { type: 'text', text: ' now' },
    ]);
  });

  it('keeps escaped trailing punctuation from annotations', () => {
    const serialized = '@path\\:';
    const content = `open ${serialized}`;

    expect(
      splitComposerTagContentByAnnotations(content, [
        referenceAnnotation(content, serialized, {
          id: `file:${serialized}`,
          kind: 'file',
          value: 'path:',
          serialized,
        }),
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@path\\:',
          kind: 'file',
          value: 'path:',
          serialized: '@path\\:',
        },
      },
    ]);
  });

  it('leaves unannotated references as text', () => {
    expect(splitComposerTagContentByAnnotations('list @.qwen/ files')).toEqual([
      { type: 'text', text: 'list @.qwen/ files' },
    ]);
  });

  it('leaves invalid annotation ranges as text', () => {
    expect(
      splitComposerTagContentByAnnotations('list @.qwen/ files', [
        {
          type: 'reference',
          start: 5,
          end: 12,
          text: '@wrong/',
          reference: {
            id: 'file:@wrong/',
            kind: 'file',
            value: 'wrong/',
            serialized: '@wrong/',
          },
        },
      ]),
    ).toEqual([{ type: 'text', text: 'list @.qwen/ files' }]);
  });

  it('leaves malformed reference annotations as text', () => {
    expect(
      splitComposerTagContentByAnnotations('list @.qwen/ files', [
        {
          type: 'reference',
          start: 5,
          end: 12,
          text: '@.qwen/',
        } as unknown as DaemonInputAnnotation,
      ]),
    ).toEqual([{ type: 'text', text: 'list @.qwen/ files' }]);
  });

  it('skips non-object annotation entries from untrusted metadata', () => {
    const content = 'open @one';
    expect(
      splitComposerTagContentByAnnotations(content, [
        null,
        referenceAnnotation(content, '@one', {
          id: 'file:@one',
          kind: 'file',
          value: 'one',
          serialized: '@one',
        }),
        undefined,
      ] as unknown as DaemonInputAnnotation[]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@one',
          kind: 'file',
          value: 'one',
          serialized: '@one',
        },
      },
    ]);
    expect(
      splitComposerTagContentByAnnotations(content, [
        null,
      ] as unknown as DaemonInputAnnotation[]),
    ).toEqual([{ type: 'text', text: 'open @one' }]);
  });

  it('skips overlapping annotations', () => {
    expect(
      splitComposerTagContentByAnnotations('open @one @two', [
        {
          type: 'reference',
          start: 5,
          end: 9,
          text: '@one',
          reference: {
            id: 'file:@one',
            kind: 'file',
            value: 'one',
            serialized: '@one',
          },
        },
        {
          type: 'reference',
          start: 8,
          end: 13,
          text: 'e @tw',
          reference: {
            id: 'file:overlap',
            kind: 'file',
            value: 'overlap',
            serialized: 'e @tw',
          },
        },
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@one',
          kind: 'file',
          value: 'one',
          serialized: '@one',
        },
      },
      { type: 'text', text: ' @two' },
    ]);
  });

  it('never marks local-device file references as remote workspace previews', () => {
    expect(
      isPreviewableFileComposerTag({
        id: 'local-file:dir:README.md',
        kind: 'file',
        label: 'dir/README.md · On device',
        value: 'dir/README.md · On device',
        serialized: '@local-files/README.md',
        metadata: {
          fileKind: 'file',
          filePath: 'README.md',
          localFile: {
            source: 'local-device',
            rootName: 'dir',
            path: 'README.md',
          },
        },
      }),
    ).toBe(false);
    expect(
      isPreviewableFileComposerTag({
        id: 'file:@README.md',
        kind: 'file',
        value: 'README.md',
        metadata: { fileKind: 'file', filePath: 'README.md' },
      }),
    ).toBe(true);
  });
});

describe('normalizeDraftTags', () => {
  it('keeps mixed chips without persisting arbitrary metadata', () => {
    const file = { id: 'file:a', kind: 'file', serialized: '@a' };
    const codex = { id: 'builtin:codex', serialized: '@codex' };
    const unknown = {
      id: 'unknown',
      serialized: '@unknown',
      metadata: { text: 'private' },
    };
    const reference = { id: 'unknown', serialized: '@unknown' };
    expect(normalizeDraftTags({ tags: [unknown], inlineTags: [] })).toEqual({
      tags: [],
      inlineTags: [],
    });
    expect(
      normalizeDraftTags({
        tags: [file, codex, unknown],
        inlineTags: [
          { start: 0, end: 2, tag: codex },
          { start: 3, end: 11, tag: unknown },
        ],
      }),
    ).toEqual({
      tags: [file, codex, reference],
      inlineTags: [
        { start: 0, end: 2, tag: codex },
        { start: 3, end: 11, tag: reference },
      ],
    });
  });
});
