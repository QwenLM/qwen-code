// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AutofixPrSelectionCheckbox } from './AutofixPrSelectionCheckbox';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function render(node: ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

describe('AutofixPrSelectionCheckbox', () => {
  it('reflects checked and indeterminate state and calls onToggle', () => {
    const onToggle = vi.fn();
    const el = render(
      <AutofixPrSelectionCheckbox
        checked
        indeterminate
        ariaLabel="Select all"
        testId="select"
        onToggle={onToggle}
      >
        Select all
      </AutofixPrSelectionCheckbox>,
    );
    const input = el.querySelector<HTMLInputElement>(
      '[data-testid="select-input"]',
    )!;
    expect(input.checked).toBe(true);
    expect(input.indeterminate).toBe(true);
    expect(input.getAttribute('aria-label')).toBe('Select all');
    expect(el.textContent).toContain('Select all');

    act(() => input.click());
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('blocks toggles while disabled', () => {
    const onToggle = vi.fn();
    const el = render(
      <AutofixPrSelectionCheckbox
        checked={false}
        disabled
        ariaLabel="Select PR"
        testId="row"
        onToggle={onToggle}
      />,
    );
    const input = el.querySelector<HTMLInputElement>(
      '[data-testid="row-input"]',
    )!;
    expect(input.disabled).toBe(true);
    act(() => input.click());
    expect(onToggle).not.toHaveBeenCalled();
  });
});
