/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellComposerTag } from '../customization';
import { I18nProvider } from '../i18n';
import { TOUCH_COMPOSER_QUERY } from './useIsTouchComposer';
import {
  getInlineComposerTags,
  useComposerCore,
  type UseComposerCoreReturn,
} from './useComposerCore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

function setTouchMode(enabled: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: enabled && query === TOUCH_COMPOSER_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: enabled ? 5 : 0,
    configurable: true,
  });
}

function Harness() {
  const composer = useComposerCore({
    onSubmit: () => true,
    commands: [],
    editorTheme: {},
  });
  latest = composer;
  if (composer.mobileComposer) {
    return (
      <textarea
        ref={composer.mobileComposer.textareaRef}
        value={composer.mobileComposer.value}
        onChange={composer.mobileComposer.onChange}
      />
    );
  }
  return <div ref={composer.containerRef} />;
}

async function mount(touch: boolean) {
  setTouchMode(touch);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <Harness />
      </I18nProvider>,
    );
  });
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
  latest = null;
  document.body.innerHTML = '';
  window.matchMedia = originalMatchMedia;
  if (originalMaxTouchPoints) {
    Object.defineProperty(
      Navigator.prototype,
      'maxTouchPoints',
      originalMaxTouchPoints,
    );
  }
});

describe('useComposerCore insertText position & getText (#20858)', () => {
  it('supports start, end, and cursor positions on CodeMirror while preserving inline tags', async () => {
    await mount(false);
    const tag: WebShellComposerTag = {
      id: 'ctx-1',
      label: 'File',
      value: 'README.md',
      kind: 'file',
      serialized: '@README.md',
    };

    act(() => {
      latest!.handle.setText('hello world');
      latest!.handle.addTags([tag], { placement: 'inline', position: 'end' });
    });

    const initialText = latest!.handle.getText();
    expect(initialText).toContain('hello world');
    expect(getInlineComposerTags(latest!.viewRef.current!)).toHaveLength(1);

    // Move caret to middle of "hello world" (offset 5)
    act(() => {
      latest!.viewRef.current!.dispatch({ selection: { anchor: 5 } });
    });

    // Insert at start
    act(() => {
      latest!.handle.insertText('/review ', { position: 'start' });
    });
    expect(latest!.handle.getText().startsWith('/review hello world')).toBe(
      true,
    );
    expect(getInlineComposerTags(latest!.viewRef.current!)).toHaveLength(1);

    // Insert at end
    act(() => {
      latest!.handle.insertText(' please', { position: 'end' });
    });
    expect(latest!.handle.getText().endsWith(' please')).toBe(true);
    expect(getInlineComposerTags(latest!.viewRef.current!)).toHaveLength(1);

    // Default ('cursor') inserts at current selection
    act(() => {
      latest!.viewRef.current!.dispatch({ selection: { anchor: 8 } });
      latest!.handle.insertText('[mid]');
    });
    expect(latest!.handle.getText()).toContain('/review [mid]hello world');
    expect(getInlineComposerTags(latest!.viewRef.current!)).toHaveLength(1);
  });

  it('supports start, end, and cursor positions on touch textarea while preserving top tags', async () => {
    await mount(true);
    const tag: WebShellComposerTag = {
      id: 'ctx-2',
      label: 'Doc',
      value: 'spec.md',
      serialized: '@spec.md',
    };

    act(() => {
      latest!.handle.setText('world');
      latest!.handle.addTags([tag], { placement: 'inline' });
    });

    const textarea = container!.querySelector('textarea')!;
    textarea.setSelectionRange(2, 2);

    act(() => {
      latest!.handle.insertText('/plan ', { position: 'start' });
    });
    expect(latest!.handle.getText()).toBe('/plan world');
    expect(latest!.composerTags.map((t) => t.id)).toEqual(['ctx-2']);

    act(() => {
      latest!.handle.insertText('!', { position: 'end' });
    });
    expect(latest!.handle.getText()).toBe('/plan world!');
    expect(latest!.composerTags.map((t) => t.id)).toEqual(['ctx-2']);

    textarea.setSelectionRange(6, 6);
    act(() => {
      latest!.handle.insertText('my ', { position: 'cursor' });
    });
    expect(latest!.handle.getText()).toBe('/plan my world!');
    expect(latest!.composerTags.map((t) => t.id)).toEqual(['ctx-2']);
  });

  it('inserts a literal "/" at an explicit position on a line that already starts with "/"', async () => {
    await mount(false);

    act(() => {
      latest!.handle.setText('/review');
      latest!.viewRef.current!.dispatch({ selection: { anchor: 7 } });
    });

    // Caret insertion keeps the pre-existing slash-menu suppression.
    act(() => {
      latest!.handle.insertText('/');
    });
    expect(latest!.handle.getText()).toBe('/review');

    act(() => {
      latest!.handle.insertText('/', { position: 'end' });
    });
    expect(latest!.handle.getText()).toBe('/review/');

    act(() => {
      latest!.handle.insertText('/', { position: 'start' });
    });
    expect(latest!.handle.getText()).toBe('//review/');
  });

  it('inserts a literal "/" at an explicit position on the touch composer', async () => {
    await mount(true);

    act(() => {
      latest!.handle.setText('/review');
    });
    container!.querySelector('textarea')!.setSelectionRange(7, 7);

    act(() => {
      latest!.handle.insertText('/', { position: 'end' });
    });
    expect(latest!.handle.getText()).toBe('/review/');

    act(() => {
      latest!.handle.insertText('/', { position: 'start' });
    });
    expect(latest!.handle.getText()).toBe('//review/');
  });
});
