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
  const toggle = () =>
    container.querySelector<HTMLButtonElement>('[aria-expanded]')!;
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  act(() => toggle().click());
  expect(toggle().getAttribute('aria-expanded')).toBe('true');
  render('Second');
  expect(toggle().textContent).toContain('Second');
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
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
  const copy = container.querySelector<HTMLButtonElement>(
    '[aria-label="Copy"]',
  )!;
  vi.mocked(writeClipboardText)
    .mockRejectedValueOnce(new Error('denied'))
    .mockResolvedValueOnce(undefined);
  await act(async () => copy.click());
  expect(copy.title).toBe('Could not copy content');
  await act(async () => copy.click());
  expect(copy.title).toBe('Copied!');
  expect(vi.mocked(writeClipboardText).mock.calls).toEqual([[recap], [recap]]);
  expect(container.querySelector('[aria-expanded="false"]')).not.toBeNull();
  expect(onDismiss).not.toHaveBeenCalled();
  expect(onRegenerate).not.toHaveBeenCalled();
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
