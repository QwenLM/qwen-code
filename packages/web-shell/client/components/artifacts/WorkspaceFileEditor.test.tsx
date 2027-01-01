// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { WorkspaceFileEditor } from './WorkspaceFileEditor';
import {
  WorkspaceFileConflict,
  WorkspaceFileReadError,
  type WorkspaceFileEdit,
  type WorkspaceFileSnapshot,
} from './workspace-file-edit';
const path = 'src/example.ts';
const original = { text: 'one', hash: 'h1', scopeRevision: 'scope-1' };
let root: Root;
let portal: HTMLElement;
const read = vi.fn<WorkspaceFileEdit['read']>();
const save = vi.fn<WorkspaceFileEdit['save']>();
const edit = { read, save };
const onSaved = vi.fn();
const onClose = vi.fn();
beforeEach(() => {
  portal = document.createElement('div');
  document.body.append(portal);
  root = createRoot(document.createElement('div'));
  read.mockResolvedValue(original);
  save.mockResolvedValue({ hash: 'h2' });
});
afterEach(() => {
  act(() => root.unmount());
  portal.remove();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function render(
  file = path,
  provider = edit,
  language: WebShellLanguage = 'en',
) {
  await act(async () => {
    root.render(
      <WebShellPortalRootContext.Provider value={portal}>
        <I18nProvider language={language}>
          <WorkspaceFileEditor
            path={file}
            edit={provider}
            onSaved={onSaved}
            onClose={onClose}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}
function editor() {
  return EditorView.findFromDOM(portal.querySelector('.cm-editor')!)!;
}
function change(text: string) {
  const view = editor();
  act(() =>
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
    }),
  );
}
function button(name: string) {
  const target = [...portal.querySelectorAll('button')].find(
    (button) =>
      (button.getAttribute('aria-label') ?? button.textContent) === name,
  );
  if (!target) throw new Error(`Missing button: ${name}`);
  return target;
}
async function click(name: string) {
  await act(async () => button(name).click());
}
async function confirmation(action: 'cancel' | 'action') {
  await act(async () =>
    portal
      .querySelector<HTMLButtonElement>(`[data-slot="alert-dialog-${action}"]`)!
      .click(),
  );
}
async function key(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...options,
  });
  await act(async () => {
    editor().contentDOM.dispatchEvent(event);
  });
  return event;
}
function unloadBlocked() {
  return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
}
const alertText = () => portal.querySelector('[role="alert"]')?.textContent;
const statusText = () => portal.querySelector('[role="status"]')?.textContent;
describe('WorkspaceFileEditor', () => {
  it('mounts an accessible editor in the scoped dialog, tracks undo/redo and guards dismissal', async () => {
    const trigger = document.createElement('button');
    portal.append(trigger);
    trigger.focus();
    await render();
    expect(read).toHaveBeenCalledWith(path, expect.any(AbortSignal));
    expect(
      portal.querySelector('[role="dialog"] .cm-lineNumbers'),
    ).not.toBeNull();
    expect(editor().contentDOM.getAttribute('aria-label')).toBe(path);
    expect(document.activeElement).toBe(editor().contentDOM);
    expect(button('Save').disabled).toBe(true);
    expect(unloadBlocked()).toBe(false);
    change('two');
    expect(statusText()).toBe('Unsaved');
    expect(unloadBlocked()).toBe(true);
    await click('Undo');
    expect(editor().state.doc.toString()).toBe('one');
    expect(button('Save').disabled).toBe(true);
    expect(unloadBlocked()).toBe(false);
    await click('Redo');
    expect(editor().state.doc.toString()).toBe('two');
    await key('Escape');
    expect(portal.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Discard unsaved',
    );
    await confirmation('cancel');
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(editor().contentDOM),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(editor().state.doc.toString()).toBe('two');
    await click('Close');
    await confirmation('action');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    act(() => root.render(null));
    expect(unloadBlocked()).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  });
  it.each(['\n', '\r\n', '\r'])(
    'round trips BOM and %j with fresh hashes across button and shortcut saves',
    async (eol) => {
      const snapshot = { ...original, text: `\uFEFF文${eol}二${eol}` };
      read.mockResolvedValue(snapshot);
      await render();
      expect(editor().state.doc.toString()).toBe('文\n二\n');
      change('🙂\n');
      await click('Save');
      const text = `\uFEFF🙂${eol}`;
      expect(save).toHaveBeenCalledWith(path, snapshot, text);
      expect(unloadBlocked()).toBe(false);
      expect(button('Save').disabled).toBe(true);
      change('x\ny');
      expect((await key('s', { metaKey: true })).defaultPrevented).toBe(true);
      expect(save).toHaveBeenLastCalledWith(
        path,
        { ...snapshot, text, hash: 'h2' },
        `\uFEFFx${eol}y`,
      );
      expect(onSaved).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(1);
      await click('Close');
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );
  it('allows empty files and empty saves, keeps history and never stores the draft', async () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    read.mockResolvedValue({ text: '', hash: 'empty' });
    await render();
    change('local-only');
    await key('s', { ctrlKey: true });
    expect(save).toHaveBeenCalledWith(
      path,
      { text: '', hash: 'empty' },
      'local-only',
    );
    await key('z', { ctrlKey: true });
    expect(editor().state.doc.length).toBe(0);
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(
      path,
      { text: 'local-only', hash: 'h2' },
      '',
    );
    expect(writes).not.toHaveBeenCalled();
  });
  it('suppresses duplicate submits and protects edits made while saving, including undo to the old baseline', async () => {
    const pending = deferred<{ hash: string }>();
    save.mockReturnValueOnce(pending.promise);
    await render();
    change('two');
    await key('s', { ctrlKey: true, isComposing: true });
    expect(save).not.toHaveBeenCalled();
    await key('s', { ctrlKey: true });
    await key('s', { metaKey: true });
    await click('Saving…');
    expect(save).toHaveBeenCalledTimes(1);
    await click('Undo');
    expect(unloadBlocked()).toBe(true);
    await key('Escape');
    expect(onClose).not.toHaveBeenCalled();
    change('three');
    await act(async () => pending.resolve({ hash: 'h2' }));
    expect(editor().state.doc.toString()).toBe('three');
    expect(unloadBlocked()).toBe(true);
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(
      path,
      { ...original, hash: 'h2', text: 'two' },
      'three',
    );
    expect(onSaved).toHaveBeenCalledTimes(2);
  });
  it('accepts the physical save shortcut in a non-Latin layout and focuses the draft on failure', async () => {
    save.mockRejectedValueOnce(new Error());
    await render();
    change('draft');
    await key('ы', { code: 'KeyS', ctrlKey: true });
    expect(save).toHaveBeenCalledWith(path, original, 'draft');
    save.mockRejectedValueOnce(new Error());
    act(() => button('Save').focus());
    await click('Save');
    expect(document.activeElement).toBe(editor().contentDOM);
    expect(onSaved).not.toHaveBeenCalled();
  });
  it('retains edits on failure and rejects a missing hash without changing the baseline', async () => {
    save
      .mockRejectedValueOnce(new Error('private details'))
      .mockResolvedValueOnce({ hash: '' });
    await render();
    change('two');
    for (let i = 0; i < 2; i++) {
      await click('Save');
      expect(portal.textContent).not.toContain('private details');
      expect(alertText()).toContain('draft');
      expect(onSaved).not.toHaveBeenCalled();
      expect(unloadBlocked()).toBe(true);
    }
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(path, original, 'two');
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
  it('blocks overwrites on conflict, retains the draft on cancel or failed reload, and only adopts a confirmed fresh snapshot', async () => {
    save.mockRejectedValueOnce(new WorkspaceFileConflict());
    await render();
    change('mine');
    await click('Save');
    expect(alertText()).toContain('changed elsewhere');
    expect(button('Save').disabled).toBe(true);
    change('mine again');
    await key('s', { ctrlKey: true });
    expect(save).toHaveBeenCalledTimes(1);
    await click('Undo');
    await click('Reload');
    await confirmation('cancel');
    expect(read).toHaveBeenCalledTimes(1);
    expect(editor().state.doc.toString()).toBe('mine');
    read.mockResolvedValueOnce({ text: 'bad\nfile\r\n', hash: 'invalid' });
    await click('Reload');
    await confirmation('action');
    expect(editor().state.doc.toString()).toBe('mine');
    expect(unloadBlocked()).toBe(true);
    await key('s', { ctrlKey: true });
    expect(save).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    const latest = {
      text: 'theirs',
      hash: 'external',
      scopeRevision: 'scope-2',
    };
    read.mockResolvedValueOnce(latest);
    await click('Reload');
    await confirmation('action');
    expect(editor().state.doc.toString()).toBe('theirs');
    expect(button('Undo').disabled).toBe(true);
    expect(unloadBlocked()).toBe(false);
    change('merged');
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(path, latest, 'merged');
  });
  it.each([
    ['missing text', { hash: 'h' }, true],
    ['missing hash', { text: 'partial' }, true],
    ['blank hash', { ...original, hash: ' ' }, true],
    ['read error', { ...original, error: 'short read' }, true],
    ['truncated', { ...original, truncated: true }, true],
    ['incomplete', { ...original, complete: false }, true],
    ['mixed', { ...original, text: 'x\r\ny\nz' }, true],
    ['binary', { ...original, text: 'a\0b' }, false],
    ['invalid UTF-8', { ...original, text: '\uD800' }, false],
    ['oversized UTF-8', { ...original, text: 'é'.repeat(131073) }, false],
  ] as const)('refuses a %s snapshot', async (_name, snapshot, retry) => {
    read.mockResolvedValueOnce(snapshot as WorkspaceFileSnapshot);
    await render();
    expect(portal.querySelector('.cm-editor')).toBeNull();
    expect(portal.querySelector('[role="alert"]')).not.toBeNull();
    expect(button('Save').disabled).toBe(true);
    if (!retry) {
      expect(
        [...portal.querySelectorAll('button')].some(
          (item) => item.textContent === 'Try again',
        ),
      ).toBe(false);
      return;
    }
    await click('Try again');
    expect(editor().state.doc.toString()).toBe('one');
  });
  it.each([
    ['invalid', 'Only valid UTF-8 text files can be edited.'],
    ['tooLarge', 'The file exceeds the 256 KiB editing limit.'],
  ] as const)(
    'shows a terminal %s read error without offering a retry',
    async (kind, message) => {
      read.mockRejectedValueOnce(new WorkspaceFileReadError(kind));
      await render();
      expect(portal.querySelector('.cm-editor')).toBeNull();
      expect(alertText()).toContain(message);
      expect(
        [...portal.querySelectorAll('button')].some(
          (item) => item.textContent === 'Try again',
        ),
      ).toBe(false);
      expect(button('Close').disabled).toBe(false);
    },
  );
  it('restores an unsaved draft and baseline after a layout unmount under the same binding', async () => {
    const provider = { ...edit, draftKey: 'editor-layout-draft' };
    await render(path, provider);
    expect(read).toHaveBeenCalledTimes(1);
    change('draft retained across layout');
    act(() => root.render(null));
    await render(path, { ...provider });
    expect(editor().state.doc.toString()).toBe('draft retained across layout');
    expect(read).toHaveBeenCalledTimes(1);
    expect(button('Save').disabled).toBe(false);
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(
      path,
      original,
      'draft retained across layout',
    );
  });
  it('restores an in-flight save as unconfirmed after unmount and reconciles an undo', async () => {
    const pending = deferred<{ hash: string }>();
    save.mockReturnValueOnce(pending.promise);
    const provider = { ...edit, draftKey: 'editor-saving-undo' };
    await render(path, provider);
    change('draft');
    await click('Save');
    await click('Undo');
    act(() => root.render(null));
    await render(path, { ...provider });
    expect(editor().state.doc.toString()).toBe('one');
    expect(button('Save').disabled).toBe(false);
    expect(alertText()).toContain('Could not confirm the save');
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(path, original, 'one');
  });
  it('keeps unconfirmed saves protected after undo and allows saving the undo', async () => {
    save
      .mockRejectedValueOnce(new Error('uncertain'))
      .mockResolvedValueOnce({ hash: 'h2' });
    await render();
    change('draft');
    await click('Save');
    change('one');
    expect(button('Save').disabled).toBe(false);
    expect(statusText()).toBe('Unsaved');
    expect(unloadBlocked()).toBe(true);
    await click('Close');
    expect(
      portal.querySelector('[data-slot="alert-dialog-content"]'),
    ).not.toBeNull();
    await confirmation('cancel');
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(path, original, 'one');
    expect(button('Save').disabled).toBe(true);
    expect(portal.querySelector('[role="alert"]')).toBeNull();
  });
  it('preserves BOM and CRLF when a superseded receipt confirms a single-line draft', async () => {
    const crlf = {
      text: '\uFEFFone\r\ntwo',
      hash: 'h1',
      scopeRevision: 'scope-1',
    };
    read.mockResolvedValue(crlf);
    save
      .mockResolvedValueOnce({
        superseded: { hash: 'hA', text: '\uFEFFdraft A' },
      })
      .mockResolvedValueOnce({ hash: 'hB' });
    await render();
    change('draft B\nline2');
    await click('Save');
    expect(editor().state.doc.toString()).toBe('draft B\nline2');
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(
      path,
      { ...crlf, text: '\uFEFFdraft A', hash: 'hA' },
      '\uFEFFdraft B\r\nline2',
    );
    expect(button('Save').disabled).toBe(true);
  });
  it('restores a conflict state with its draft and baseline across a layout unmount', async () => {
    const provider = { ...edit, draftKey: 'editor-layout-conflict' };
    save.mockRejectedValueOnce(new WorkspaceFileConflict());
    await render(path, provider);
    change('conflicting draft');
    await click('Save');
    expect(alertText()).toContain('changed elsewhere');
    act(() => root.render(null));
    await render(path, { ...provider });
    expect(editor().state.doc.toString()).toBe('conflicting draft');
    expect(alertText()).toContain('changed elsewhere');
    expect(button('Save').disabled).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce({
      text: 'external edit',
      hash: 'h3',
      scopeRevision: 'scope-2',
    });
    await click('Reload');
    await confirmation('action');
    expect(editor().state.doc.toString()).toBe('external edit');
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('enforces the byte cap after restoring BOM and CRLF and accepts exactly 256 KiB', async () => {
    const content = 'é'.repeat(131069) + 'a';
    const snapshot = { ...original, text: `\uFEFF${content}\r\n` };
    read.mockResolvedValue(snapshot);
    await render();
    change(content + 'b\n');
    await click('Save');
    expect(alertText()).toContain('256 KiB');
    expect(save).not.toHaveBeenCalled();
    change('b\n' + content.slice(1) + 'c');
    expect(portal.querySelector('[role="alert"]')).toBeNull();
    await click('Save');
    expect(save).toHaveBeenCalledWith(
      path,
      snapshot,
      `\uFEFFb\r\n${content.slice(1)}c`,
    );
  });
  it('handles read errors without leaking host details, and ignores old reads on path change and unmount', async () => {
    const pending = deferred<WorkspaceFileSnapshot>();
    read
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('sensitive'));
    await render();
    const signal = read.mock.calls[0][1];
    await render('other');
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve(original));
    expect(portal.textContent).not.toContain('sensitive');
    expect(portal.querySelector('.cm-editor')).toBeNull();
    expect(alertText()).toContain('full file');
    const retry = deferred<WorkspaceFileSnapshot>();
    read.mockReturnValueOnce(retry.promise);
    await click('Try again');
    await click('Close');
    expect(onClose).toHaveBeenCalledOnce();
    act(() => root.render(null));
    expect(read.mock.calls[2][1].aborted).toBe(true);
    await act(async () => retry.resolve(original));
    expect(portal.querySelector('.cm-editor')).toBeNull();
  });
  it('does not adopt a late save from another provider or trigger stale callbacks after unmount', async () => {
    const pending = deferred<{ hash: string }>();
    save.mockReturnValueOnce(pending.promise);
    await render();
    change('other scope');
    await click('Save');
    const other = {
      read: vi.fn().mockResolvedValue({ text: 'current', hash: 'current' }),
      save,
    };
    await render(path, other);
    await act(async () => pending.resolve({ hash: 'stale' }));
    expect(editor().state.doc.toString()).toBe('current');
    expect(onSaved).not.toHaveBeenCalled();
    expect(unloadBlocked()).toBe(false);
    const last = deferred<{ hash: string }>();
    save.mockReturnValueOnce(last.promise);
    change('new');
    await click('Save');
    expect(save).toHaveBeenLastCalledWith(
      path,
      { text: 'current', hash: 'current' },
      'new',
    );
    act(() => root.render(null));
    await act(async () => last.resolve({ hash: 'last' }));
    expect(onSaved).not.toHaveBeenCalled();
  });
  it('keeps the current draft across language changes', async () => {
    await render();
    change('draft');
    for (const [language, label] of [
      ['zh-CN', '保存'],
      ['zh-TW', '儲存'],
      ['ru', 'Сохранить'],
      ['ar', 'حفظ'],
      ['ja', '保存'],
    ] as const) {
      await render(path, edit, language);
      expect(button(label).disabled).toBe(false);
      expect(editor().state.doc.toString()).toBe('draft');
    }
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('ignores non-S Latin keys on physical KeyS and clears a mid-reload close prompt once reload finishes', async () => {
    const reload = deferred<WorkspaceFileSnapshot>();
    read.mockResolvedValueOnce(original).mockReturnValueOnce(reload.promise);
    save.mockRejectedValueOnce(new WorkspaceFileConflict());
    await render();
    change('draft');
    await act(async () => {
      editor().contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'o',
          code: 'KeyS',
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    expect(save).not.toHaveBeenCalled();
    await click('Save');
    await click('Reload');
    await act(async () =>
      portal
        .querySelector<HTMLButtonElement>(
          '[role="alertdialog"] button[data-slot="alert-dialog-action"]',
        )!
        .click(),
    );
    await click('Close');
    expect(portal.textContent).toContain('Discard unsaved changes');
    await act(async () => reload.resolve({ text: 'fresh', hash: 'h2' }));
    expect(portal.textContent).not.toContain('Discard unsaved changes');
    expect(editor().state.doc.toString()).toBe('fresh');
  });
});
