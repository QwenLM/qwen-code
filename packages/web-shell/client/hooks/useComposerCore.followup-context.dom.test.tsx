// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  createComposerMount,
  mockComposerPointerDevice,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../test/composerHarness';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';
import { useFollowupListPresentation } from './useFollowupListPresentation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const suggestions = ['Run tests', 'Review changes'];
const dismiss = vi.fn();
const accept = vi.fn();
let latest: UseComposerCoreReturn;

const submit = vi.fn();

function Editor({
  id,
  group = true,
  allowEmptyMenu = false,
}: {
  id: string;
  group?: boolean;
  allowEmptyMenu?: boolean;
}) {
  const list = useFollowupListPresentation(suggestions, useRef(''), false);
  const composer = useComposerCore({
    sessionId: id,
    commands: [],
    skills: [],
    allowEmptySlashMenu: allowEmptyMenu,
    editorTheme: {},
    onSubmit: submit,
    followupState: { isVisible: true, shownAt: 0, suggestion: suggestions[0] },
    hasFollowupGroup: group,
    onAcceptFollowup: accept,
    onDismissFollowup: dismiss,
    onInputTextChange: list.syncDraft,
    onFollowupCursorChange: list.onFollowupCursorChange,
  });
  latest = composer;
  const mobile = composer.mobileComposer;
  return (
    <>
      {mobile ? (
        <textarea
          ref={mobile.textareaRef}
          value={mobile.value}
          onChange={mobile.onChange}
          onKeyDown={mobile.onKeyDown}
          data-web-shell-composer-editor
        />
      ) : (
        <div ref={composer.containerRef} data-web-shell-composer-editor />
      )}
      {group && <output>{list.suggestions.join('|')}</output>}
    </>
  );
}

async function mount({
  multiple = false,
  touch = false,
  group = true,
  allowEmptyMenu = false,
} = {}) {
  mockComposerPointerDevice(touch);
  const { root } = createComposerMount();
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <Editor id="first" group={group} allowEmptyMenu={allowEmptyMenu} />
        {multiple && <Editor id="second" />}
      </I18nProvider>,
    );
  });
  return latest.viewRef.current!;
}

function press(target: HTMLElement, key: string) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

afterEach(() => {
  unmountComposerMount();
  localStorage.clear();
  restoreComposerPointerDevice();
  vi.clearAllMocks();
});

it('suspends completion in shell mode without dismissing the group', async () => {
  const view = await mount();
  const ghost = () => view.contentDOM.querySelector('.cm-followup-ghost');
  expect(ghost()).not.toBeNull();
  act(() => latest.toggleShellMode());
  expect(latest.shellMode).toBe(true);
  expect(ghost()).toBeNull();
  press(view.contentDOM, 'ArrowRight');
  expect(latest.getText()).toBe('');
  expect(accept).not.toHaveBeenCalled();
  press(view.contentDOM, 'Escape');
  expect(latest.shellMode).toBe(false);
  expect(dismiss).not.toHaveBeenCalled();
  expect(ghost()).not.toBeNull();
});

it.each(['Tab', 'ArrowRight'])(
  'keeps body %s available to a lone composer',
  async (key) => {
    const view = await mount();
    act(() => view.contentDOM.blur());
    press(document.body, key);
    expect(accept).toHaveBeenCalledOnce();
    expect(latest.getText()).toBe(suggestions[0]);
  },
);

it('keeps body Escape available to a lone composer', async () => {
  const view = await mount();
  act(() => view.contentDOM.blur());
  press(document.body, 'Escape');
  expect(dismiss).toHaveBeenCalledOnce();
});

it.each(['direct', 'history'])(
  'does not dismiss on accepted %s shell submission',
  async (source) => {
    await mount();
    act(() => latest.toggleShellMode());
    if (source === 'direct') {
      act(() => latest.setText('pwd'));
      act(() => latest.submitText());
    } else {
      act(() => latest.searchState.submitSearchMatch('pwd'));
    }
    expect(submit).toHaveBeenCalledOnce();
    expect(latest.getText()).toBe('');
    expect(dismiss).not.toHaveBeenCalled();
  },
);

it.each(['Run', '/help', '!pwd'])(
  'does not mark submission of %s as explicit dismissal',
  async (text) => {
    await mount();
    act(() => latest.setText(text));
    act(() => latest.submitText());
    expect(submit).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
  },
);

it.each(['Tab', 'ArrowRight'])(
  'only accepts %s in the focused pane when there are two editors',
  async (key) => {
    const view = await mount({ multiple: true });
    act(() => view.contentDOM.blur());
    expect(document.activeElement).toBe(document.body);
    press(document.body, key);
    expect(accept).not.toHaveBeenCalled();
    act(() => view.focus());
    press(view.contentDOM, key);
    expect(accept).toHaveBeenCalledOnce();
    expect(latest.getText()).toBe(suggestions[0]);
  },
);

it('does not dismiss a single hidden ghost until the cursor returns to the end', async () => {
  const view = await mount({ group: false });
  act(() => latest.setText('Run'));
  act(() => view.dispatch({ selection: { anchor: 1 } }));
  expect(view.contentDOM.querySelector('.cm-followup-ghost')).toBeNull();
  press(view.contentDOM, 'Escape');
  expect(dismiss).not.toHaveBeenCalled();
  act(() => view.dispatch({ selection: { anchor: 3 } }));
  press(view.contentDOM, 'Escape');
  expect(dismiss).toHaveBeenCalledOnce();
});

it('uses the lone touch editor for body Escape only while its chip is visible', async () => {
  await mount({ touch: true, group: false });
  const textarea = document.querySelector('textarea')!;
  act(() => latest.setText('Run'));
  expect(textarea.value).toBe('Run');
  press(textarea, 'Escape');
  expect(dismiss).not.toHaveBeenCalled();
  act(() => latest.setText(''));
  act(() => textarea.blur());
  expect(document.activeElement).toBe(document.body);
  textarea.checkVisibility = () => false;
  press(document.body, 'Escape');
  expect(dismiss).not.toHaveBeenCalled();
  textarea.checkVisibility = () => true;
  press(document.body, 'Escape');
  expect(dismiss).toHaveBeenCalledOnce();
});

it('ignores ambiguous body Escape but honors the focused pane', async () => {
  const view = await mount({ multiple: true });
  act(() => view.contentDOM.blur());
  expect(document.activeElement).toBe(document.body);
  press(document.body, 'Escape');
  expect(dismiss).not.toHaveBeenCalled();
  act(() => view.focus());
  press(view.contentDOM, 'Escape');
  expect(dismiss).toHaveBeenCalledOnce();
});

it('closes an empty desktop slash menu before dismissing the group', async () => {
  const view = await mount({ allowEmptyMenu: true });
  act(() => latest.insertText('/zzz'));
  expect(latest.slashMenu?.items).toEqual([]);
  const escape = () => {
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => view.contentDOM.dispatchEvent(event));
    return event;
  };
  expect(escape().defaultPrevented).toBe(false);
  expect(latest.slashMenu).toBeNull();
  expect(dismiss).not.toHaveBeenCalled();
  escape();
  expect(dismiss).toHaveBeenCalledOnce();
});

it('ignores touch Escape already handled by the open menu layer', async () => {
  await mount({ touch: true, allowEmptyMenu: true });
  const textarea = document.querySelector('textarea')!;
  act(() => latest.setText('/zzz'));
  expect(latest.slashMenu?.items).toEqual([]);
  const closeMenu = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    latest.closeSlashMenu();
    event.preventDefault();
  };
  document.addEventListener('keydown', closeMenu, true);
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    code: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  try {
    act(() => textarea.dispatchEvent(event));
  } finally {
    document.removeEventListener('keydown', closeMenu, true);
  }
  expect(event.defaultPrevented).toBe(true);
  expect(latest.slashMenu).toBeNull();
  expect(dismiss).not.toHaveBeenCalled();
});

it('returns the primary option to the list whenever the cursor hides the suffix', async () => {
  const view = await mount();
  act(() => latest.setText('Run'));
  for (const [anchor, head] of [
    [3, 3],
    [1, 1],
    [1, 3],
    [3, 3],
  ]) {
    act(() => view.dispatch({ selection: { anchor, head } }));
    const visible = anchor === 3;
    expect(!!view.contentDOM.querySelector('.cm-followup-ghost')).toBe(visible);
    expect(document.querySelector('output')!.textContent).toBe(
      visible ? suggestions[1] : suggestions.join('|'),
    );
  }
});
