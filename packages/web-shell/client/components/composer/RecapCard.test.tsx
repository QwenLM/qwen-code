// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider, loadLanguage } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { AutoRecapHint } from './AutoRecapHint';
import { RecapCard } from './RecapCard';

vi.mock('../../utils/clipboard', () => ({ writeClipboardText: vi.fn() }));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function getToggle() {
  return container.querySelector<HTMLButtonElement>('[aria-expanded]')!;
}

it('keeps the original nullable interface and resets on replacement', () => {
  const render = (recap: string | null) =>
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutoRecapHint recap={recap} onDismiss={vi.fn()} />
        </I18nProvider>,
      );
    });
  render(null);
  expect(container.firstChild).toBeNull();
  render('First');
  expect(container.querySelector('[aria-label="Regenerate recap"]')).toBeNull();
  expect(container.querySelector('button [role="status"]')).toBeNull();
  const status = container.querySelector('[role="status"]')!;
  const firstToggle = getToggle();
  expect(firstToggle.getAttribute('aria-expanded')).toBe('false');
  expect(firstToggle.getAttribute('aria-labelledby')).toBe(status.id);
  expect(status.textContent).toBe('Recap: First');
  act(() => firstToggle.click());
  expect(firstToggle.getAttribute('aria-expanded')).toBe('true');
  render('Second');
  expect(getToggle()).toBe(firstToggle);
  expect(firstToggle.textContent).toContain('Second');
  expect(firstToggle.getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('[role="status"]')).toBe(status);
  expect(status.textContent).toBe('Recap: Second');
});

it('resets its own disclosure and copy feedback when recap changes without remounting', async () => {
  const render = (recap: string) =>
    act(() => {
      root.render(
        <I18nProvider language="en">
          <RecapCard recap={recap} onDismiss={vi.fn()} />
        </I18nProvider>,
      );
    });
  render('First');
  const toggle = getToggle();
  const body = toggle.querySelector<HTMLSpanElement>(
    'span[aria-hidden="true"]',
  )!;
  act(() => toggle.click());
  body.scrollTop = 100;
  vi.mocked(writeClipboardText).mockResolvedValueOnce(undefined);
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Copy"]')!
      .click(),
  );
  expect(
    container.querySelector('button[aria-label="Copied!"]'),
  ).not.toBeNull();
  render('Second');
  expect(getToggle()).toBe(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(body.scrollTop).toBe(0);
  expect(container.querySelector('button[aria-label="Copy"]')).not.toBeNull();
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    'Recap: Second',
  );
});

it('ignores an in-flight copy result after the recap is replaced', async () => {
  let finishCopy!: () => void;
  vi.mocked(writeClipboardText).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishCopy = resolve;
    }),
  );
  const render = (recap: string) =>
    act(() => {
      root.render(
        <I18nProvider language="en">
          <RecapCard recap={recap} onDismiss={vi.fn()} />
        </I18nProvider>,
      );
    });
  render('First');
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Copy"]')!
      .click(),
  );
  render('Second');
  await act(async () => finishCopy());
  expect(container.querySelector('button[aria-label="Copied!"]')).toBeNull();
  expect(container.querySelector('button[aria-label="Copy"]')).not.toBeNull();
});

it('ignores an in-flight copy failure after the recap is replaced', async () => {
  let failCopy!: (error: Error) => void;
  vi.mocked(writeClipboardText).mockReturnValueOnce(
    new Promise<void>((_, reject) => {
      failCopy = reject;
    }),
  );
  const render = (recap: string) =>
    act(() => {
      root.render(
        <I18nProvider language="en">
          <RecapCard recap={recap} onDismiss={vi.fn()} />
        </I18nProvider>,
      );
    });
  render('First');
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Copy"]')!
      .click(),
  );
  render('Second');
  await act(async () => failCopy(new Error('denied')));
  expect(
    container.querySelector('button[aria-label="Could not copy content"]'),
  ).toBeNull();
  expect(container.querySelector('button[aria-label="Copy"]')).not.toBeNull();
});

it('invalidates an in-flight copy when the recap returns to the same text', async () => {
  let finishCopy!: () => void;
  vi.mocked(writeClipboardText).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishCopy = resolve;
    }),
  );
  const render = (recap: string) =>
    act(() => {
      root.render(
        <I18nProvider language="en">
          <RecapCard recap={recap} onDismiss={vi.fn()} />
        </I18nProvider>,
      );
    });
  render('Same');
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Copy"]')!
      .click(),
  );
  render('Other');
  render('Same');
  await act(async () => finishCopy());
  expect(container.querySelector('button[aria-label="Copied!"]')).toBeNull();
  expect(container.querySelector('button[aria-label="Copy"]')).not.toBeNull();
});

it('copies the full text and supports retry without dispatching other actions', async () => {
  const recap = '<b>First</b>\nSecond\nThird';
  const onDismiss = vi.fn();
  const onRegenerate = vi.fn();
  act(() =>
    root.render(
      <I18nProvider language="en">
        <RecapCard
          recap={recap}
          onDismiss={onDismiss}
          onRegenerate={onRegenerate}
        />
      </I18nProvider>,
    ),
  );
  expect(container.querySelector('b')).toBeNull();
  const toggle = getToggle();
  act(() => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(container.querySelector('button [role="status"]')).toBeNull();
  const copy = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Copy"]',
  )!;
  vi.mocked(writeClipboardText)
    .mockRejectedValueOnce(new Error('denied'))
    .mockResolvedValueOnce(undefined);
  await act(async () => copy.click());
  expect(copy.title).toBe('Could not copy content');
  expect(copy.getAttribute('aria-label')).toBe('Could not copy content');
  expect(container.querySelectorAll('[role="status"]')[1]?.textContent).toBe(
    'Could not copy content',
  );
  await act(async () => copy.click());
  expect(copy.title).toBe('Copied!');
  expect(copy.getAttribute('aria-label')).toBe('Copied!');
  expect(container.querySelectorAll('[role="status"]')[1]?.textContent).toBe(
    'Copied!',
  );
  expect(vi.mocked(writeClipboardText).mock.calls).toEqual([[recap], [recap]]);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(onDismiss).not.toHaveBeenCalled();
  expect(onRegenerate).not.toHaveBeenCalled();
});

it('restarts the copy feedback window on repeated copies', async () => {
  vi.useFakeTimers();
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <RecapCard recap="Text" onDismiss={vi.fn()} />
        </I18nProvider>,
      ),
    );
    vi.mocked(writeClipboardText).mockResolvedValue(undefined);
    const copy = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy"], button[aria-label="Copied!"]',
      )!;
    await act(async () => copy().click());
    expect(copy().getAttribute('aria-label')).toBe('Copied!');
    act(() => {
      vi.advanceTimersByTime(1900);
    });
    await act(async () => copy().click());
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(
      container.querySelector('button[aria-label="Copied!"]'),
    ).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1800);
    });
    expect(container.querySelector('button[aria-label="Copy"]')).not.toBeNull();
  } finally {
    act(() => {
      vi.clearAllTimers();
    });
    vi.useRealTimers();
  }
});

it('caps the expanded body height with a two-line floor for small visual viewports', () => {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <RecapCard recap="Line" onDismiss={vi.fn()} onRegenerate={vi.fn()} />
      </I18nProvider>,
    ),
  );
  const toggle = getToggle();
  const body = toggle.querySelector<HTMLSpanElement>(
    'span[aria-hidden="true"]',
  )!;
  expect(body.className).toContain('[overflow-wrap:anywhere]');
  expect(body.className).not.toContain('max-h-[');
  expect(body.className).toContain('line-clamp-2');
  act(() => toggle.click());
  expect(body.className).not.toContain('line-clamp-2');
  expect(body.className).toContain(
    'max-h-[max(2lh,min(25dvh,12rem,calc(100dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)_-_14rem)))]',
  );
  expect(body.className).toContain(
    'overflow-y-auto overscroll-contain whitespace-pre-wrap',
  );
  expect(toggle.className).toContain('pointer-coarse:min-h-[44px]');
  for (const label of ['Copy', 'Regenerate recap', 'Dismiss recap']) {
    const className =
      container.querySelector<HTMLButtonElement>(
        `button[aria-label="${label}"]`,
      )?.className ?? '';
    expect(className).toContain('pointer-coarse:min-h-[44px]');
    expect(className).toContain('pointer-coarse:min-w-[44px]');
  }
});

it('scrolls the expanded body with keyboard keys', () => {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <RecapCard recap={'Line\n'.repeat(20)} onDismiss={vi.fn()} />
      </I18nProvider>,
    ),
  );
  const toggle = getToggle();
  const body = toggle.querySelector<HTMLSpanElement>(
    'span[aria-hidden="true"]',
  )!;
  const setHeights = (clientHeight: number, scrollHeight: number) => {
    Object.defineProperty(body, 'clientHeight', {
      value: clientHeight,
      configurable: true,
    });
    Object.defineProperty(body, 'scrollHeight', {
      value: scrollHeight,
      configurable: true,
    });
  };
  setHeights(40, 400);
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    act(() => toggle.dispatchEvent(event));
    return event;
  };
  expect(press('ArrowDown').defaultPrevented).toBe(false);
  expect(body.scrollTop).toBe(0);
  act(() => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  setHeights(40, 40);
  expect(press('ArrowDown').defaultPrevented).toBe(false);
  expect(body.scrollTop).toBe(0);
  setHeights(40, 400);
  expect(press('ArrowDown').defaultPrevented).toBe(true);
  expect(body.scrollTop).toBe(20);
  expect(press('PageDown').defaultPrevented).toBe(true);
  expect(body.scrollTop).toBe(40);
  expect(press('End').defaultPrevented).toBe(true);
  expect(body.scrollTop).toBe(360);
  expect(press('PageUp').defaultPrevented).toBe(true);
  expect(body.scrollTop).toBe(340);
  expect(press('Home').defaultPrevented).toBe(true);
  expect(body.scrollTop).toBe(0);
  expect(press('ArrowUp').defaultPrevented).toBe(true);
  expect(body.scrollTop).toBe(0);
  body.scrollTop = 350;
  expect(press('PageDown').defaultPrevented).toBe(true);
  expect(body.scrollTop).toBe(360);
  body.scrollTop = 100;
  expect(press('ArrowUp').defaultPrevented).toBe(true);
  expect(body.scrollTop).toBe(80);
  const modifiers: KeyboardEventInit[] = [
    { altKey: true },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
  ];
  for (const init of modifiers) {
    expect(press('PageDown', init).defaultPrevented).toBe(false);
    expect(body.scrollTop).toBe(80);
  }
  act(() => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(body.scrollTop).toBe(0);
});

it('disables regeneration without removing the control', () => {
  const onRegenerate = vi.fn();
  const render = (regenerateDisabled: boolean) =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <RecapCard
            recap="Text"
            onDismiss={vi.fn()}
            onRegenerate={onRegenerate}
            regenerateDisabled={regenerateDisabled}
          />
        </I18nProvider>,
      ),
    );
  render(true);
  const button = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Regenerate recap"]',
  )!;
  expect(button.getAttribute('aria-disabled')).toBe('true');
  act(() => button.click());
  expect(onRegenerate).not.toHaveBeenCalled();
  render(false);
  expect(container.querySelector('button[aria-label="Regenerate recap"]')).toBe(
    button,
  );
  expect(button.getAttribute('aria-disabled')).toBeNull();
  act(() => button.click());
  expect(onRegenerate).toHaveBeenCalledOnce();
});

it.each([
  ['en', 'Regenerate recap'],
  ['zh-CN', '重新生成回顾'],
  ['zh-TW', '重新產生回顧'],
  ['ru', 'Создать обзор заново'],
  ['ar', 'إعادة توليد ملخص الجلسة'],
] as const)('labels regeneration in %s', async (language, label) => {
  await loadLanguage(language);
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <RecapCard recap="..." onDismiss={vi.fn()} onRegenerate={vi.fn()} />
      </I18nProvider>,
    ),
  );
  expect(
    container.querySelector(`button[aria-label="${label}"]`),
  ).not.toBeNull();
});
