// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShellModeChip } from './ShellModeChip';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});
function renderChip(disabled = false) {
  const onExit = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(createElement(ShellModeChip, { disabled, onExit })));
  const button = container.querySelector(
    '[data-web-shell-shell-mode-exit]',
  ) as HTMLButtonElement;
  return { button, onExit };
}
function press(button: HTMLButtonElement, key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    button.dispatchEvent(event);
  });
  return event;
}
describe('ShellModeChip behavior', () => {
  it('exits exactly once on Escape', () => {
    const { button, onExit } = renderChip();
    press(button, 'Enter');
    expect(onExit).not.toHaveBeenCalled();
    press(button, 'Escape');
    expect(onExit).toHaveBeenCalledTimes(1);
  });
  it('stays focusable via aria-disabled and ignores Escape and clicks when disabled', () => {
    const { button, onExit } = renderChip(true);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    const escape = press(button, 'Escape');
    expect(escape.defaultPrevented).toBe(true);
    expect(button.isConnected).toBe(true);
    act(() => button.click());
    expect(onExit).not.toHaveBeenCalled();
  });
});
