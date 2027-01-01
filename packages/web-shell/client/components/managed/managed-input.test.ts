import { describe, expect, it, vi } from 'vitest';
import {
  encodeManagedInput,
  isManagedInput,
  restoreManagedAttachments,
  restoreManagedDraftQuotes,
  restoreManagedDraftTags,
  restoreManagedDraftText,
  restoreManagedPendingDraft,
} from './managed-input';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { expandPromptWithReplyQuotes } from '../../utils/reply-quote';
import { replyQuote } from '../../test/replyQuoteHelper';
import { pendingDraftSnapshot } from './managed-pending-prompt';

function createEditor(overrides: Partial<EditorHandle> = {}): EditorHandle {
  return {
    clearText: vi.fn(),
    focus: vi.fn(),
    getText: vi.fn(() => ''),
    hasAttachments: vi.fn(() => false),
    hasInput: vi.fn(() => false),
    isShellMode: vi.fn(() => false),
    editShellCommand: vi.fn(),
    retryLast: vi.fn(),
    restoreImages: vi.fn(),
    restoreFiles: vi.fn(),
    retainDraftDuringSessionCreation: (operation) => operation(vi.fn()),
    insertText: vi.fn(),
    setText: vi.fn(),
    saveCurrentDraftToHistory: vi.fn(),
    addTags: vi.fn(),
    removeTag: vi.fn(),
    clear: vi.fn(),
    submit: vi.fn(),
    ...overrides,
  };
}

describe('Managed composer input snapshots', () => {
  it.each([
    ['image/jpeg', btoa('\xff\xd8\xff')],
    ['image/jpg', btoa('\xff\xd8\xff')],
    ['image/gif', 'R0lGODdhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs='],
    ['image/gif', 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'],
    ['image/webp', btoa('RIFF\0\0\0\0WEBP')],
  ])(
    'preserves %s image bytes in new and restored drafts',
    async (mime, data) => {
      const mimeType = mime === 'image/jpg' ? 'image/jpeg' : mime;
      const input = await encodeManagedInput('', [{ data, media_type: mime }]);
      expect(input).toEqual([
        { type: 'input_image', mime_type: mimeType, data },
      ]);
      expect(isManagedInput(JSON.parse(JSON.stringify(input)))).toBe(true);
      expect(
        isManagedInput([{ type: 'input_image', mime_type: mime, data }]),
      ).toBe(true);
    },
  );
  it('restores a JPEG alias with its canonical display MIME', () => {
    const editor = createEditor();
    const data = btoa('\xff\xd8\xff');
    restoreManagedAttachments(editor, [
      { type: 'input_image', mime_type: 'image/jpg', data },
    ]);
    expect(editor.restoreImages).toHaveBeenCalledWith([
      { data, media_type: 'image/jpeg' },
    ]);
  });
  it.each([
    [
      'restores files and images independently even when quote chips report attachments',
      btoa('\x89PNG\r\n\x1a\n'),
      [],
    ],
    [
      'restores only the missing attachment kind',
      'cG5n',
      [{ data: 'cG5n', media_type: 'image/png' }],
    ],
  ])('%s', (_label, data, existingImages) => {
    const editor = createEditor({
      hasAttachments: vi.fn(() => true),
      getImages: vi.fn(() => existingImages),
      getFiles: vi.fn(() => []),
    });
    restoreManagedAttachments(editor, [
      { type: 'input_image', mime_type: 'image/png', data },
      {
        type: 'input_file',
        name: 'notes.md',
        mime_type: 'text/markdown',
        text: 'pinned',
      },
    ]);
    const expectedImage = [{ data, media_type: 'image/png' }];
    if (existingImages.length === 0) {
      expect(editor.restoreImages).toHaveBeenCalledWith(expectedImage);
    } else {
      expect(editor.restoreImages).not.toHaveBeenCalled();
    }
    expect(editor.restoreFiles).toHaveBeenCalledWith([
      { name: 'notes.md', media_type: 'text/markdown', text: 'pinned' },
    ]);
  });
  it('skips replacing an intact managed draft so inline file tags survive failures', () => {
    const intact = createEditor({
      getText: vi.fn(() => '@report.bin Explain'),
    });
    restoreManagedDraftText(
      intact,
      'expanded quote prompt',
      '@report.bin Explain',
    );
    expect(intact.setText).not.toHaveBeenCalled();
    const missing = createEditor({ getText: vi.fn(() => '') });
    restoreManagedDraftText(missing, 'expanded quote prompt', '@report.bin');
    expect(missing.setText).toHaveBeenCalledWith('@report.bin', {
      allowQuotes: false,
    });
  });
  it('restores the draft body without tag prefixes when quote decoding is supported', () => {
    const quote = replyQuote('assistant-touch-pending', 'Quoted excerpt');
    const expanded = expandPromptWithReplyQuotes([quote], '@a.ts\n\nExplain');
    const editor = createEditor({
      getText: vi.fn(() => '@a.ts\n\nExplain'),
      getReplyQuotes: vi.fn(() => [quote]),
      replaceReplyQuotes: vi.fn(),
    });
    expect(restoreManagedDraftText(editor, expanded, 'Explain')).toBe(true);
    expect(editor.setText).toHaveBeenCalledWith('Explain', {
      allowQuotes: false,
    });
  });
  it('replaces pending request quotes exactly, including an empty list', () => {
    const editor = createEditor({ replaceReplyQuotes: vi.fn() });
    restoreManagedDraftQuotes(editor, []);
    expect(editor.replaceReplyQuotes).toHaveBeenCalledWith([]);
  });
  it('restores only direct file attachments and ignores tag-generated snapshots', () => {
    const editor = createEditor({
      getFiles: vi.fn(() => []),
      getImages: vi.fn(() => []),
    });
    restoreManagedAttachments(
      editor,
      [
        { type: 'input_text', text: 'Explain' },
        {
          type: 'input_file',
          name: 'a.ts',
          mime_type: 'text/plain',
          text: 'a',
        },
        {
          type: 'input_file',
          name: 'reference-1-a.ts',
          mime_type: 'text/plain',
          text: 'tagged',
        },
      ],
      1,
    );
    expect(editor.restoreFiles).toHaveBeenCalledWith([
      { name: 'a.ts', media_type: 'text/plain', text: 'a' },
    ]);
  });
  it('skips legacy tag-derived files while file tags exist', () => {
    const editor = createEditor({
      getTags: vi.fn(() => [
        { id: 'f', kind: 'file' as const, value: 'a' },
        {
          id: 'u',
          kind: 'file' as const,
          value: 'd',
          metadata: { managedUpload: { version: 1 } },
        },
      ]),
      getInlineTags: vi.fn(() => [
        { id: 'i', kind: 'file' as const, value: 'c' },
      ]),
      getFiles: vi.fn(() => []),
      getImages: vi.fn(() => []),
    });
    restoreManagedAttachments(editor, [
      { type: 'input_file', name: 'd', mime_type: 'text/plain', text: 'd' },
      { type: 'input_file', name: 'a', mime_type: 'text/plain', text: 'a' },
      { type: 'input_file', name: 'c', mime_type: 'text/plain', text: 'c' },
    ]);
    expect(editor.restoreFiles).toHaveBeenCalledWith([
      { name: 'd', media_type: 'text/plain', text: 'd' },
    ]);
  });
  it('restores missing quote chips without replacing an intact managed draft', () => {
    const quote = replyQuote(
      'assistant-managed-failure',
      'Quoted managed excerpt',
    );
    const editor = createEditor({
      getText: vi.fn(() => 'Why?'),
      getReplyQuotes: vi.fn(() => []),
      restoreReplyQuotes: vi.fn(),
    });
    expect(
      restoreManagedDraftText(
        editor,
        expandPromptWithReplyQuotes([quote], 'Why?'),
        'Why?',
      ),
    ).toBe(false);
    expect(editor.setText).not.toHaveBeenCalled();
    expect(editor.restoreReplyQuotes).toHaveBeenCalledWith([quote]);
  });
  it('restores missing managed draft tags when a failed draft needed full replacement', () => {
    const editor = createEditor({
      getTags: vi.fn(() => [
        { id: 'existing', value: 'existing', serialized: '@existing' },
      ]),
      restoreInlineTags: vi.fn(),
    });
    const topTag = { id: 'missing', value: 'missing', serialized: '@missing' };
    const inlineTag = {
      id: 'file:@report.bin',
      value: 'report.bin',
      serialized: '@report.bin',
    };
    restoreManagedDraftTags(
      editor,
      [{ id: 'existing', value: 'existing', serialized: '@existing' }, topTag],
      [inlineTag],
    );
    expect(editor.addTags).toHaveBeenCalledWith([topTag]);
    expect(editor.restoreInlineTags).toHaveBeenCalledWith([inlineTag]);
  });
  it('restores inline tags at their recorded placements instead of guessing text positions', () => {
    const editor = createEditor({
      restoreInlineTags: vi.fn(),
      restoreInlineTagPlacements: vi.fn(),
    });
    const placement = {
      start: 22,
      end: 28,
      tag: {
        id: 'file:@a.ts',
        value: 'a.ts',
        serialized: '@a.ts',
      },
    };
    restoreManagedDraftTags(editor, [], [placement.tag], [placement]);
    expect(editor.restoreInlineTagPlacements).toHaveBeenCalledWith([placement]);
    expect(editor.restoreInlineTags).not.toHaveBeenCalled();
  });
  it.each([
    ['image/gif', btoa('GIF88a')],
    ['image/gif', btoa('GIF89')],
    ['image/gif', btoa('GIF89\xe1')],
    ['image/gif', btoa('\x89PNG\r\n\x1a\n')],
    ['image/jpg', btoa('GIF89a')],
    ['image/gif', 'R0lGODlh\n'],
    ['image/bmp', btoa('BM')],
    ['image/heic', btoa('heic')],
  ])('refuses invalid or unsupported %s image input', async (mime, data) => {
    expect(
      isManagedInput([{ type: 'input_image', mime_type: mime, data }]),
    ).toBe(false);
    await expect(
      encodeManagedInput('', [{ data, media_type: mime }]),
    ).rejects.toThrow();
  });
  it('freezes UTF-8 Blob contents with text and images before a request can be persisted', async () => {
    const arrayBuffer = vi.fn(
      async () => new TextEncoder().encode('你好\ncontents').buffer,
    );
    const png = btoa('\x89PNG\r\n\x1a\n');
    const input = await encodeManagedInput(
      'Review',
      [{ data: png, media_type: 'image/png' }],
      [
        {
          name: 'notes.md',
          media_type: 'text/markdown',
          data: { size: 16, arrayBuffer } as Blob,
        },
      ],
    );
    expect(input).toEqual([
      { type: 'input_text', text: 'Review' },
      {
        type: 'input_file',
        name: 'notes.md',
        mime_type: 'text/markdown',
        text: '你好\ncontents',
      },
      { type: 'input_image', mime_type: 'image/png', data: png },
    ]);
    const replay: unknown = JSON.parse(JSON.stringify(input));
    expect(isManagedInput(replay)).toBe(true);
    expect(replay).toEqual(input);
    expect(arrayBuffer).toHaveBeenCalledOnce();
  });
  it('accepts a file-only draft and validates restored snapshots as strictly as fresh input', async () => {
    expect(
      await encodeManagedInput(
        '',
        [],
        [{ name: 'script.ts', media_type: '', text: 'const x = 1;' }],
      ),
    ).toEqual([
      {
        type: 'input_file',
        name: 'script.ts',
        mime_type: 'application/octet-stream',
        text: 'const x = 1;',
      },
    ]);
    expect(
      isManagedInput([
        {
          type: 'input_file',
          name: 'secret.pdf',
          mime_type: 'application/pdf',
          text: '%PDF',
        },
      ]),
    ).toBe(false);
    expect(
      isManagedInput([
        { type: 'input_text', text: 'hello', data: 'discarded' },
      ]),
    ).toBe(false);
    expect(
      isManagedInput([
        { type: 'input_image', mime_type: 'image/png', data: 'not-base64' },
      ]),
    ).toBe(false);
  });
  it('refuses binary, malformed UTF-8, empty and oversized files without a partial request', async () => {
    await expect(
      encodeManagedInput(
        '',
        [],
        [{ name: 'a.pdf', media_type: 'application/pdf', text: 'file' }],
      ),
    ).rejects.toThrow('UTF-8');
    await expect(
      encodeManagedInput(
        '',
        [],
        [{ name: 'a.txt', media_type: 'text/plain', text: '' }],
      ),
    ).rejects.toThrow();
    await expect(
      encodeManagedInput(
        '',
        [],
        [{ name: '../a.txt', media_type: 'text/plain', text: 'x' }],
      ),
    ).rejects.toThrow();
    await expect(
      encodeManagedInput(
        '',
        [],
        [
          {
            name: 'a.txt',
            media_type: 'text/plain',
            data: {
              size: 2,
              arrayBuffer: async () => new Uint8Array([255, 255]).buffer,
            } as Blob,
          },
        ],
      ),
    ).rejects.toThrow('not valid UTF-8');
    await expect(
      encodeManagedInput(
        'x'.repeat(8 * 1024 * 1024 - 1000),
        [],
        [{ name: 'a.txt', media_type: 'text/plain', text: 'x'.repeat(1000) }],
      ),
    ).rejects.toThrow('8 MiB');
  });
  it('snapshots a retried failed turn as its own draft source only for an empty composer', () => {
    const quote = replyQuote('q-retry', 'Retry excerpt');
    const draft = replyQuote('q-draft', 'Draft excerpt');
    const expanded = expandPromptWithReplyQuotes([quote], 'Earlier prompt');
    expect(
      pendingDraftSnapshot(true, expanded, {
        draftText: '',
        draftQuotes: [],
        draftDirectFileCount: 0,
      }),
    ).toEqual({
      draftText: 'Earlier prompt',
      draftQuotes: [quote],
      draftDirectFileCount: 0,
      retryTurn: true,
    });
    const kept = pendingDraftSnapshot(true, expanded, {
      draftText: 'draft',
      draftQuotes: [draft],
      draftDirectFileCount: 2,
    });
    expect(kept).toMatchObject({
      draftText: 'draft',
      draftQuotes: [draft],
      draftDirectFileCount: 2,
      draftFromComposer: true,
    });
  });
  it('restores pending prompt snapshots exactly', () => {
    const editor = createEditor({
      replaceReplyQuotes: vi.fn(),
      getTags: vi.fn(() => [
        {
          id: 'file:@stale.txt',
          kind: 'file',
          value: 'stale.txt',
          serialized: '@stale.txt',
        },
      ]),
      addTags: vi.fn(),
      clearAttachments: vi.fn(),
      getInlineTagPlacements: vi.fn(() => []),
      restoreInlineTagPlacements: vi.fn(),
    });
    const quote = replyQuote('q-pending', 'Pending quote');
    const tag = {
      id: 'file:@notes.md',
      kind: 'file',
      value: 'notes.md',
      serialized: '@notes.md',
    } as const;
    const placement = { start: 8, end: 17, tag };
    const body = 'Explain @notes.md';
    const draft = restoreManagedPendingDraft(editor, {
      idempotencyKey: 'p',
      text: expandPromptWithReplyQuotes([quote], body),
      draftText: body,
      draftQuotes: [quote],
      draftTags: [tag],
      draftInlineTags: [tag],
      draftInlineTagPlacements: [placement],
      draftDirectFileCount: 0,
      input: [{ type: 'input_image', mime_type: 'image/png', data: 'cG5n' }],
    });
    expect(draft).toBe(body);
    expect(editor.clearAttachments).toHaveBeenCalled();
    expect(editor.removeTag).toHaveBeenCalledWith('file:@stale.txt');
    expect(editor.setText).toHaveBeenCalledWith(body, { allowQuotes: false });
    expect(editor.replaceReplyQuotes).toHaveBeenCalledWith([quote]);
    expect(editor.addTags).toHaveBeenCalledWith([tag]);
    expect(editor.restoreInlineTagPlacements).toHaveBeenCalledWith([placement]);
    expect(editor.restoreImages).toHaveBeenCalledWith([
      { data: 'cG5n', media_type: 'image/png' },
    ]);
    const preserved = createEditor({
      hasInput: vi.fn(() => true),
      clearAttachments: vi.fn(),
    });
    expect(
      restoreManagedPendingDraft(preserved, {
        idempotencyKey: 'p-retry',
        text: 'Historical prompt',
        draftText: 'keep my draft',
        draftQuotes: [],
        draftFromComposer: true,
      }),
    ).toBe('keep my draft');
    expect(preserved.setText).not.toHaveBeenCalled();
    expect(preserved.clearAttachments).not.toHaveBeenCalled();
  });
});
