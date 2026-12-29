// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupReact, mountReact } from '../test/reactHarness';
import { useMobileEditingFocus } from './use-mobile-editing-focus';

afterEach(() => {
  cleanupReact();
  vi.restoreAllMocks();
});

function Harness() {
  const { keysFocused, keysProps, actionsProps } = useMobileEditingFocus();
  return (
    <div data-testid="actions" {...actionsProps}>
      <div
        data-testid="keys"
        data-keys-focused={String(keysFocused)}
        {...keysProps}
      >
        <button type="button" data-testid="first" />
        <button type="button" data-testid="second" />
      </div>
    </div>
  );
}

function node(container: HTMLElement, testId: string): HTMLElement {
  return container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
}

// React reads the native `relatedTarget` off focusout, so drive the real event.
function emit(
  target: HTMLElement,
  type: 'focusin' | 'focusout',
  relatedTarget: HTMLElement | null = null,
) {
  act(() => {
    target.dispatchEvent(
      new FocusEvent(type, { bubbles: true, relatedTarget }),
    );
  });
}

describe('useMobileEditingFocus', () => {
  it('keeps the keys row focused while focus moves between its own buttons', () => {
    const container = mountReact(<Harness />);
    const keys = node(container, 'keys');
    const first = node(container, 'first');
    const second = node(container, 'second');

    emit(first, 'focusin');
    expect(keys.dataset.keysFocused).toBe('true');

    emit(first, 'focusout', second);
    expect(keys.dataset.keysFocused).toBe('true');

    emit(first, 'focusout', node(container, 'actions'));
    expect(keys.dataset.keysFocused).toBe('false');

    emit(first, 'focusout', null);
    expect(keys.dataset.keysFocused).toBe('false');
  });

  it('publishes the actions row focus-visible snapshot and clears it when focus leaves', () => {
    const matches = vi
      .spyOn(Element.prototype, 'matches')
      .mockImplementation((selector) => selector === ':focus-visible');
    const container = mountReact(<Harness />);
    const actions = node(container, 'actions');
    const first = node(container, 'first');

    emit(first, 'focusin');
    expect(matches).toHaveBeenCalledWith(':focus-visible');
    expect(actions.getAttribute('data-focus-visible')).toBe('true');

    emit(first, 'focusout', node(container, 'second'));
    expect(actions.getAttribute('data-focus-visible')).toBe('true');

    emit(first, 'focusout', null);
    expect(actions.hasAttribute('data-focus-visible')).toBe(false);
  });

  it('falls back to not focus-visible when the engine rejects the selector', () => {
    vi.spyOn(Element.prototype, 'matches').mockImplementation(() => {
      throw new Error('unsupported selector');
    });
    const container = mountReact(<Harness />);
    emit(node(container, 'first'), 'focusin');
    expect(node(container, 'actions').hasAttribute('data-focus-visible')).toBe(
      false,
    );
  });
});
