// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import { act } from 'react';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
  type ComposerHarnessMount,
} from '../test/composerHarness';
import type { UseComposerCoreReturn } from './useComposerCore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let latest: UseComposerCoreReturn | null = null;
let harness: ComposerHarnessMount | null = null;

async function mount(options?: { shadowRoot?: boolean }) {
  harness = await mountComposerHarness({
    coarse: true,
    shadowRoot: options?.shadowRoot,
    onSubmit: vi.fn(),
    onComposer: (composer) => {
      latest = composer;
    },
  });
}

function textarea() {
  return harness!.getTextarea();
}

function typeText(text: string) {
  act(() => {
    latest!.mobileComposer!.onChange({
      target: { value: text },
    } as React.ChangeEvent<HTMLTextAreaElement>);
  });
}

afterEach(() => {
  unmountComposerMount();
  harness = null;
  latest = null;
  restoreComposerPointerDevice();
  vi.restoreAllMocks();
});

describe('touch caret layout snapshot reuse', () => {
  it('reuses one layout read per focused vertical press across cache misses and hits', async () => {
    await mount();
    const el = textarea();
    typeText('abcdefgh\nijklmnop\nqrstuvwx');
    el.style.width = '300px';
    el.style.paddingTop = '0px';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
    Object.defineProperty(el, 'clientWidth', {
      configurable: true,
      value: 300,
    });
    el.focus();
    el.setSelectionRange(2, 2);

    const styleSpy = vi.spyOn(window, 'getComputedStyle');
    const styleCallsFor = () =>
      styleSpy.mock.calls.filter(([node]) => node === el).length;
    try {
      // Cold mirror cache (miss): 1 computed-style read for the entire press.
      styleSpy.mockClear();
      act(() => latest!.pressEditingKey('down'));
      expect(el.selectionStart).toBe(11);
      expect(styleCallsFor()).toBe(1);
      const firstMirror = document.querySelector<HTMLElement>(
        '[data-web-shell-caret-mirror]',
      );
      expect(firstMirror).not.toBeNull();

      // Warm mirror cache (hit): still 1 read and reuses the same mirror node.
      styleSpy.mockClear();
      act(() => latest!.pressEditingKey('down'));
      expect(el.selectionStart).toBe(20);
      expect(styleCallsFor()).toBe(1);
      expect(
        document.querySelector<HTMLElement>('[data-web-shell-caret-mirror]'),
      ).toBe(firstMirror);

      // Layout change invalidates the cache while still reading style once.
      el.style.fontSize = '20px';
      styleSpy.mockClear();
      act(() => latest!.pressEditingKey('up'));
      expect(el.selectionStart).toBe(11);
      expect(styleCallsFor()).toBe(1);
      const rebuiltMirror = document.querySelector<HTMLElement>(
        '[data-web-shell-caret-mirror]',
      );
      expect(rebuiltMirror).not.toBe(firstMirror);
      expect(rebuiltMirror?.style.fontSize).toBe('20px');
    } finally {
      styleSpy.mockRestore();
    }
  });

  it('re-measures post-focus layout when an unfocused textarea changes styles on focus', async () => {
    await mount();
    const el = textarea();
    typeText('aa\nbb\ncc\ndd\nee');
    el.style.width = '300px';
    el.style.paddingTop = '0px';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
    Object.defineProperty(el, 'clientWidth', {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(el, 'clientHeight', {
      configurable: true,
      value: 40,
    });
    el.scrollTop = 0;

    const rectSpy = vi
      .spyOn(Range.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: Range) {
        const lineHeight = Number.parseFloat(
          this.startContainer.parentElement?.style.lineHeight ?? '20',
        );
        const text = this.startContainer.textContent ?? '';
        const row = text.slice(0, this.startOffset).split('\n').length - 1;
        return { top: row * lineHeight } as DOMRect;
      });
    const onFocus = () => {
      el.style.fontSize = '24px';
      el.style.lineHeight = '32px';
    };
    el.addEventListener('focus', onFocus);
    const styleSpy = vi.spyOn(window, 'getComputedStyle');
    const styleCallsFor = () =>
      styleSpy.mock.calls.filter(([node]) => node === el).length;
    try {
      el.setSelectionRange(6, 6);
      el.blur();
      expect(document.activeElement).not.toBe(el);

      styleSpy.mockClear();
      act(() => latest!.pressEditingKey('down'));
      expect(el.selectionStart).toBe(9);
      // Pre-focus measurement + post-focus revealCaret measurement.
      expect(styleCallsFor()).toBe(2);
      const postFocusMirror = document.querySelector<HTMLElement>(
        '[data-web-shell-caret-mirror]',
      );
      expect(postFocusMirror?.style.fontSize).toBe('24px');
      expect(postFocusMirror?.style.lineHeight).toBe('32px');
      // Row 3 at 32px lineHeight: top 96, bottom 128, clientHeight 40 => 88.
      expect(el.scrollTop).toBe(88);

      // Subsequent press is already focused: drops to 1 read and reuses mirror.
      styleSpy.mockClear();
      act(() => latest!.pressEditingKey('down'));
      expect(el.selectionStart).toBe(12);
      expect(styleCallsFor()).toBe(1);
      expect(
        document.querySelector<HTMLElement>('[data-web-shell-caret-mirror]'),
      ).toBe(postFocusMirror);
    } finally {
      el.removeEventListener('focus', onFocus);
      styleSpy.mockRestore();
      rectSpy.mockRestore();
    }
  });

  it('reuses one layout read per already-focused press in a ShadowRoot mount', async () => {
    await mount({ shadowRoot: true });
    const el = textarea();
    typeText('abcdefgh\nijklmnop\nqrstuvwx');
    el.style.width = '300px';
    el.style.paddingTop = '0px';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
    Object.defineProperty(el, 'clientWidth', {
      configurable: true,
      value: 300,
    });
    el.focus();
    el.setSelectionRange(2, 2);
    // document.activeElement retargets to the host, so only the element's own
    // root can report that this textarea already holds focus.
    expect(document.activeElement).not.toBe(el);
    expect(harness!.shadow?.activeElement).toBe(el);

    const styleSpy = vi.spyOn(window, 'getComputedStyle');
    const styleCallsFor = () =>
      styleSpy.mock.calls.filter(([node]) => node === el).length;
    try {
      styleSpy.mockClear();
      act(() => latest!.pressEditingKey('down'));
      expect(el.selectionStart).toBe(11);
      expect(styleCallsFor()).toBe(1);
    } finally {
      styleSpy.mockRestore();
    }
  });
});
