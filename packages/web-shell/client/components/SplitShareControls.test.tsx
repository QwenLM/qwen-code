// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { writeClipboardTextMock, getDaemonTokenMock } = vi.hoisted(() => ({
  writeClipboardTextMock: vi.fn<(_text: string) => Promise<void>>(),
  getDaemonTokenMock: vi.fn<() => string | undefined>(),
}));

vi.mock('../utils/clipboard', () => ({
  writeClipboardText: writeClipboardTextMock,
}));

vi.mock('../config/daemon', () => ({
  getDaemonToken: getDaemonTokenMock,
}));

import { SplitShareControls } from './SplitShareControls';

describe('SplitShareControls', () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalUrl = window.location.href;

  beforeEach(() => {
    writeClipboardTextMock.mockReset();
    writeClipboardTextMock.mockResolvedValue(undefined);
    getDaemonTokenMock.mockReset();
    getDaemonTokenMock.mockReturnValue('super-secret-daemon-token');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    window.history.replaceState(
      {},
      '',
      '/session/s1?daemon=http%3A%2F%2F127.0.0.1%3A4170&token=query-secret#token=hash-secret',
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    act(() => root.unmount());
    container.remove();
    window.history.replaceState({}, '', originalUrl);
  });

  it('copies a shareable split URL without ever leaking bearer tokens', async () => {
    vi.useFakeTimers();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitShareControls paneIds={['s1', 's2']} />
        </I18nProvider>,
      );
    });

    const copyBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-copy-link"]',
    )!;
    expect(copyBtn.disabled).toBe(false);

    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });

    expect(writeClipboardTextMock).toHaveBeenCalledOnce();
    const copiedUrl = writeClipboardTextMock.mock.calls[0]![0];
    expect(copiedUrl).toContain('split=s1%2Cs2');
    expect(copiedUrl).toContain('daemon=http%3A%2F%2F127.0.0.1%3A4170');
    expect(copiedUrl).not.toContain('super-secret-daemon-token');
    expect(copiedUrl).not.toContain('query-secret');
    expect(copiedUrl).not.toContain('hash-secret');
    expect(copiedUrl).not.toMatch(/token=/i);
    expect(copyBtn.getAttribute('aria-label')).toBe('Split link copied');
    // The confirmation live region is a separate, always-mounted status node so
    // screen readers announce the copy; it must clear again after the reset window.
    const shareStatus = container.querySelector<HTMLElement>(
      '[data-testid="split-share-status"]',
    )!;
    expect(shareStatus.getAttribute('role')).toBe('status');
    expect(shareStatus.textContent).toBe('Split link copied');

    act(() => {
      vi.advanceTimersByTime(2100);
    });
    expect(copyBtn.getAttribute('aria-label')).toBe('Copy split link');
    expect(shareStatus.textContent).toBe('');
  });

  it('reports clipboard write failures through onError', async () => {
    const failure = new Error('clipboard denied');
    writeClipboardTextMock.mockRejectedValueOnce(failure);
    const onError = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitShareControls paneIds={['s1', 's2']} onError={onError} />
        </I18nProvider>,
      );
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-copy-link"]')!
        .click();
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(failure, 'Failed to copy split link');
  });

  it('opens a new tab with the controlled fragment token and noopener,noreferrer', () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitShareControls paneIds={['s1', 's2']} />
        </I18nProvider>,
      );
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-open-new-tab"]')!
        .click();
    });

    expect(openSpy).toHaveBeenCalledOnce();
    const [url, target, features] = openSpy.mock.calls[0]!;
    expect(String(url)).toContain('split=s1%2Cs2');
    expect(String(url)).toContain('#token=super-secret-daemon-token');
    const opened = new URL(String(url));
    expect(
      [...opened.searchParams.keys()].filter(
        (key) => key.toLowerCase() === 'token',
      ),
    ).toEqual([]);
    expect(String(url)).not.toContain('query-secret');
    expect(target).toBe('_blank');
    expect(features).toBe('noopener,noreferrer');
  });

  it('disables both actions when no panes are open', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitShareControls paneIds={[]} />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-copy-link"]',
      )!.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-open-new-tab"]',
      )!.disabled,
    ).toBe(true);
  });
});
