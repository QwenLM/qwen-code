// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { EditorView } from '@codemirror/view';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
  type ComposerHarnessProps,
} from '../test/composerHarness';
import type {
  ComposerSubmitMetadata,
  UseComposerCoreReturn,
} from './useComposerCore';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let latest: UseComposerCoreReturn | null = null;
afterEach(() => {
  unmountComposerMount();
  restoreComposerPointerDevice();
  latest = null;
});
async function mount(
  options: Partial<ComposerHarnessProps> & { coarse?: boolean } = {},
) {
  const { coarse, ...rest } = options;
  const onSubmit = vi.fn();
  const harness = await mountComposerHarness({
    onSubmit,
    shellModeEnabled: true,
    ...rest,
    coarse,
    onComposer: (composer) => {
      latest = composer;
    },
  });
  return { harness, onSubmit, core: () => latest! };
}
function editorView(harness: Awaited<ReturnType<typeof mount>>['harness']) {
  return EditorView.findFromDOM(harness.getCodeMirrorContent() as HTMLElement)!;
}
function dispatchEditorInsert(
  harness: Awaited<ReturnType<typeof mount>>['harness'],
  insert: string,
): boolean {
  const view = editorView(harness);
  const selection = view.state.selection.main;
  let handled = false;
  act(() => {
    handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) =>
        handler(
          view,
          selection.from,
          selection.to,
          insert,
          () => view.state.update({ changes: { from: 0, insert } }),
          view,
        ),
      );
  });
  return handled;
}
function dispatchEditorPaste(
  harness: Awaited<ReturnType<typeof mount>>['harness'],
  text: string,
): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: () => text },
  });
  act(() => {
    harness.getCodeMirrorContent().dispatchEvent(event);
  });
  return event;
}
function pressEditorKey(
  harness: Awaited<ReturnType<typeof mount>>['harness'],
  key: string,
) {
  act(() => {
    harness.getCodeMirrorContent().dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        code: key,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}
function changeTextarea(
  target: HTMLTextAreaElement,
  value: string,
  selection = value.length,
  inputType?: string,
) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )!.set!;
  setter.call(target, value);
  target.setSelectionRange(selection, selection);
  target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
}
function getSessionDraftKey(sessionId: string): string {
  return `qwen-web-shell-session-draft:${encodeURIComponent(sessionId)}`;
}
it('setText preserves external focus only when requested on desktop', async () => {
  const { harness, core } = await mount();
  const input = document.body.appendChild(document.createElement('input'));
  try {
    act(() => input.focus());
    act(() => core().setText('x', { focus: false }));
    expect(core().getText()).toBe('x');
    expect(document.activeElement).toBe(input);
    act(() => core().setText('y'));
    expect(document.activeElement).toBe(harness.getCodeMirrorContent());
  } finally {
    input.remove();
  }
});
it('restores shell mode without focus and exits it when cleared', async () => {
  const { harness, core } = await mount({ oneShotShellMode: true });
  const input = document.body.appendChild(document.createElement('input'));
  try {
    act(() => input.focus());
    act(() => {
      core().handle.editShellCommand('echo one\necho two', { focus: false });
      expect(core().handle.isShellMode()).toBe(true);
    });
    expect(core().getText()).toBe('echo one\necho two');
    expect(core().shellMode).toBe(true);
    expect(document.activeElement).toBe(input);
    act(() => core().handle.clearText({ exitShellMode: true }));
    expect(core().getText()).toBe('');
    expect(core().shellMode).toBe(false);
  } finally {
    input.remove();
  }
  expect(harness.container.isConnected).toBe(true);
});
describe('useComposerCore shell mode input transitions', () => {
  it('enters shell mode for half-width and full-width bangs on an empty editor', async () => {
    const { harness, core } = await mount();
    for (const bang of ['!', '！']) {
      act(() => core().setShellMode(false));
      expect(core().getText()).toBe('');
      const handled = dispatchEditorInsert(harness, bang);
      expect(handled).toBe(true);
      expect(core().shellMode).toBe(true);
      expect(core().getText()).toBe('');
    }
  });
  it('consumes a leading bang inside shell mode without toggling or doubling it', async () => {
    const { harness, core } = await mount();
    act(() => core().setShellMode(true));
    expect(dispatchEditorInsert(harness, '!')).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('');
    act(() => {
      core().setText('git status');
      const view = editorView(harness);
      view.dispatch({ selection: { anchor: 0, head: 0 } });
    });
    expect(dispatchEditorInsert(harness, '!')).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('git status');
  });
  it('swallows a shell-mode bang typed over a partial selection from the start', async () => {
    const { harness, core } = await mount();
    act(() => core().setShellMode(true));
    act(() => core().setText('git status'));
    act(() => {
      const view = editorView(harness);
      view.dispatch({ selection: { anchor: 0, head: 4 } });
    });
    expect(dispatchEditorInsert(harness, '!')).toBe(true);
    expect(dispatchEditorInsert(harness, '！')).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('git status');
    const selection = editorView(harness).state.selection.main;
    expect([selection.from, selection.to]).toEqual([0, 0]);
  });
  it('keeps persistent shell mode when typing a bang after the empty editor blurs', async () => {
    const { core } = await mount({ oneShotShellMode: false });
    act(() => core().setShellMode(true));
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '!',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('');
  });
  it('swallows a window-typed bang in shell mode over a draft selection at the start', async () => {
    const { harness, core } = await mount({ oneShotShellMode: false });
    act(() => core().setShellMode(true));
    act(() => core().setText('git status'));
    for (const selection of [
      { anchor: 0, head: 0 },
      { anchor: 0, head: 10 },
    ]) {
      act(() => {
        editorView(harness).dispatch({ selection });
        (document.activeElement as HTMLElement | null)?.blur();
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: '!',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(core().getText()).toBe('git status');
      expect(core().shellMode).toBe(true);
      const collapsed = editorView(harness).state.selection.main;
      expect([collapsed.from, collapsed.to]).toEqual([0, 0]);
    }
  });
  it('leaves bangs literal when shell mode is unavailable or input is not empty', async () => {
    const disabled = await mount({ shellModeEnabled: false });
    expect(dispatchEditorInsert(disabled.harness, '!')).toBe(false);
    expect(disabled.core().shellMode).toBe(false);
    expect(disabled.core().getText()).toBe('');
    unmountComposerMount();
    const enabled = await mount();
    act(() => enabled.core().setText('draft'));
    act(() => {
      const view = editorView(enabled.harness);
      view.dispatch({ selection: { anchor: 5, head: 5 } });
    });
    expect(dispatchEditorInsert(enabled.harness, '!')).toBe(false);
    expect(enabled.core().shellMode).toBe(false);
  });
  it('exits shell mode on Backspace in an empty editor', async () => {
    const { harness, core } = await mount();
    act(() => core().setShellMode(true));
    pressEditorKey(harness, 'Backspace');
    expect(core().shellMode).toBe(false);
    act(() => core().setShellMode(true));
    act(() => core().setText('cmd'));
    pressEditorKey(harness, 'Backspace');
    expect(core().shellMode).toBe(true);
  });
  it('strips a leading bang from single-line paste and enters shell mode', async () => {
    const { harness, core } = await mount();
    const event = dispatchEditorPaste(harness, '!git status');
    expect(event.defaultPrevented).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('git status');
  });
  it('strips a leading bang from shell-mode paste', async () => {
    const { harness, core } = await mount();
    act(() => core().setShellMode(true));
    const event = dispatchEditorPaste(harness, '!git status');
    expect(event.defaultPrevented).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('git status');
  });
  it('strips a leading bang from a caret-0 shell-mode multiline paste', async () => {
    const { harness, core } = await mount();
    act(() => core().setShellMode(true));
    const event = dispatchEditorPaste(harness, '!git\nstatus');
    expect(event.defaultPrevented).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('git\nstatus');
  });
  it('keeps a multiline shell-mode paste inserted at a non-zero caret', async () => {
    const { harness, core } = await mount();
    act(() => core().setShellMode(true));
    act(() => core().setText('old'));
    const event = dispatchEditorPaste(harness, '!git\nstatus');
    expect(event.defaultPrevented).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('old!git\nstatus');
  });
  it('keeps a pasted trailing newline when draft text follows the caret', async () => {
    const { harness, core, onSubmit } = await mount({ sessionId: 's1' });
    act(() => core().setShellMode(true));
    act(() => core().setText('echo third'));
    act(() => {
      editorView(harness).dispatch({ selection: { anchor: 0, head: 0 } });
    });
    let event = dispatchEditorPaste(harness, '!echo first\necho second\n');
    expect(event.defaultPrevented).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('echo first\necho second\necho third');
    act(() => core().setText('echo third'));
    act(() => {
      editorView(harness).dispatch({ selection: { anchor: 0, head: 5 } });
    });
    event = dispatchEditorPaste(harness, '!echo first\necho second\n');
    expect(event.defaultPrevented).toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('echo first\necho second\nthird');
    act(() => core().submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '!echo first\necho second\nthird',
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({ shellMode: true }),
    );
  });
  it('keeps the selected command prefix when a bang-only newline paste is refused', async () => {
    const { harness, core, onSubmit } = await mount({ sessionId: 's1' });
    act(() => core().setShellMode(true));
    act(() => core().setText('echo pwd'));
    for (const paste of ['!\n', '!\r\n', '！\n']) {
      act(() => {
        editorView(harness).dispatch({ selection: { anchor: 0, head: 5 } });
      });
      const event = dispatchEditorPaste(harness, paste);
      expect(event.defaultPrevented).toBe(true);
      expect(core().shellMode).toBe(true);
      expect(core().getText()).toBe('echo pwd');
    }
    act(() => {
      editorView(harness).dispatch({ selection: { anchor: 0, head: 0 } });
    });
    act(() => core().submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '!echo pwd',
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({ shellMode: true }),
    );
  });
  it('swallows a bang-only desktop paste over a selection without deleting the draft', async () => {
    const { harness, core } = await mount();
    act(() => core().setShellMode(true));
    act(() => core().setText('git status'));
    act(() => {
      const view = editorView(harness);
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    });
    for (const bang of ['!', '！', '!!']) {
      const event = dispatchEditorPaste(harness, bang);
      expect(event.defaultPrevented).toBe(true);
      expect(core().shellMode).toBe(true);
      expect(core().getText()).toBe('git status');
    }
  });
  it('restores a shell-mode draft when an IME bang replaces a selection at 0', async () => {
    const { harness, core } = await mount();
    const content = harness.getCodeMirrorContent() as HTMLElement;
    act(() => core().setShellMode(true));
    act(() => core().setText('git status'));
    for (const to of [10, 4]) {
      act(() => {
        const view = editorView(harness);
        view.dispatch({ selection: { anchor: 0, head: to } });
        content.dispatchEvent(new Event('compositionstart', { bubbles: true }));
        view.dispatch({ changes: { from: 0, to, insert: '！' } });
        content.dispatchEvent(new Event('compositionend', { bubbles: true }));
      });
      expect(core().getText()).toBe('git status');
      expect(core().shellMode).toBe(true);
    }
  });
  it('strips an IME bang inserted at caret 0 of a shell-mode draft', async () => {
    const { harness, core } = await mount();
    const content = harness.getCodeMirrorContent() as HTMLElement;
    act(() => core().setShellMode(true));
    act(() => core().setText('git status'));
    act(() => {
      const view = editorView(harness);
      view.dispatch({ selection: { anchor: 0, head: 0 } });
      content.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      view.dispatch({ changes: { from: 0, insert: '！' } });
      content.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    expect(core().getText()).toBe('git status');
    expect(core().shellMode).toBe(true);
  });
  it('retries an IME composition commit after CodeMirror applies the composed text', async () => {
    const { harness, core } = await mount();
    const content = harness.getCodeMirrorContent() as HTMLElement;
    act(() => {
      content.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      content.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    act(() => {
      editorView(harness).dispatch({ changes: { from: 0, insert: '！' } });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('');
  });
  it('marks a multiline shell history search submit as shell mode', async () => {
    const { core, onSubmit } = await mount({ sessionId: 's1' });
    act(() => core().setShellMode(true));
    act(() => core().setText('git status\nls'));
    act(() => core().submitText());
    onSubmit.mockClear();
    act(() => core().setShellMode(true));
    act(() => core().searchState.openHistorySearch());
    expect(core().searchState.searchMatches).toContain('git status\nls');
    act(() => core().searchState.submitSearchMatch('git status\nls'));
    expect(onSubmit).toHaveBeenCalledWith(
      '!git status\nls',
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({ shellMode: true }),
    );
  });
  it('marks shell paste as input so draft persistence resumes after history browse', async () => {
    const sessionId = 'session-history';
    const { harness, core } = await mount({ sessionId });
    act(() => core().setShellMode(true));
    act(() => {
      core().setText('stored cmd');
      core().submitText();
    });
    act(() => core().setText('shell draft'));
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(localStorage.getItem(getSessionDraftKey(sessionId))).toBe(
      'shell draft',
    );
    pressEditorKey(harness, 'ArrowUp');
    expect(core().getText()).toBe('stored cmd');
    act(() => {
      const view = editorView(harness);
      view.dispatch({
        selection: { anchor: 0, head: view.state.doc.length },
      });
    });
    dispatchEditorPaste(harness, '!git status');
    expect(core().getText()).toBe('git status');
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(localStorage.getItem(getSessionDraftKey(sessionId))).toBe(
      'git status',
    );
  });
  it('resets shell mode when the session or workspace changes', async () => {
    const { harness, core } = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/repo/a',
    });
    act(() => core().setShellMode(true));
    expect(core().shellMode).toBe(true);
    await harness.rerender({ sessionId: 'session-b' });
    expect(core().shellMode).toBe(false);
    act(() => core().setShellMode(true));
    expect(core().shellMode).toBe(true);
    await harness.rerender({
      sessionId: 'session-b',
      atWorkspaceCwd: '/repo/b',
    });
    expect(core().shellMode).toBe(false);
  });
  it('exits one-shot shell mode after submitting a shell command', async () => {
    const { harness, core, onSubmit } = await mount({
      oneShotShellMode: true,
    });
    void harness;
    act(() => core().setShellMode(true));
    act(() => core().setText('echo hi'));
    act(() => core().submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '!echo hi',
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({ isCurrentDraft: expect.any(Function) }),
    );
    expect(core().shellMode).toBe(false);
  });
  it('resubmits an edited multiline shell command in shell mode', async () => {
    const { core, onSubmit } = await mount({ oneShotShellMode: true });
    act(() => core().setShellMode(true));
    act(() => core().setText('echo first\necho second'));
    act(() => core().submitText());
    expect(core().shellMode).toBe(false);
    onSubmit.mockClear();
    act(() => core().handle.editShellCommand('echo first\necho second'));
    expect(core().shellMode).toBe(true);
    act(() => core().submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '!echo first\necho second',
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({ shellMode: true }),
    );
  });
  it('keeps shell mode when one-shot mode is explicitly disabled', async () => {
    const { core } = await mount({ oneShotShellMode: false });
    act(() => core().setShellMode(true));
    act(() => core().setText('echo hi'));
    act(() => core().submitText());
    expect(core().shellMode).toBe(true);
  });
  it('handles mobile bang typing, paste, Backspace, and IME full-width commit', async () => {
    const { harness, core } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => changeTextarea(textarea, '!'));
    expect(core().shellMode).toBe(true);
    expect(core().mobileComposer!.value).toBe('');
    expect(textarea.value).toBe('');
    act(() => core().setShellMode(false));
    act(() => changeTextarea(textarea, ''));
    act(() => changeTextarea(textarea, '!git status\n'));
    expect(core().shellMode).toBe(true);
    expect(core().mobileComposer!.value).toBe('git status');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([10, 10]);
    act(() => changeTextarea(textarea, '!git status'));
    expect(core().mobileComposer!.value).toBe('git status');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([10, 10]);
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(core().shellMode).toBe(true);
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, ''));
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(core().shellMode).toBe(false);
    act(() => core().setComposing(true));
    act(() => changeTextarea(textarea, '！'));
    expect(core().shellMode).toBe(false);
    act(() => core().setComposing(false));
    expect(core().shellMode).toBe(true);
    expect(core().mobileComposer!.value).toBe('');
    expect(textarea.value).toBe('');
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, 'ls'));
    let escapeEvent!: KeyboardEvent;
    act(() => {
      escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent(escapeEvent);
    });
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(core().shellMode).toBe(false);
    expect(core().mobileComposer!.value).toBe('ls');
  });
  it('exits shell mode on desktop Escape with text present', async () => {
    const { harness, core } = await mount();
    act(() => core().setShellMode(true));
    act(() => core().setText('echo hi'));
    pressEditorKey(harness, 'Escape');
    expect(core().shellMode).toBe(false);
    expect(core().getText()).toBe('echo hi');
  });
  it('keeps persistent shell mode when a submitted draft materializes its session', async () => {
    const onSubmit = vi.fn(() => false);
    const { harness, core } = await mount({
      oneShotShellMode: false,
      onSubmit,
    });
    act(() => core().setShellMode(true));
    act(() => core().setText('echo hi'));
    act(() => core().submitText());
    const metadata = onSubmit.mock.calls[0][4] as ComposerSubmitMetadata;
    await metadata.retainDraftDuringSessionCreation!(async (onAllocated) => {
      onAllocated('materialized-session');
      await harness.rerender({
        sessionId: 'materialized-session',
        atWorkspaceCwd: '/repo/a',
      });
    });
    expect(core().shellMode).toBe(true);
  });
  it('resets shell mode when a submitted draft materializes a different session', async () => {
    const onSubmit = vi.fn(() => false);
    const { harness, core } = await mount({
      oneShotShellMode: false,
      onSubmit,
    });
    act(() => core().setShellMode(true));
    act(() => core().setText('echo hi'));
    act(() => core().submitText());
    const metadata = onSubmit.mock.calls[0][4] as ComposerSubmitMetadata;
    await metadata.retainDraftDuringSessionCreation!(async (onAllocated) => {
      onAllocated('assigned-session');
      await harness.rerender({
        sessionId: 'materialized-session',
        atWorkspaceCwd: '/repo/a',
      });
    });
    expect(core().shellMode).toBe(false);
  });
  it('resets shell mode when navigating from the welcome page to an existing session', async () => {
    const { harness, core } = await mount({ atWorkspaceCwd: '/repo/a' });
    act(() => core().setShellMode(true));
    await harness.rerender({ sessionId: 'existing-session' });
    expect(core().shellMode).toBe(false);
  });
  it('keeps persistent shell mode when only the workspace scope is established', async () => {
    const { harness, core } = await mount({ oneShotShellMode: false });
    act(() => core().setShellMode(true));
    await harness.rerender({ atWorkspaceCwd: '/repo/a' });
    expect(core().shellMode).toBe(true);
  });
  it('removes a staged image before exiting shell mode on Backspace', async () => {
    const { harness, core } = await mount({ onImageIngestionNotice: vi.fn() });
    act(() => core().setShellMode(true));
    const file = new File(['png'], 'image.png', { type: 'image/png' });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { files: [file], items: [], types: ['Files'], getData: () => '' },
    });
    act(() => harness.getCodeMirrorContent().dispatchEvent(event));
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(core().pendingImageBatchCount).toBe(0);
    });
    expect(core().pastedImages).toHaveLength(1);
    pressEditorKey(harness, 'Backspace');
    expect(core().pastedImages).toEqual([]);
    expect(core().shellMode).toBe(true);
  });
  it('removes a staged image before exiting shell mode on mobile Backspace', async () => {
    const { harness, core } = await mount({
      coarse: true,
      onImageIngestionNotice: vi.fn(),
    });
    act(() => core().setShellMode(true));
    const file = new File(['png'], 'image.png', { type: 'image/png' });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { files: [file], items: [], types: ['Files'], getData: () => '' },
    });
    const textarea = harness.getTextarea();
    act(() => textarea.dispatchEvent(event));
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(core().pendingImageBatchCount).toBe(0);
    });
    expect(core().pastedImages).toHaveLength(1);
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(core().pastedImages).toEqual([]);
    expect(core().shellMode).toBe(true);
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(core().shellMode).toBe(false);
  });
  it('keeps shell mode on Backspace while a staged image batch is still pending', async () => {
    const { harness, core } = await mount({ onImageIngestionNotice: vi.fn() });
    act(() => core().setShellMode(true));
    const pasteImage = () => {
      const file = new File(['png'], 'image.png', { type: 'image/png' });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [file],
          items: [],
          types: ['Files'],
          getData: () => '',
        },
      });
      return event;
    };
    act(() => harness.getCodeMirrorContent().dispatchEvent(pasteImage()));
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(core().pendingImageBatchCount).toBe(0);
    });
    expect(core().pastedImages).toHaveLength(1);
    act(() => harness.getCodeMirrorContent().dispatchEvent(pasteImage()));
    expect(core().pendingImageBatchCount).toBe(1);
    pressEditorKey(harness, 'Backspace');
    expect(core().shellMode).toBe(true);
    expect(core().pastedImages).toHaveLength(1);
  });
  it('routes expanded mobile textarea keys through the composer key handler', async () => {
    const { harness, core } = await mount({ coarse: true, expanded: true });
    act(() => core().setShellMode(true));
    const expanded = harness.getExpandedTextarea();
    act(() => {
      expanded.focus();
      expanded.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(core().shellMode).toBe(false);
  });
  it('swallows a select-all bang replacement on mobile without losing the draft', async () => {
    const { harness, core } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, 'git status'));
    act(() => changeTextarea(textarea, '!'));
    expect(core().shellMode).toBe(true);
    expect(core().mobileComposer!.value).toBe('git status');
    expect(textarea.value).toBe('git status');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([0, 0]);
    for (const bangOnly of ['!!', '！!\n', '！！']) {
      act(() => changeTextarea(textarea, bangOnly));
      expect(core().shellMode).toBe(true);
      expect(core().mobileComposer!.value).toBe('git status');
      expect(textarea.value).toBe('git status');
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([0, 0]);
    }
  });
  it('keeps the draft when a mobile bang replacement covers a prefix selection', async () => {
    const { harness, core } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, 'git status'));
    for (const [next, caret] of [
      ['!status', 1],
      ['!!status', 2],
      ['！！status', 2],
    ] as const) {
      act(() => changeTextarea(textarea, next, caret));
      expect(core().shellMode).toBe(true);
      expect(textarea.value).toBe('git status');
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([0, 0]);
    }
  });
  it('applies a mobile paste of a bang command over a select-all selection', async () => {
    const { harness, core } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, 'git status'));
    act(() => changeTextarea(textarea, '!status', 7));
    expect(core().shellMode).toBe(true);
    expect(textarea.value).toBe('status');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([6, 6]);
  });
  it('keeps draft text for mobile deletions and leading-bang insertion', async () => {
    const { harness, core } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setShellMode(true));
    for (const [before, after, inputType, expected] of [
      ['a!b', '!b', 'deleteContentBackward', '!b'],
      ['echo hi!', '!', 'deleteContentBackward', '!'],
      ['echo a\n', '!echo a\n', 'insertText', 'echo a\n'],
    ]) {
      act(() => changeTextarea(textarea, before));
      act(() => changeTextarea(textarea, after, 0, inputType));
      expect(core().mobileComposer!.value).toBe(expected);
    }
  });
  it('defers a lone composing bang in shell mode until compositionend', async () => {
    const { harness, core } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, 'git status', 0));
    act(() => core().setComposing(true));
    act(() => changeTextarea(textarea, '！', 1));
    expect(core().mobileComposer!.value).toBe('！');
    act(() => core().setComposing(false));
    expect(core().mobileComposer!.value).toBe('git status');
  });
  it('preserves the draft when a mobile shell-mode replacement is a bang plus newline', async () => {
    const { harness, core, onSubmit } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, 'git status'));
    for (const value of ['!\n', '！\n', '!\r\n']) {
      act(() => changeTextarea(textarea, value));
      expect(core().shellMode).toBe(true);
      expect(core().mobileComposer!.value).toBe('git status');
      expect(textarea.value).toBe('git status');
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([0, 0]);
    }
    act(() => core().submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '!git status',
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({ shellMode: true }),
    );
  });
  it('strips a mobile IME bang committed at caret 0 in shell mode', async () => {
    const { harness, core } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, 'git status', 0));
    act(() => core().setComposing(true));
    act(() => changeTextarea(textarea, '！git status', 1));
    act(() => core().setComposing(false));
    expect(core().shellMode).toBe(true);
    expect(core().mobileComposer!.value).toBe('git status');
    expect(textarea.value).toBe('git status');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([0, 0]);
  });
  it('keeps the caret after a committed IME bang plus text', async () => {
    const { harness, core } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setComposing(true));
    act(() => changeTextarea(textarea, '！foo', 4));
    act(() => core().setComposing(false));
    expect(core().shellMode).toBe(true);
    expect(textarea.value).toBe('foo');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 3]);
  });
  it('strips a leading bang from a mobile shell-mode replacement before submit', async () => {
    const { harness, core, onSubmit } = await mount({ coarse: true });
    const textarea = harness.getTextarea();
    act(() => core().setShellMode(true));
    act(() => changeTextarea(textarea, 'git status'));
    act(() => changeTextarea(textarea, '!pwd'));
    expect(core().shellMode).toBe(true);
    expect(core().mobileComposer!.value).toBe('pwd');
    expect(textarea.value).toBe('pwd');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 3]);
    act(() => core().submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '!pwd',
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({ shellMode: true }),
    );
  });
  it('submits mobile shell commands and exits one-shot mode', async () => {
    const { harness, core, onSubmit } = await mount({
      coarse: true,
      oneShotShellMode: true,
    });
    const textarea = harness.getTextarea();
    act(() => changeTextarea(textarea, '!echo hi'));
    expect(core().shellMode).toBe(true);
    expect(core().mobileComposer!.value).toBe('echo hi');
    act(() => core().submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '!echo hi',
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({ isCurrentDraft: expect.any(Function) }),
    );
    expect(core().shellMode).toBe(false);
  });
});
