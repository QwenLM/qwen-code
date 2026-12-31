// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PreviewAddress, PreviewHistory } from './PreviewAddress';

const { writeClipboardTextMock } = vi.hoisted(() => ({
  writeClipboardTextMock: vi.fn(),
}));

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: writeClipboardTextMock,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  writeClipboardTextMock.mockReset();
});

async function mountAddress({
  entry = 'http://localhost:4000/',
  href = 'http://localhost:4000/',
  onOpen = vi.fn(),
}: {
  entry?: string;
  href?: string;
  onOpen?: (href: string) => void;
} = {}) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <PreviewAddress
          entry={entry}
          href={href}
          baseUrl="http://127.0.0.1:49152"
          onOpen={onOpen}
        />
      </I18nProvider>,
    );
  });
  return { input: container.querySelector('input')!, onOpen };
}

async function typeAddress(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('PreviewAddress', () => {
  it('expands loopback host shorthand on submit without admitting remote hosts', async () => {
    const onOpen = vi.fn();
    const { input } = await mountAddress({ entry: '', href: '', onOpen });
    for (const [address, expected] of [
      ['127.0.0.1:4000/app', 'http://127.0.0.1:4000/app'],
      ['localhost:4000/test?q=1#x', 'http://localhost:4000/test?q=1#x'],
    ] as const) {
      await typeAddress(input, address);
      expect(onOpen).not.toHaveBeenCalledWith(expected);
      await act(async () => {
        Array.from(container!.querySelectorAll('button'))
          .find((button) => button.textContent === 'Open')!
          .click();
      });
      expect(input.getAttribute('aria-invalid')).toBe('false');
      expect(onOpen).toHaveBeenLastCalledWith(expected);
    }
    const callsBefore = onOpen.mock.calls.length;
    for (const address of ['example.org:4000', 'localhost:49152']) {
      await typeAddress(input, address);
      await act(async () => {
        Array.from(container!.querySelectorAll('button'))
          .find((button) => button.textContent === 'Open')!
          .click();
      });
      expect(input.getAttribute('aria-invalid')).toBe('true');
    }
    expect(onOpen).toHaveBeenCalledTimes(callsBefore);
  });

  it('copies the tracked route, never the draft, and reports both outcomes in a pre-mounted status region', async () => {
    const href = 'http://localhost:4000/settings?tab=2#x';
    const { input } = await mountAddress({ href });
    const status = container!.querySelector('[role="status"]')!;
    expect(status).not.toBeNull();
    expect(status.textContent).toBe('');
    await typeAddress(input, 'localhost:5000');
    writeClipboardTextMock.mockResolvedValueOnce(undefined);
    const copy = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Copy preview address"]',
    )!;
    await act(async () => copy.click());
    expect(writeClipboardTextMock).toHaveBeenCalledWith(href);
    expect(status.textContent).toBe('Address copied');

    writeClipboardTextMock.mockRejectedValueOnce(new Error('denied'));
    await act(async () => copy.click());
    expect(status.textContent).toBe('Could not copy the address');
  });

  it('restarts the feedback timer for consecutive identical copy results', async () => {
    vi.useFakeTimers();
    const { input } = await mountAddress();
    expect(input.value).toBe('http://localhost:4000/');
    writeClipboardTextMock.mockResolvedValue(undefined);
    const copy = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Copy preview address"]',
    )!;
    const status = container!.querySelector('[role="status"]')!;
    await act(async () => {
      copy.click();
      await Promise.resolve();
    });
    expect(status.textContent).toBe('Address copied');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
      copy.click();
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(status.textContent).toBe('Address copied');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(status.textContent).toBe('');
  });

  it('mirrors history direction icons and enforces route bounds', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <PreviewHistory index={0} count={2} onGo={vi.fn()} />
        </I18nProvider>,
      );
    });
    const previous = container.querySelector<HTMLButtonElement>(
      '[aria-label="Reload previous preview address"]',
    )!;
    const next = container.querySelector<HTMLButtonElement>(
      '[aria-label="Reload next preview address"]',
    )!;
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    for (const icon of container.querySelectorAll('svg')) {
      expect(icon.getAttribute('class')).toContain('rtl:-scale-x-100');
    }
  });
});
