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
import { createSessionReferenceTag } from './useAtMentionSources';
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

function Harness({
  mountTextarea = true,
  mountExpandedTextarea = false,
}: {
  mountTextarea?: boolean;
  mountExpandedTextarea?: boolean;
} = {}) {
  const composer = useComposerCore({
    onSubmit: () => true,
    commands: [],
    editorTheme: {},
  });
  latest = composer;
  if (composer.mobileComposer) {
    return (
      <>
        {mountTextarea && (
          <textarea
            data-testid="mobile-textarea"
            ref={composer.mobileComposer.textareaRef}
            value={composer.mobileComposer.value}
            onChange={composer.mobileComposer.onChange}
          />
        )}
        {mountExpandedTextarea && (
          <textarea
            data-testid="expanded-textarea"
            ref={composer.mobileComposer.expandedTextareaRef}
            value={composer.mobileComposer.value}
            onChange={composer.mobileComposer.onChange}
          />
        )}
      </>
    );
  }
  return <div ref={composer.containerRef} />;
}

async function mount(
  touch: boolean,
  options?: { mountTextarea?: boolean; mountExpandedTextarea?: boolean },
) {
  setTouchMode(touch);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <Harness {...options} />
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

describe('removing an appended session reference', () => {
  it.each(['draft', 'draft  ', 'draft\n', '  '])(
    'restores the exact draft %j',
    async (draft) => {
      await mount(false);
      const tag = createSessionReferenceTag('source', 'Research');
      const { handle } = latest!;
      act(() => {
        handle.setText(draft);
        handle.addTags([tag], { placement: 'inline', position: 'end' });
      });
      act(() => handle.removeTag(tag.id));
      expect(handle.getText()).toBe(draft);
    },
  );

  it('keeps a separator before text typed after the reference', async () => {
    await mount(false);
    const tag = createSessionReferenceTag('source', 'Research');
    const { handle } = latest!;
    act(() => {
      handle.setText('draft');
      handle.addTags([tag], { placement: 'inline', position: 'end' });
      handle.insertText('new ', { position: 'start' });
      handle.insertText('continued', { position: 'end' });
    });
    act(() => handle.removeTag(tag.id));
    expect(handle.getText()).toBe('new draft continued');
  });

  it.each([
    ['draft', 'draft '],
    ['draft  ', 'draft  '],
  ])(
    'restores %j after removing consecutive references in either order',
    async (draft, prefix) => {
      await mount(false);
      const { handle } = latest!;
      const a = createSessionReferenceTag('a');
      const b = createSessionReferenceTag('b');
      for (const [first, last] of [
        [a, b],
        [b, a],
      ]) {
        act(() => {
          handle.setText(draft);
          handle.addTags([a], { placement: 'inline', position: 'end' });
          handle.addTags([b], { placement: 'inline', position: 'end' });
          handle.removeTag(first.id);
        });
        expect(handle.getText()).toBe(`${prefix}${last.serialized} `);
        act(() => handle.removeTag(last.id));
        expect(handle.getText()).toBe(draft);
      }
    },
  );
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

  it('reports getTextBeforeCaret from selection.from on CodeMirror', async () => {
    await mount(false);

    act(() => {
      latest!.handle.setText('line one\n');
    });
    expect(latest!.handle.getText()).toBe('line one\n');
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('line one\n');

    // Park caret at end of line one (before the trailing newline).
    act(() => {
      latest!.viewRef.current!.dispatch({ selection: { anchor: 8 } });
    });
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('line one');

    // Start of document.
    act(() => {
      latest!.viewRef.current!.dispatch({ selection: { anchor: 0 } });
    });
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('');

    // Backward selection (anchor > head): insertion uses selection.from.
    act(() => {
      latest!.viewRef.current!.dispatch({ selection: { anchor: 9, head: 4 } });
    });
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('line');

    // Inserting a quote at line one|\n using getTextBeforeCaret starts it on a
    // fresh line instead of running into "line one".
    act(() => {
      latest!.viewRef.current!.dispatch({ selection: { anchor: 8 } });
    });
    const before = latest!.handle.getTextBeforeCaret?.() ?? '';
    const quote = 'PR #42 — @reviewer\n\n';
    act(() => {
      latest!.handle.insertText(
        before.length > 0 && !before.endsWith('\n') ? `\n${quote}` : quote,
      );
    });
    expect(latest!.handle.getText()).toBe('line one\nPR #42 — @reviewer\n\n\n');
  });

  it('reports getTextBeforeCaret from the active textarea selection on touch composer', async () => {
    await mount(true);

    act(() => {
      latest!.handle.setText('line one\n');
    });
    const textarea = container!.querySelector('textarea')!;
    textarea.setSelectionRange(8, 8);
    expect(latest!.handle.getText()).toBe('line one\n');
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('line one');

    textarea.setSelectionRange(0, 0);
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('');

    textarea.setSelectionRange(9, 9);
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('line one\n');

    textarea.setSelectionRange(4, 9);
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('line');

    textarea.setSelectionRange(8, 8);
    const before = latest!.handle.getTextBeforeCaret?.() ?? '';
    const quote = 'PR #42 — @reviewer\n\n';
    act(() => {
      latest!.handle.insertText(
        before.length > 0 && !before.endsWith('\n') ? `\n${quote}` : quote,
      );
    });
    expect(latest!.handle.getText()).toBe('line one\nPR #42 — @reviewer\n\n\n');
  });

  it('prefers the expanded touch textarea and falls back to full draft when unmounted', async () => {
    await mount(true, { mountTextarea: true, mountExpandedTextarea: true });

    act(() => {
      latest!.handle.setText('line one\n');
    });
    const inlineEl = container!.querySelector<HTMLTextAreaElement>(
      '[data-testid="mobile-textarea"]',
    )!;
    const expandedEl = container!.querySelector<HTMLTextAreaElement>(
      '[data-testid="expanded-textarea"]',
    )!;
    inlineEl.setSelectionRange(9, 9);
    expandedEl.setSelectionRange(8, 8);
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('line one');

    // Unmount both textareas to match the el === null fallback in insertText.
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Harness mountTextarea={false} mountExpandedTextarea={false} />
        </I18nProvider>,
      );
    });
    expect(latest!.handle.getTextBeforeCaret?.()).toBe('line one\n');
  });

  it('replaceTextRange replaces only the target slice on desktop while keeping leading inline tags intact', async () => {
    await mount(false);
    const tag: WebShellComposerTag = {
      id: 'ctx-pr',
      label: 'Doc',
      value: 'spec.md',
      serialized: '@spec.md',
    };

    act(() => {
      latest!.handle.addTags([tag], { placement: 'inline' });
      latest!.handle.insertText('\nSummarize issues', { position: 'end' });
    });

    const before = latest!.handle.getText();
    const start = before.lastIndexOf('Summarize issues');
    expect(start).toBeGreaterThan(0);

    act(() => {
      latest!.handle.replaceTextRange?.(start, before.length, 'Fix CI & push');
    });

    expect(latest!.handle.getText()).toBe(
      `${before.slice(0, start)}Fix CI & push`,
    );
    expect(getInlineComposerTags(latest!.viewRef.current!)).toHaveLength(1);
    expect(latest!.viewRef.current!.state.selection.main.anchor).toBe(
      latest!.handle.getText().length,
    );
    act(() => {
      latest!.handle.replaceTextRange?.(9999, 9999, '!');
      latest!.handle.replaceTextRange?.(-3, 0, '[');
    });
    expect(latest!.handle.getText()).toBe(
      `[${before.slice(0, start)}Fix CI & push!`,
    );
  });

  it('replaceTextRange replaces only the target slice on touch composer', async () => {
    await mount(true);

    act(() => {
      latest!.handle.setText('User prefix\nSummarize issues');
    });
    const before = latest!.handle.getText();
    const start = before.indexOf('Summarize issues');

    act(() => {
      latest!.handle.replaceTextRange?.(start, before.length, 'Fix CI & push');
    });

    expect(latest!.handle.getText()).toBe('User prefix\nFix CI & push');
  });
});
