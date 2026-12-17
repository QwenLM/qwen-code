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

function Editor({ id }: { id: string }) {
  const list = useFollowupListPresentation(suggestions, useRef(''), false);
  const composer = useComposerCore({
    sessionId: id,
    commands: [],
    skills: [],
    editorTheme: {},
    onSubmit: vi.fn(),
    followupState: { isVisible: true, shownAt: 0, suggestion: suggestions[0] },
    hasFollowupGroup: true,
    onAcceptFollowup: accept,
    onDismissFollowup: dismiss,
    onInputTextChange: list.syncDraft,
    onFollowupCursorChange: list.onFollowupCursorChange,
  });
  latest = composer;
  return (
    <>
      <div ref={composer.containerRef} data-web-shell-composer-editor />
      <output>{list.suggestions.join('|')}</output>
    </>
  );
}

async function mount(multiple = false) {
  mockComposerPointerDevice(false);
  const { root } = createComposerMount();
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <Editor id="first" />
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

it('keeps body Escape available to a lone composer', async () => {
  const view = await mount();
  act(() => view.contentDOM.blur());
  press(document.body, 'Escape');
  expect(dismiss).toHaveBeenCalledOnce();
});

it('ignores ambiguous body Escape but honors the focused pane', async () => {
  const view = await mount(true);
  act(() => view.contentDOM.blur());
  expect(document.activeElement).toBe(document.body);
  press(document.body, 'Escape');
  expect(dismiss).not.toHaveBeenCalled();
  act(() => view.focus());
  press(view.contentDOM, 'Escape');
  expect(dismiss).toHaveBeenCalledOnce();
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
