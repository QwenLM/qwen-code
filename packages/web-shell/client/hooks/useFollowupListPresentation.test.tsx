// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  followupListForPresentation,
  followupPrimaryHiddenFromList,
  useFollowupListPresentation,
} from './useFollowupListPresentation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('followup list presentation', () => {
  const suggestions = ['First', 'Second', 'Third'];

  it('keeps only alternatives while the desktop draft completes the visible primary ghost', () => {
    expect(
      followupListForPresentation(suggestions, '', false, 'First'),
    ).toEqual(['Second', 'Third']);
    expect(
      followupListForPresentation(suggestions, 'Fi', false, 'First'),
    ).toEqual(['Second', 'Third']);
  });

  it('keeps the primary option when the inline ghost is pending, disabled, or different', () => {
    expect(followupListForPresentation(suggestions, '', false, null)).toEqual(
      suggestions,
    );
    expect(
      followupListForPresentation(suggestions, 'Fi', false, 'Other'),
    ).toEqual(suggestions);
    expect(followupPrimaryHiddenFromList(suggestions, '', false, null)).toBe(
      false,
    );
  });

  it('shows the full desktop list when the draft does not match the first option', () => {
    expect(
      followupListForPresentation(suggestions, 'zzz', false, 'First'),
    ).toEqual(suggestions);
    expect(
      followupPrimaryHiddenFromList(suggestions, 'zzz', false, 'First'),
    ).toBe(false);
  });

  it('keeps the complete array on touch for any draft', () => {
    expect(followupListForPresentation(suggestions, '', true, 'First')).toEqual(
      suggestions,
    );
    expect(
      followupListForPresentation(suggestions, 'Fi', true, 'First'),
    ).toEqual(suggestions);
  });
});

describe('useFollowupListPresentation', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
  });

  it('renders once per match transition and keeps the presented array identity stable', () => {
    const draftRef = { current: '' };
    const source = ['First', 'Second', 'Third'];
    let renders = 0;
    let latest: ReturnType<typeof useFollowupListPresentation> | undefined;
    function Host({
      suggestions,
      inline = 'First',
    }: {
      suggestions: readonly string[];
      inline?: string | null;
    }) {
      renders += 1;
      latest = useFollowupListPresentation(
        suggestions,
        draftRef,
        false,
        inline,
      );
      return null;
    }
    root = createRoot(document.createElement('div'));
    const render = (
      suggestions: readonly string[],
      inline: string | null = 'First',
    ) => act(() => root!.render(createElement(Host, { suggestions, inline })));
    render(source, null);
    expect(latest?.suggestions).toBe(source);
    expect(latest?.primaryHidden).toBe(false);
    render(source, 'First');
    const initial = latest?.suggestions;
    expect(initial).toEqual(['Second', 'Third']);
    expect(latest?.primaryHidden).toBe(true);
    render(source, 'First');
    expect(latest?.suggestions).toBe(initial);
    const before = renders;
    const sync = (text: string) =>
      act(() => {
        draftRef.current = text;
        latest?.syncDraft(text);
      });
    sync('Fi');
    expect(renders).toBe(before);
    expect(latest?.primaryHidden).toBe(true);
    sync('zzz');
    expect(renders).toBe(before + 1);
    expect(latest?.suggestions).toBe(source);
    expect(latest?.primaryHidden).toBe(false);
    sync('zzzz');
    expect(renders).toBe(before + 1);
    sync('');
    expect(renders).toBe(before + 2);
    expect(latest?.suggestions).toEqual(['Second', 'Third']);
  });

  it('re-renders on empty/non-empty transitions only when watchEmpty is enabled and syncs external clears', () => {
    const draftRef = { current: '' };
    const source = ['First', 'Second'];
    let renders = 0;
    let latest: ReturnType<typeof useFollowupListPresentation> | undefined;
    function Host({
      suggestions,
      isTouch,
      watchEmpty,
    }: {
      suggestions: readonly string[];
      isTouch: boolean;
      watchEmpty: boolean;
    }) {
      renders += 1;
      latest = useFollowupListPresentation(
        suggestions,
        draftRef,
        isTouch,
        suggestions[0] ?? null,
        watchEmpty,
      );
      return null;
    }
    root = createRoot(document.createElement('div'));
    const render = (
      suggestions: readonly string[],
      isTouch: boolean,
      watchEmpty: boolean,
    ) =>
      act(() =>
        root!.render(createElement(Host, { suggestions, isTouch, watchEmpty })),
      );

    // When watchEmpty is false and hidden does not change (touch keeps full list),
    // empty <-> non-empty transitions do not trigger redundant re-renders.
    render(source, true, false);
    const initialComposerProps = latest?.composerProps;
    expect(initialComposerProps?.hasFollowupGroup).toBe(true);
    expect(initialComposerProps?.onFollowupCursorChange).toBe(
      latest?.onFollowupCursorChange,
    );
    render(source, true, false);
    expect(latest?.composerProps).toBe(initialComposerProps);
    const beforeWatchOff = renders;
    act(() => latest?.syncDraft('draft'));
    expect(draftRef.current).toBe('draft');
    expect(renders).toBe(beforeWatchOff);
    act(() => latest?.syncDraft(''));
    expect(renders).toBe(beforeWatchOff);

    // Enabling watchEmpty triggers one render per empty <-> non-empty transition,
    // without re-rendering on non-empty -> non-empty edits.
    render([], false, true);
    expect(latest?.composerProps.hasFollowupGroup).toBe(false);
    const beforeWatchOn = renders;
    act(() => latest?.syncDraft('a'));
    expect(renders).toBe(beforeWatchOn + 1);
    act(() => latest?.syncDraft('ab'));
    expect(renders).toBe(beforeWatchOn + 1);
    act(() => latest?.syncDraft(''));
    expect(renders).toBe(beforeWatchOn + 2);
    act(() => latest?.syncDraft(''));
    expect(renders).toBe(beforeWatchOn + 2);

    // Non-empty draft -> external clear + host re-render syncs emptyRef so
    // the next keystroke triggers a transition back to non-empty.
    act(() => latest?.syncDraft('hello'));
    expect(renders).toBe(beforeWatchOn + 3);
    draftRef.current = '';
    render(source, false, true);
    const afterExternalClear = renders;
    // Matching prefix ('Fi') keeps hidden=true, so only emptyChanged triggers.
    act(() => latest?.syncDraft('Fi'));
    expect(renders).toBe(afterExternalClear + 1);
    expect(latest?.suggestions).toEqual(['Second']);
    expect(latest?.composerProps.hasFollowupGroup).toBe(true);
  });
});
