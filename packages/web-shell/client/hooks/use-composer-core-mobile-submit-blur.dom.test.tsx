// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../themeContext';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from '../components/ChatEditor';
import {
  createComposerMount,
  mockComposerPointerDevice,
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
  type ComposerHarnessProps,
} from '../test/composerHarness';
import type {
  ComposerSubmitCommit,
  UseComposerCoreOptions,
  UseComposerCoreReturn,
} from './useComposerCore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let latest: UseComposerCoreReturn | null = null;

async function mount(
  options: ComposerHarnessProps & {
    coarse?: boolean;
    shadowRoot?: boolean;
  } = {},
) {
  // `sessionId: undefined` is the welcome-screen composer, not "unset".
  const sessionId = 'sessionId' in options ? options.sessionId : 'sess-1';
  return mountComposerHarness({
    coarse: true,
    onSubmit: vi.fn(),
    commands: [],
    atWorkspaceCwd: '/work/repo',
    shellModeEnabled: true,
    attachmentsEnabled: true,
    onComposer: (composer) => {
      latest = composer;
    },
    ...options,
    sessionId,
  });
}

function setTextareaInput(textarea: HTMLTextAreaElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

afterEach(() => {
  unmountComposerMount();
  latest = null;
  restoreComposerPointerDevice();
  window.history.replaceState({}, '', '/');
  localStorage.clear();
  vi.restoreAllMocks();
});

/** An `onSubmit` that defers admission: the test decides when it lands. */
function deferredAdmission() {
  let commitPrompt: ComposerSubmitCommit | undefined;
  const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
    (_text, _images, _files, commitAccepted) => {
      commitPrompt = commitAccepted;
      return false;
    },
  );
  return {
    onSubmit,
    commit: () => {
      act(() => {
        commitPrompt?.();
      });
    },
  };
}

describe('useComposerCore touch keyboard dismissal on submit', () => {
  it('blurs the focused mobile textarea after React commits the cleared value', async () => {
    const onSubmit = vi.fn();
    const valuesAtBlur: string[] = [];
    const { getTextarea } = await mount({
      onSubmit,
      onBlurObserved: (value) => valuesAtBlur.push(value),
    });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'hello from iOS');
    });
    expect(document.activeElement).toBe(textarea);

    act(() => {
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0]?.[0]).toBe('hello from iOS');
    expect(textarea.value).toBe('');
    expect(document.activeElement).not.toBe(textarea);
    expect(valuesAtBlur).toEqual(['']);
  });

  it('keeps focus in the mobile textarea when submission is rejected', async () => {
    const onSubmit = vi.fn(() => false);
    const { getTextarea } = await mount({ onSubmit });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'keep editing');
    });

    act(() => {
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(textarea.value).toBe('keep editing');
    expect(document.activeElement).toBe(textarea);
  });

  it('waits to blur until deferred commitAccepted runs, and skips blurring when the user edits or moves focus', async () => {
    let commitPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitPrompt = commitAccepted;
        return false;
      },
    );
    const { getTextarea } = await mount({ onSubmit });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'first prompt');
    });

    act(() => {
      latest!.submitText();
    });
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe('first prompt');

    act(() => {
      commitPrompt?.();
    });
    expect(textarea.value).toBe('');
    expect(document.activeElement).not.toBe(textarea);

    // Editing a new draft before deferred admission settles keeps focus.
    commitPrompt = undefined;
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'second prompt');
    });
    act(() => {
      latest!.submitText();
    });
    act(() => {
      setTextareaInput(textarea, 'second prompt plus follow-up edit');
    });
    act(() => {
      commitPrompt?.();
    });
    expect(textarea.value).toBe('second prompt plus follow-up edit');
    expect(document.activeElement).toBe(textarea);

    // Moving focus to another input before deferred admission settles must not
    // steal or blur that unrelated control.
    const externalInput = document.createElement('input');
    document.body.append(externalInput);
    try {
      commitPrompt = undefined;
      act(() => {
        textarea.focus();
        setTextareaInput(textarea, 'third prompt');
      });
      act(() => {
        latest!.submitText();
      });
      act(() => {
        externalInput.focus();
      });
      expect(document.activeElement).toBe(externalInput);

      act(() => {
        commitPrompt?.();
      });
      expect(textarea.value).toBe('');
      expect(document.activeElement).toBe(externalInput);
    } finally {
      externalInput.remove();
    }
  });

  it('does not blur the new session textarea when deferred commitAccepted lands after a session switch', async () => {
    let commitPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitPrompt = commitAccepted;
        return false;
      },
    );
    const { getTextarea, rerender } = await mount({
      onSubmit,
      sessionId: 'sess-a',
    });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'from session a');
    });
    act(() => {
      latest!.submitText();
    });

    await rerender({ sessionId: 'sess-b' });
    act(() => {
      textarea.focus();
    });
    expect(document.activeElement).toBe(textarea);

    act(() => {
      commitPrompt?.();
    });
    expect(document.activeElement).toBe(textarea);
  });

  it('dismisses the keyboard when the first prompt allocates the session before commitAccepted lands', async () => {
    const admission = deferredAdmission();
    const { getTextarea, rerender } = await mount({
      onSubmit: admission.onSubmit,
      sessionId: undefined,
    });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'first prompt');
    });
    act(() => {
      latest!.submitText();
    });
    expect(textarea.value).toBe('first prompt');
    expect(document.activeElement).toBe(textarea);

    // The session arrives while admission is pending: the composer follows
    // it there, clears the sent text and keeps the send-time focus.
    await rerender({ sessionId: 'sess-first' });
    expect(textarea.value).toBe('');
    expect(document.activeElement).toBe(textarea);

    admission.commit();
    expect(document.activeElement).not.toBe(textarea);
  });

  it('keeps the composer of an unrelated session the user tapped after a welcome send', async () => {
    const admission = deferredAdmission();
    const { getTextarea, rerender } = await mount({
      onSubmit: admission.onSubmit,
      sessionId: undefined,
    });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'first prompt');
    });
    act(() => {
      latest!.submitText();
    });

    // The host allocates through its own handle seam, so the submission never
    // learns the allocated id. The user switches to an unrelated session and
    // taps its composer to type; the arriving acceptance must not close it.
    await rerender({ sessionId: 'sess-unrelated' });
    act(() => {
      textarea.blur();
      textarea.focus();
    });
    expect(document.activeElement).toBe(textarea);

    admission.commit();
    expect(document.activeElement).toBe(textarea);
  });

  it('keeps a composer the user re-focused while an in-session admission was pending', async () => {
    const admission = deferredAdmission();
    const { getTextarea } = await mount({ onSubmit: admission.onSubmit });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'pending prompt');
    });
    act(() => {
      latest!.submitText();
    });

    // The user taps the composer again to start the next message before the
    // deferred acceptance lands.
    act(() => {
      textarea.blur();
      textarea.focus();
    });
    expect(document.activeElement).toBe(textarea);

    admission.commit();
    expect(document.activeElement).toBe(textarea);
  });

  it('keeps a newly typed draft focused when a first-prompt commitAccepted lands after a session switch without an intervening blur', async () => {
    const admission = deferredAdmission();
    const { getTextarea, rerender } = await mount({
      onSubmit: admission.onSubmit,
      sessionId: undefined,
    });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'first prompt');
    });
    act(() => {
      latest!.submitText();
    });

    await rerender({ sessionId: 'sess-b' });
    act(() => {
      setTextareaInput(textarea, 'new draft in session b');
    });

    admission.commit();
    expect(textarea.value).toBe('new draft in session b');
    expect(document.activeElement).toBe(textarea);
  });

  it('dismisses the keyboard from coarse-pointer CodeMirror when the first prompt allocates the session', async () => {
    window.history.replaceState({}, '', '/?composer=codemirror');
    const admission = deferredAdmission();
    const { getCodeMirrorContent, rerender } = await mount({
      onSubmit: admission.onSubmit,
      sessionId: undefined,
    });
    const content = getCodeMirrorContent();
    act(() => {
      latest!.focus();
      latest!.handle.setText('first prompt');
    });
    act(() => {
      latest!.submitText();
    });
    expect(content.contains(document.activeElement)).toBe(true);

    await rerender({ sessionId: 'sess-first' });
    expect(latest!.getText()).toBe('');
    expect(content.contains(document.activeElement)).toBe(true);

    admission.commit();
    expect(content.contains(document.activeElement)).toBe(false);
  });

  it('dismisses the keyboard from the expanded textarea when the first prompt allocates the session', async () => {
    const admission = deferredAdmission();
    const { getExpandedTextarea, rerender } = await mount({
      onSubmit: admission.onSubmit,
      sessionId: undefined,
      expanded: true,
    });

    const expandedTextarea = getExpandedTextarea();
    act(() => {
      expandedTextarea.focus();
      setTextareaInput(expandedTextarea, 'first prompt');
    });
    act(() => {
      latest!.submitText();
    });
    expect(document.activeElement).toBe(expandedTextarea);

    await rerender({ sessionId: 'sess-first' });
    expect(expandedTextarea.value).toBe('');
    expect(document.activeElement).toBe(expandedTextarea);

    admission.commit();
    expect(document.activeElement).not.toBe(expandedTextarea);
  });

  it('keeps a newer pending draft when an older first-prompt commitAccepted lands first', async () => {
    const commits: ComposerSubmitCommit[] = [];
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        if (commitAccepted) commits.push(commitAccepted);
        return false;
      },
    );
    const { getTextarea, rerender } = await mount({
      onSubmit,
      sessionId: undefined,
    });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'first prompt');
    });
    act(() => {
      latest!.submitText();
    });

    // The first prompt's session arrives while its admission is still pending;
    // the user already started the follow-up in it.
    await rerender({ sessionId: 'sess-first' });
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'second prompt');
    });
    act(() => {
      latest!.submitText();
    });
    expect(commits).toHaveLength(2);

    act(() => {
      commits[0]?.();
    });
    expect(textarea.value).toBe('second prompt');
    expect(document.activeElement).toBe(textarea);

    act(() => {
      commits[1]?.();
    });
    expect(textarea.value).toBe('');
    expect(document.activeElement).not.toBe(textarea);
  });

  it('lets a later host focus() reopen the composer after the dismissal ran', async () => {
    const onSubmit = vi.fn();
    const { getTextarea } = await mount({ onSubmit });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'refocus later');
    });
    act(() => {
      latest!.submitText();
    });
    expect(document.activeElement).not.toBe(textarea);

    act(() => {
      latest!.focus();
    });
    expect(document.activeElement).toBe(textarea);
  });

  it('keeps programmatic fills, clear, and history recall from dismissing or reopening the keyboard', async () => {
    const onSubmit = vi.fn();
    const { getTextarea } = await mount({ onSubmit, sessionId: undefined });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'send first');
    });
    act(() => {
      latest!.submitText();
    });
    expect(document.activeElement).not.toBe(textarea);

    // A programmatic fill is not a send: it neither reopens the keyboard...
    act(() => {
      latest!.handle.setText('next draft');
    });
    expect(textarea.value).toBe('next draft');
    expect(document.activeElement).not.toBe(textarea);

    // ...nor does it or a recall/close take focus away from a focused composer.
    act(() => {
      textarea.focus();
      latest!.pressEditingKey('up');
    });
    expect(textarea.value).toBe('send first');
    expect(document.activeElement).toBe(textarea);

    act(() => {
      latest!.handle.clear();
    });
    expect(textarea.value).toBe('');
    expect(document.activeElement).toBe(textarea);
  });

  it('blurs the focused mobile textarea on an attachment-only submit when text is already empty', async () => {
    const onSubmit = vi.fn();
    const { getTextarea } = await mount({ onSubmit });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      latest!.addTags([
        {
          id: 'tag-1',
          label: 'notes.txt',
          value: '@notes.txt',
          type: 'file',
        },
      ]);
    });
    expect(textarea.value).toBe('');
    expect(document.activeElement).toBe(textarea);

    act(() => {
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(textarea);
  });

  it('blurs CodeMirror on coarse-pointer devices using ?composer=codemirror, while keeping desktop focus intact', async () => {
    window.history.replaceState({}, '', '/?composer=codemirror');
    const onTouchSubmit = vi.fn();
    const touchMounted = await mount({
      coarse: true,
      onSubmit: onTouchSubmit,
    });
    const touchContent = touchMounted.getCodeMirrorContent();
    act(() => {
      latest!.focus();
      latest!.handle.setText('touch codemirror');
    });
    expect(touchContent.contains(document.activeElement)).toBe(true);

    act(() => {
      latest!.submitText();
    });
    expect(onTouchSubmit).toHaveBeenCalledOnce();
    expect(touchContent.contains(document.activeElement)).toBe(false);

    // Cleanup before desktop mount.
    unmountComposerMount();
    window.history.replaceState({}, '', '/');

    const onDesktopSubmit = vi.fn();
    const desktopMounted = await mount({
      coarse: false,
      onSubmit: onDesktopSubmit,
    });
    const desktopContent = desktopMounted.getCodeMirrorContent();
    act(() => {
      latest!.focus();
      latest!.handle.setText('desktop codemirror');
    });
    expect(desktopContent.contains(document.activeElement)).toBe(true);

    act(() => {
      latest!.submitText();
    });
    expect(onDesktopSubmit).toHaveBeenCalledOnce();
    expect(desktopContent.contains(document.activeElement)).toBe(true);
  });

  it('keeps desktop focus when ?composer=textarea is forced on a fine-pointer device', async () => {
    window.history.replaceState({}, '', '/?composer=textarea');
    const onSubmit = vi.fn();
    const { getTextarea } = await mount({
      coarse: false,
      onSubmit,
    });
    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'desktop textarea override');
    });

    act(() => {
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(textarea.value).toBe('');
    expect(document.activeElement).toBe(textarea);
  });

  it('blurs the mobile textarea inside a ShadowRoot mount on touch submit', async () => {
    const onSubmit = vi.fn();
    const { shadow, getTextarea } = await mount({
      onSubmit,
      shadowRoot: true,
    });
    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'shadow prompt');
    });
    expect(shadow?.activeElement).toBe(textarea);

    act(() => {
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(textarea.value).toBe('');
    expect(shadow?.activeElement).not.toBe(textarea);
  });

  it('blurs the focused expanded mobile textarea on accepted submit', async () => {
    const onSubmit = vi.fn();
    const { getExpandedTextarea } = await mount({
      onSubmit,
      expanded: true,
    });
    const expandedTextarea = getExpandedTextarea();
    act(() => {
      expandedTextarea.focus();
      setTextareaInput(expandedTextarea, 'expanded draft');
    });
    expect(document.activeElement).toBe(expandedTextarea);

    act(() => {
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(expandedTextarea.value).toBe('');
    expect(document.activeElement).not.toBe(expandedTextarea);
  });

  it('blurs on accepted shell history search submit and keeps focus when rejected', async () => {
    let accept = false;
    const onSubmit = vi.fn(() => (accept ? undefined : false));
    const { getTextarea } = await mount({ onSubmit });

    const textarea = getTextarea();
    act(() => {
      latest!.setShellMode(true);
    });
    act(() => {
      textarea.focus();
      latest!.searchState.submitSearchMatch('ls -la');
    });
    expect(onSubmit).toHaveBeenCalledWith(
      '!ls -la',
      undefined,
      undefined,
      expect.any(Function),
      { shellMode: true },
    );
    expect(textarea.value).toBe('ls -la');
    expect(document.activeElement).toBe(textarea);

    accept = true;
    act(() => {
      latest!.searchState.submitSearchMatch('pwd');
    });
    expect(onSubmit).toHaveBeenLastCalledWith(
      '!pwd',
      undefined,
      undefined,
      expect.any(Function),
      { shellMode: true },
    );
    expect(textarea.value).toBe('');
    expect(document.activeElement).not.toBe(textarea);
  });

  it('blurs on touch submit of a recalled history entry that restores a migrated parked draft', async () => {
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['recalled prompt']),
    );
    const onSubmit = vi.fn();
    const { getTextarea, rerender } = await mount({
      onSubmit,
      sessionId: undefined,
      atWorkspaceCwd: '/work/repo',
    });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'parked draft');
      textarea.blur();
    });
    // Recall a history entry while a draft is parked, then materialize the new
    // session via retainDraftDuringSessionCreation so showingMigratedHistory is
    // armed when the recalled entry is submitted.
    act(() => {
      textarea.focus();
      latest!.pressEditingKey('up');
    });
    expect(textarea.value).toBe('recalled prompt');

    await latest!.handle.retainDraftDuringSessionCreation(async (alloc) => {
      alloc('sess-migrated');
      await rerender({ sessionId: 'sess-migrated' });
    });

    act(() => {
      textarea.focus();
      latest!.submitText();
    });

    expect(textarea.value).toBe('parked draft');
    expect(document.activeElement).not.toBe(textarea);
  });

  it('does not override an explicit focus() call made after commitAccepted in the same commit', async () => {
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitAccepted?.();
        latest!.focus();
      },
    );
    const { getTextarea } = await mount({ onSubmit });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'refocus after send');
    });

    act(() => {
      latest!.submitText();
    });

    expect(textarea.value).toBe('');
    expect(document.activeElement).toBe(textarea);
  });

  it('preserves touchDownGuard on pointerdown/mousedown and blurs ChatEditor on Send click', async () => {
    mockComposerPointerDevice(true);
    const onSubmit = vi.fn();
    const onCollapseComposer = vi.fn();
    const mounted = createComposerMount();

    await act(async () => {
      mounted.root.render(
        <WebShellPortalRootContext.Provider value={null}>
          <ThemeProvider value="dark">
            <I18nProvider language="en">
              <ChatEditor
                onSubmit={onSubmit}
                commands={[]}
                sessionId="sess-chat"
                onCollapseComposer={onCollapseComposer}
              />
            </I18nProvider>
          </ThemeProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    const textarea = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[data-web-shell-composer-editor]',
    )!;
    expect(textarea).not.toBeNull();

    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'hello from ChatEditor');
    });
    expect(document.activeElement).toBe(textarea);
    expect(
      mounted.container.querySelector(
        '[data-web-shell-mobile-collapse-composer]',
      ),
    ).toBeNull();

    const sendButton = mounted.container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(sendButton).not.toBeNull();
    expect(sendButton.disabled).toBe(false);

    // Touch-down must prevent default on mousedown so the keyboard stays open
    // and Send does not jump away before click fires (#12462).
    let mouseDownPrevented = false;
    act(() => {
      sendButton.dispatchEvent(new Event('touchstart', { bubbles: true }));
      const mouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      sendButton.dispatchEvent(mouseDown);
      mouseDownPrevented = mouseDown.defaultPrevented;
    });
    expect(mouseDownPrevented).toBe(true);
    expect(document.activeElement).toBe(textarea);

    act(() => {
      sendButton.click();
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0]?.[0]).toBe('hello from ChatEditor');
    expect(textarea.value).toBe('');
    expect(document.activeElement).not.toBe(textarea);
    expect(
      mounted.container.querySelector(
        '[data-web-shell-mobile-collapse-composer]',
      ),
    ).not.toBeNull();
  });

  it('keeps the slash menu when touch focus moves into the slash panel', async () => {
    const { getTextarea, container } = await mount({
      commands: [{ name: 'help', description: 'Show help' }],
    });

    const textarea = getTextarea();
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, '/');
    });
    expect(latest!.slashMenu).not.toBeNull();

    const panelItem = container.querySelector<HTMLButtonElement>(
      '[data-slash-panel-item]',
    )!;
    expect(panelItem).not.toBeNull();
    act(() => {
      panelItem.focus();
    });
    expect(latest!.slashMenu).not.toBeNull();
  });

  it('keeps a ChatEditor composer the user re-focused while admission was pending', async () => {
    mockComposerPointerDevice(true);
    let commitPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitPrompt = commitAccepted;
        return false;
      },
    );
    const mounted = createComposerMount();

    await act(async () => {
      mounted.root.render(
        <WebShellPortalRootContext.Provider value={null}>
          <ThemeProvider value="dark">
            <I18nProvider language="en">
              <ChatEditor
                onSubmit={onSubmit}
                commands={[]}
                sessionId="sess-chat"
              />
            </I18nProvider>
          </ThemeProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    const textarea = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[data-web-shell-composer-editor]',
    )!;
    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'pending in ChatEditor');
    });
    act(() => {
      mounted.container
        .querySelector<HTMLButtonElement>('[data-web-shell-composer-submit]')!
        .click();
    });
    expect(onSubmit).toHaveBeenCalledOnce();

    // The real component must forward focus arrivals to the hook, or the
    // arriving acceptance would close the keyboard the user just reopened.
    act(() => {
      textarea.blur();
      textarea.focus();
    });
    act(() => {
      commitPrompt?.();
    });
    expect(document.activeElement).toBe(textarea);
  });
});
