// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { flush, renderApp } from './test/app-fixture';

describe('web preview drawer Escape ordering', () => {
  it('clears an address draft before dismissing the floating drawer', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    const { container } = renderApp({
      rightPanel: { items: ['webPreview'] },
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="right-panel-open-web-preview"]',
        )
        ?.click();
    });
    await flush();

    const address = document.querySelector<HTMLInputElement>(
      '[data-web-shell-web-preview] input',
    )!;
    expect(address).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'localhost:5000');
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(address.dataset.webPreviewDraft).toBe('true');
    const draftEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      address.dispatchEvent(draftEscape);
      await Promise.resolve();
    });
    await flush();
    expect(draftEscape.defaultPrevented).toBe(true);
    expect(address.value).toBe('');
    expect(address.dataset.webPreviewDraft).toBe('false');
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-web-shell-web-preview]'),
    ).not.toBeNull();

    await act(async () => {
      address.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
  });
});
