// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../themeContext';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from '../components/ChatEditor';
import {
  useComposerCore,
  type ComposerSubmitCommit,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from './useComposerCore';
import { TOUCH_COMPOSER_QUERY } from './useIsTouchComposer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);

let hostElement: HTMLDivElement | null = null;
let mountContainer: HTMLElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

function mockPointerDevice(coarse: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: coarse && query === TOUCH_COMPOSER_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: coarse ? 5 : 0,
    configurable: true,
  });
}

function Harness({
  onSubmit,
  sessionId,
  atWorkspaceCwd,
  expanded = false,
  shellModeEnabled,
  attachmentsEnabled,
  onBlurObserved,
}: {
  onSubmit: UseComposerCoreOptions['onSubmit'];
  sessionId?: string;
  atWorkspaceCwd?: string;
  expanded?: boolean;
  shellModeEnabled?: boolean;
  attachmentsEnabled?: boolean;
  onBlurObserved?: (valueAtBlur: string) => void;
}) {
  const composer = useComposerCore({
    onSubmit,
    commands: [],
    editorTheme: {},
    sessionId,
    atWorkspaceCwd,
    shellModeEnabled,
    attachmentsEnabled,
  });
  latest = composer;

  return (
    <div {...composer.imageTransferHandlers} data-web-shell-composer-surface>
      {composer.mobileComposer ? (
        <textarea
          ref={composer.mobileComposer.textareaRef}
          value={composer.mobileComposer.value}
          onChange={composer.mobileComposer.onChange}
          onBlur={(event) => {
            onBlurObserved?.(event.currentTarget.value);
            composer.mobileComposer?.onBlur(event);
          }}
          onKeyDown={composer.mobileComposer.onKeyDown}
          data-web-shell-composer-editor
        />
      ) : (
        <div ref={composer.containerRef} data-web-shell-composer-editor />
      )}
      {expanded && composer.mobileComposer && (
        <textarea
          ref={composer.mobileComposer.expandedTextareaRef}
          value={composer.mobileComposer.value}
          onChange={composer.mobileComposer.onChange}
          onBlur={composer.mobileComposer.onBlur}
          data-expanded
        />
      )}
    </div>
  );
}

async function mount(
  options: {
    coarse?: boolean;
    onSubmit?: UseComposerCoreOptions['onSubmit'];
    sessionId?: string;
    atWorkspaceCwd?: string;
    expanded?: boolean;
    shellModeEnabled?: boolean;
    attachmentsEnabled?: boolean;
    shadowRoot?: boolean;
    onBlurObserved?: (valueAtBlur: string) => void;
  } = {},
) {
  const {
    coarse = true,
    onSubmit = vi.fn(),
    atWorkspaceCwd = '/work/repo',
    expanded = false,
    shellModeEnabled = true,
    attachmentsEnabled = true,
    shadowRoot = false,
    onBlurObserved,
  } = options;
  const sessionId = 'sessionId' in options ? options.sessionId : 'sess-1';
  mockPointerDevice(coarse);
  hostElement = document.createElement('div');
  document.body.append(hostElement);
  const shadow = shadowRoot ? hostElement.attachShadow({ mode: 'open' }) : null;
  mountContainer = document.createElement('div');
  (shadow ?? hostElement).append(mountContainer);
  root = createRoot(mountContainer);

  let currentSessionId = sessionId;
  let currentExpanded = expanded;
  const render = () => (
    <WebShellPortalRootContext.Provider value={null}>
      <I18nProvider language="en">
        <Harness
          onSubmit={onSubmit}
          sessionId={currentSessionId}
          atWorkspaceCwd={atWorkspaceCwd}
          expanded={currentExpanded}
          shellModeEnabled={shellModeEnabled}
          attachmentsEnabled={attachmentsEnabled}
          onBlurObserved={onBlurObserved}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>
  );

  await act(async () => {
    root!.render(render());
  });

  return {
    shadow,
    container: mountContainer,
    getTextarea: () =>
      mountContainer!.querySelector<HTMLTextAreaElement>(
        'textarea[data-web-shell-composer-editor]',
      )!,
    getExpandedTextarea: () =>
      mountContainer!.querySelector<HTMLTextAreaElement>(
        'textarea[data-expanded]',
      )!,
    getCodeMirrorContent: () =>
      mountContainer!.querySelector<HTMLElement>('.cm-content')!,
    rerender: async (next: { sessionId?: string; expanded?: boolean } = {}) => {
      if ('sessionId' in next) currentSessionId = next.sessionId;
      if ('expanded' in next) currentExpanded = next.expanded ?? false;
      await act(async () => {
        root!.render(render());
      });
    },
  };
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
  act(() => {
    root?.unmount();
  });
  hostElement?.remove();
  hostElement = null;
  mountContainer = null;
  root = null;
  latest = null;
  window.matchMedia = originalMatchMedia;
  if (originalMaxTouchPoints) {
    Object.defineProperty(
      Navigator.prototype,
      'maxTouchPoints',
      originalMaxTouchPoints,
    );
  }
  window.history.replaceState({}, '', '/');
  localStorage.clear();
  vi.restoreAllMocks();
});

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
    act(() => {
      root?.unmount();
    });
    hostElement?.remove();
    hostElement = null;
    mountContainer = null;
    root = null;
    latest = null;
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
    mockPointerDevice(true);
    const onSubmit = vi.fn();
    const onCollapseComposer = vi.fn();
    hostElement = document.createElement('div');
    document.body.append(hostElement);
    root = createRoot(hostElement);

    await act(async () => {
      root!.render(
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

    const textarea = hostElement.querySelector<HTMLTextAreaElement>(
      'textarea[data-web-shell-composer-editor]',
    )!;
    expect(textarea).not.toBeNull();

    act(() => {
      textarea.focus();
      setTextareaInput(textarea, 'hello from ChatEditor');
    });
    expect(document.activeElement).toBe(textarea);
    expect(
      hostElement.querySelector('[data-web-shell-mobile-collapse-composer]'),
    ).toBeNull();

    const sendButton = hostElement.querySelector<HTMLButtonElement>(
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
      hostElement.querySelector('[data-web-shell-mobile-collapse-composer]'),
    ).not.toBeNull();
  });
});
