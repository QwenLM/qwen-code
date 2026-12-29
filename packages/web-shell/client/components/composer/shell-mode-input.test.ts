import { describe, expect, it, vi } from 'vitest';
import {
  isCommandPrefix,
  isShellBang,
  removeLastMobileShellDraftItem,
  resolveEditorShellInsert,
  resolveMobileShellChange,
  resolveShellComposition,
  resolveShellPaste,
  startsWithShellBang,
  stripLeadingShellBang,
} from './shell-mode-input';
describe('shell-mode-input', () => {
  it('checks only the first non-whitespace character for command prefixes', () => {
    expect(isCommandPrefix(' !pwd')).toBe(true);
    expect(isCommandPrefix('\uFEFF　！pwd')).toBe(true);
    expect(isCommandPrefix('\t/clear')).toBe(true);
    expect(isCommandPrefix('完成！')).toBe(false);
    expect(isCommandPrefix('a/b')).toBe(false);
    expect(isCommandPrefix('　')).toBe(false);
  });

  it('recognizes half-width and full-width bangs', () => {
    expect(isShellBang('!')).toBe(true);
    expect(isShellBang('！')).toBe(true);
    expect(isShellBang('!!')).toBe(false);
    expect(startsWithShellBang('!ls')).toBe(true);
    expect(startsWithShellBang('！ls')).toBe(true);
    expect(startsWithShellBang('ls!')).toBe(false);
    expect(stripLeadingShellBang('!git status')).toBe('git status');
    expect(stripLeadingShellBang('!!git status')).toBe('git status');
    expect(stripLeadingShellBang('！git status')).toBe('git status');
  });
  it('resolves mobile change transitions', () => {
    const base = {
      shellModeEnabled: true,
      composing: false,
      shellMode: false,
    };
    const check = (
      previousValue: string,
      nextValue: string,
      expected: { text: string; enter: boolean } | null,
      shellMode = false,
      overrides: Partial<typeof base> = {},
    ) =>
      expect(
        resolveMobileShellChange({
          ...base,
          ...overrides,
          shellMode,
          previousValue,
          nextValue,
        }),
      ).toEqual(expected);
    check('', '!', { text: '', enter: true });
    check('', '！', { text: '', enter: true });
    check('', '!git status', { text: 'git status', enter: true });
    check('', '！git status', { text: 'git status', enter: true });
    check('', '!git status\n', { text: 'git status', enter: true });
    check('', '!git status\r\n', { text: 'git status', enter: false }, true);
    check('draft', '!draft', null);
    check('draft', 'draft!', null);
    check('draft', '!draft', { text: 'draft', enter: false }, true);
    check('', '!git', { text: 'git', enter: false }, true);
    check('cmd', 'cmd!', null, true);
    check('git status', '!', null, true);
    check('git status', '!!', null, true);
    check('git status', '！!\n', null, true);
    check('git status', '!pwd', { text: 'pwd', enter: false }, true);
    check('git status', '！pwd', { text: 'pwd', enter: false }, true);
    for (const bang of ['!', '！']) {
      check('', bang, { text: '', enter: false }, true);
    }
    for (const previousValue of ['', 'old']) {
      check(
        previousValue,
        '!git\nstatus',
        { text: 'git\nstatus', enter: false },
        true,
      );
    }
    check('git status', '!\n', null, true);
    check('', 'hello', null);
    check('', '!line\nnext', null);
    check('', '!', null, false, { shellModeEnabled: false });
    check('', '！', null, false, { composing: true });
  });
  it('resolves CodeMirror insert transitions', () => {
    const base = {
      shellModeEnabled: true,
      composing: false,
      completionActive: false,
    };
    const check = (
      insert: string,
      doc: string,
      from: number,
      to: number,
      shellMode: boolean,
      expected: {
        handled: boolean;
        enter: boolean;
        collapseSelection?: boolean;
      },
      overrides: Partial<typeof base> = {},
    ) =>
      expect(
        resolveEditorShellInsert({
          ...base,
          ...overrides,
          insert,
          doc,
          from,
          to,
          shellMode,
        }),
      ).toEqual(expected);
    const ENTER = { handled: true, enter: true };
    const HANDLED = { handled: true, enter: false };
    const COLLAPSE = { handled: true, enter: false, collapseSelection: true };
    const NONE = { handled: false, enter: false };
    check('!', '', 0, 0, false, ENTER);
    check('！', '', 0, 0, false, ENTER);
    check('!', '', 0, 0, true, HANDLED);
    check('!', 'cmd', 0, 0, true, HANDLED);
    check('!', 'cmd', 0, 3, true, COLLAPSE);
    check('！', 'git status', 0, 4, true, COLLAPSE);
    check('!', 'cmd', 3, 3, true, NONE);
    check('!', 'draft', 0, 0, false, NONE);
    check('a', '', 0, 0, false, NONE);
    check('！', '', 0, 0, false, NONE, { composing: true });
    check('!', '', 0, 0, false, NONE, { completionActive: true });
    check('!', '', 0, 0, false, NONE, { shellModeEnabled: false });
  });
  it('resolves shell paste transitions', () => {
    const base = { shellModeEnabled: true, draft: '', selectionStart: 0 };
    const paste = (
      text: string,
      shellMode: boolean,
      extra: {
        draft?: string;
        selectionStart?: number;
        selectionEnd?: number;
        shellModeEnabled?: boolean;
      } = {},
    ) => resolveShellPaste({ ...base, shellMode, text, ...extra });
    expect(paste('!git status', false)).toEqual({
      text: 'git status',
      enter: true,
    });
    expect(paste('！git status', false)).toEqual({
      text: 'git status',
      enter: true,
    });
    expect(paste('!git status\n', false)).toEqual({
      text: 'git status',
      enter: true,
    });
    expect(paste('!git\nstatus', false)).toBeNull();
    expect(paste('git status', false)).toBeNull();
    expect(
      paste('!git', false, { draft: 'draft', selectionStart: 5 }),
    ).toBeNull();
    expect(
      paste('!ls', false, { draft: 'echo hi', selectionStart: 0 }),
    ).toBeNull();
    expect(paste('!git status', true)).toEqual({
      text: 'git status',
      enter: false,
    });
    expect(paste('！git status', true)).toEqual({
      text: 'git status',
      enter: false,
    });
    expect(paste('!git\nstatus', true, { selectionStart: 0 })).toEqual({
      text: 'git\nstatus',
      enter: false,
    });
    const trailing = {
      draft: 'echo third',
      selectionStart: 0,
      selectionEnd: 0,
    };
    expect(paste('!git\nstatus\n', true, trailing)).toEqual({
      text: 'git\nstatus\n',
      enter: false,
    });
    expect(
      paste('!git\nstatus\n', true, { ...trailing, selectionEnd: 10 }),
    ).toEqual({ text: 'git\nstatus', enter: false });
    expect(
      paste('!git\nstatus\n', true, { ...trailing, selectionEnd: 5 }),
    ).toEqual({ text: 'git\nstatus\n', enter: false });
    for (const text of ['!\n', '!\r\n', '！\n']) {
      expect(
        paste(text, true, {
          draft: 'echo pwd',
          selectionStart: 0,
          selectionEnd: 5,
        }),
      ).toEqual({ text: '', enter: false });
    }
    expect(paste('!git', true, { selectionStart: 2 })).toBeNull();
    expect(paste('!git', true, { shellModeEnabled: false })).toBeNull();
  });
  it('resolves IME composition commits of leading bangs', () => {
    expect(
      resolveShellComposition({
        before: '',
        after: '！',
        shellMode: false,
        shellModeEnabled: true,
      }),
    ).toEqual({ consume: true, enter: true });
    expect(
      resolveShellComposition({
        before: '',
        after: '！foo',
        shellMode: false,
        shellModeEnabled: true,
      }),
    ).toEqual({ consume: true, enter: true, replacement: 'foo' });
    expect(
      resolveShellComposition({
        before: '',
        after: '！foo',
        shellMode: true,
        shellModeEnabled: true,
      }),
    ).toEqual({ consume: true, enter: false, replacement: 'foo' });
    expect(
      resolveShellComposition({
        before: 'git status',
        after: '！',
        shellMode: true,
        shellModeEnabled: true,
        selectionStart: 0,
      }),
    ).toEqual({ consume: true, enter: false, replacement: 'git status' });
    expect(
      resolveShellComposition({
        before: 'git status',
        after: '！git status',
        shellMode: true,
        shellModeEnabled: true,
        selectionStart: 0,
      }),
    ).toEqual({ consume: true, enter: false, replacement: 'git status' });
    expect(
      resolveShellComposition({
        before: 'status',
        after: '！git status',
        shellMode: true,
        shellModeEnabled: true,
        selectionStart: 0,
      }),
    ).toEqual({ consume: true, enter: false, replacement: 'git status' });
    expect(
      resolveShellComposition({
        before: 'git status',
        after: '！status',
        shellMode: true,
        shellModeEnabled: true,
        selectionStart: 0,
      }),
    ).toEqual({ consume: true, enter: false, replacement: 'git status' });
    expect(
      resolveShellComposition({
        before: 'git status',
        after: 'git！ status',
        shellMode: true,
        shellModeEnabled: true,
        selectionStart: 3,
      }),
    ).toEqual({ consume: false, enter: false });
    expect(
      resolveShellComposition({
        before: '',
        after: '!',
        shellMode: true,
        shellModeEnabled: true,
      }),
    ).toEqual({ consume: true, enter: false });
    expect(
      resolveShellComposition({
        before: '',
        after: 'hello',
        shellMode: false,
        shellModeEnabled: true,
      }),
    ).toEqual({ consume: false, enter: false });
    expect(
      resolveShellComposition({
        before: 'draft',
        after: '！',
        shellMode: false,
        shellModeEnabled: true,
      }),
    ).toEqual({ consume: false, enter: false });
    expect(
      resolveShellComposition({
        before: '',
        after: '！',
        shellMode: false,
        shellModeEnabled: false,
      }),
    ).toEqual({ consume: false, enter: false });
  });
  it('removes mobile shell draft items in pending, tags, files, images order', () => {
    const removeTag = vi.fn();
    const removeFile = vi.fn();
    const removeImage = vi.fn();
    expect(
      removeLastMobileShellDraftItem({
        pendingBatches: 1,
        tags: [{ id: 't1' }],
        removeTag,
        files: ['f1'],
        removeFile,
        images: ['i1'],
        removeImage,
      }),
    ).toBe(true);
    expect(removeTag).not.toHaveBeenCalled();
    expect(removeFile).not.toHaveBeenCalled();
    expect(removeImage).not.toHaveBeenCalled();
    expect(
      removeLastMobileShellDraftItem({
        pendingBatches: 0,
        tags: [{ id: 't1' }, { id: 't-fixed', removable: false }],
        removeTag,
        files: ['f1'],
        removeFile,
        images: ['i1'],
        removeImage,
      }),
    ).toBe(true);
    expect(removeTag).toHaveBeenCalledWith('t1');
    expect(removeFile).not.toHaveBeenCalled();
    expect(removeImage).not.toHaveBeenCalled();
    removeTag.mockClear();
    expect(
      removeLastMobileShellDraftItem({
        pendingBatches: 0,
        tags: [{ id: 't-fixed', removable: false }],
        removeTag,
        files: ['f0', 'f1'],
        removeFile,
        images: ['i0'],
        removeImage,
      }),
    ).toBe(true);
    expect(removeTag).not.toHaveBeenCalled();
    expect(removeFile).toHaveBeenCalledWith(1);
    expect(removeImage).not.toHaveBeenCalled();
    removeFile.mockClear();
    expect(
      removeLastMobileShellDraftItem({
        pendingBatches: 0,
        tags: [],
        removeTag,
        files: [],
        removeFile,
        images: ['i0', 'i1'],
        removeImage,
      }),
    ).toBe(true);
    expect(removeImage).toHaveBeenCalledWith(1);
    removeImage.mockClear();
    expect(
      removeLastMobileShellDraftItem({
        pendingBatches: 0,
        tags: [{ id: 't-fixed', removable: false }],
        removeTag,
        files: [],
        removeFile,
        images: [],
        removeImage,
      }),
    ).toBe(false);
    expect(removeTag).not.toHaveBeenCalled();
    expect(removeFile).not.toHaveBeenCalled();
    expect(removeImage).not.toHaveBeenCalled();
  });
});
