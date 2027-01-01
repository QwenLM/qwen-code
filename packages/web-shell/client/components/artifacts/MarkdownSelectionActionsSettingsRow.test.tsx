// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { MarkdownSelectionActionsSettingsRow } from './MarkdownSelectionActionsSettingsRow';
import {
  MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY,
  refreshMarkdownSelectionActionsFromStorage,
  setMarkdownSelectionActions,
} from './markdown-selection-actions-store';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  window.localStorage.clear();
  refreshMarkdownSelectionActionsFromStorage();
});

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('MarkdownSelectionActionsSettingsRow', () => {
  it('supports adding, reordering, removing, and resetting quick-action templates', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <MarkdownSelectionActionsSettingsRow />
        </I18nProvider>,
      );
    });

    // Starts with localized defaults and no Reset button until customized.
    expect(container.textContent).toContain('Remove this');
    expect(container.textContent).toContain('Go deeper');
    expect(container.textContent).toContain('Rephrase');
    expect(container.textContent).not.toContain('Reset to defaults');

    // Add a custom action.
    const labelInput = container.querySelector(
      'input[aria-label*="Button label"]',
    ) as HTMLInputElement;
    const prefixInput = container.querySelector(
      'input[aria-label*="Prompt prefix"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(labelInput, 'Simplify');
      setInputValue(prefixInput, 'Simplify this: ');
    });
    await act(async () => {
      container!
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });

    expect(container.textContent).toContain('Simplify');
    expect(container.textContent).toContain('Simplify this: ');
    expect(container.textContent).toContain('Reset to defaults');
    const storedAfterAdd = JSON.parse(
      window.localStorage.getItem(MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY)!,
    ) as Array<{ label: string; prefix: string }>;
    expect(storedAfterAdd.map((item) => item.label)).toEqual([
      'Remove this',
      'Go deeper',
      'Rephrase',
      'Simplify',
    ]);

    // Move the new action up once.
    const moveUpButtons = [
      ...container.querySelectorAll('button[aria-label="Move up"]'),
    ] as HTMLButtonElement[];
    await act(async () => {
      moveUpButtons[3]!.click();
    });
    const storedAfterMove = JSON.parse(
      window.localStorage.getItem(MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY)!,
    ) as Array<{ label: string }>;
    expect(storedAfterMove.map((item) => item.label)).toEqual([
      'Remove this',
      'Go deeper',
      'Simplify',
      'Rephrase',
    ]);

    // Remove the first action.
    const removeButtons = [
      ...container.querySelectorAll('button[aria-label="Remove action"]'),
    ] as HTMLButtonElement[];
    await act(async () => {
      removeButtons[0]!.click();
    });
    expect(container.textContent).not.toContain('Remove this');

    // Reset back to defaults.
    const resetBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Reset to defaults'),
    )!;
    await act(async () => {
      resetBtn.click();
    });
    expect(
      window.localStorage.getItem(MARKDOWN_SELECTION_ACTIONS_STORAGE_KEY),
    ).toBeNull();
    expect(container.textContent).toContain('Remove this');
    expect(container.textContent).not.toContain('Simplify');
  });

  it('shows an empty-state message when all quick actions are removed', async () => {
    setMarkdownSelectionActions([]);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <MarkdownSelectionActionsSettingsRow />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain(
      'No quick actions configured. Selection input remains available.',
    );
  });
});
