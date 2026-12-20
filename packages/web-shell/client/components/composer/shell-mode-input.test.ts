import { describe, expect, it, vi } from 'vitest';
import {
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
    expect(
      resolveMobileShellChange({ ...base, previousValue: '', nextValue: '!' }),
    ).toEqual({ text: '', enter: true });
    expect(
      resolveMobileShellChange({ ...base, previousValue: '', nextValue: '！' }),
    ).toEqual({ text: '', enter: true });
    expect(
      resolveMobileShellChange({
        ...base,
        previousValue: '',
        nextValue: '!git status',
      }),
    ).toEqual({ text: 'git status', enter: true });
    expect(
      resolveMobileShellChange({
        ...base,
        previousValue: '',
        nextValue: '！git status',
      }),
    ).toEqual({ text: 'git status', enter: true });
    expect(
      resolveMobileShellChange({
        ...base,
        previousValue: '',
        nextValue: '!git status\n',
      }),
    ).toEqual({ text: 'git status', enter: true });
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: '',
        nextValue: '!git status\r\n',
      }),
    ).toEqual({ text: 'git status', enter: false });
    expect(
      resolveMobileShellChange({
        ...base,
        previousValue: 'draft',
        nextValue: '!draft',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        previousValue: 'draft',
        nextValue: 'draft!',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: 'draft',
        nextValue: '!draft',
      }),
    ).toEqual({ text: 'draft', enter: false });
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: '',
        nextValue: '!git',
      }),
    ).toEqual({ text: 'git', enter: false });
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: 'cmd',
        nextValue: 'cmd!',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: 'git status',
        nextValue: '!',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: 'git status',
        nextValue: '!!',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: 'git status',
        nextValue: '！!\n',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: 'git status',
        nextValue: '!pwd',
      }),
    ).toEqual({ text: 'pwd', enter: false });
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: 'git status',
        nextValue: '！pwd',
      }),
    ).toEqual({ text: 'pwd', enter: false });
    for (const bang of ['!', '！']) {
      expect(
        resolveMobileShellChange({
          ...base,
          shellMode: true,
          previousValue: '',
          nextValue: bang,
        }),
      ).toEqual({ text: '', enter: false });
    }
    for (const previousValue of ['', 'old']) {
      expect(
        resolveMobileShellChange({
          ...base,
          shellMode: true,
          previousValue,
          nextValue: '!git\nstatus',
        }),
      ).toEqual({ text: 'git\nstatus', enter: false });
    }
    expect(
      resolveMobileShellChange({
        ...base,
        shellMode: true,
        previousValue: 'git status',
        nextValue: '!\n',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        previousValue: '',
        nextValue: 'hello',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        previousValue: '',
        nextValue: '!line\nnext',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        shellModeEnabled: false,
        previousValue: '',
        nextValue: '!',
      }),
    ).toBeNull();
    expect(
      resolveMobileShellChange({
        ...base,
        composing: true,
        previousValue: '',
        nextValue: '！',
      }),
    ).toBeNull();
  });
  it('resolves CodeMirror insert transitions', () => {
    const base = {
      shellModeEnabled: true,
      composing: false,
      completionActive: false,
    };
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: '!',
        doc: '',
        from: 0,
        to: 0,
        shellMode: false,
      }),
    ).toEqual({ handled: true, enter: true });
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: '！',
        doc: '',
        from: 0,
        to: 0,
        shellMode: false,
      }),
    ).toEqual({ handled: true, enter: true });
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: '!',
        doc: '',
        from: 0,
        to: 0,
        shellMode: true,
      }),
    ).toEqual({ handled: true, enter: false });
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: '!',
        doc: 'cmd',
        from: 0,
        to: 0,
        shellMode: true,
      }),
    ).toEqual({ handled: true, enter: false });
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: '!',
        doc: 'cmd',
        from: 0,
        to: 3,
        shellMode: true,
      }),
    ).toEqual({ handled: true, enter: false, collapseSelection: true });
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: '！',
        doc: 'git status',
        from: 0,
        to: 4,
        shellMode: true,
      }),
    ).toEqual({ handled: true, enter: false, collapseSelection: true });
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: '!',
        doc: 'cmd',
        from: 3,
        to: 3,
        shellMode: true,
      }),
    ).toEqual({ handled: false, enter: false });
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: '!',
        doc: 'draft',
        from: 0,
        to: 0,
        shellMode: false,
      }),
    ).toEqual({ handled: false, enter: false });
    expect(
      resolveEditorShellInsert({
        ...base,
        insert: 'a',
        doc: '',
        from: 0,
        to: 0,
        shellMode: false,
      }),
    ).toEqual({ handled: false, enter: false });
    expect(
      resolveEditorShellInsert({
        ...base,
        composing: true,
        insert: '！',
        doc: '',
        from: 0,
        to: 0,
        shellMode: false,
      }),
    ).toEqual({ handled: false, enter: false });
    expect(
      resolveEditorShellInsert({
        ...base,
        completionActive: true,
        insert: '!',
        doc: '',
        from: 0,
        to: 0,
        shellMode: false,
      }),
    ).toEqual({ handled: false, enter: false });
    expect(
      resolveEditorShellInsert({
        ...base,
        shellModeEnabled: false,
        insert: '!',
        doc: '',
        from: 0,
        to: 0,
        shellMode: false,
      }),
    ).toEqual({ handled: false, enter: false });
  });
  it('resolves shell paste transitions', () => {
    const base = {
      shellModeEnabled: true,
      draft: '',
      selectionStart: 0,
    };
    expect(
      resolveShellPaste({ ...base, shellMode: false, text: '!git status' }),
    ).toEqual({
      text: 'git status',
      enter: true,
    });
    expect(
      resolveShellPaste({ ...base, shellMode: false, text: '！git status' }),
    ).toEqual({
      text: 'git status',
      enter: true,
    });
    expect(
      resolveShellPaste({ ...base, shellMode: false, text: '!git status\n' }),
    ).toEqual({ text: 'git status', enter: true });
    expect(
      resolveShellPaste({ ...base, shellMode: false, text: '!git\nstatus' }),
    ).toBeNull();
    expect(
      resolveShellPaste({ ...base, shellMode: false, text: 'git status' }),
    ).toBeNull();
    expect(
      resolveShellPaste({
        ...base,
        shellMode: false,
        text: '!git',
        draft: 'draft',
        selectionStart: 5,
      }),
    ).toBeNull();
    expect(
      resolveShellPaste({
        ...base,
        shellMode: false,
        text: '!ls',
        draft: 'echo hi',
        selectionStart: 0,
      }),
    ).toBeNull();
    expect(
      resolveShellPaste({ ...base, shellMode: true, text: '!git status' }),
    ).toEqual({ text: 'git status', enter: false });
    expect(
      resolveShellPaste({ ...base, shellMode: true, text: '！git status' }),
    ).toEqual({ text: 'git status', enter: false });
    expect(
      resolveShellPaste({
        ...base,
        shellMode: true,
        text: '!git\nstatus',
        selectionStart: 0,
      }),
    ).toEqual({ text: 'git\nstatus', enter: false });
    expect(
      resolveShellPaste({
        ...base,
        shellMode: true,
        text: '!git',
        selectionStart: 2,
      }),
    ).toBeNull();
    expect(
      resolveShellPaste({
        ...base,
        shellMode: true,
        shellModeEnabled: false,
        text: '!git',
      }),
    ).toBeNull();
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
