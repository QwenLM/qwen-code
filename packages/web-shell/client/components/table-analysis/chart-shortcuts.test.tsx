// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import { flush, mockStore, renderApp } from '../../test/app-fixture';

it('leaves the conversation intact while a viewer dialog owns the keyboard', async () => {
  const { container } = renderApp();
  await flush();
  const panel = document.createElement('div');
  panel.dataset.slot = 'dialog-content';
  panel.dataset.state = 'open';
  container.append(panel);
  function shortcut(key: string) {
    const event = new KeyboardEvent('keydown', {
      key,
      ctrlKey: true,
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    act(() => {
      panel.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }
  expect(shortcut('l')).toBe(false);
  expect(shortcut('y')).toBe(false);
  expect(mockStore.reset).not.toHaveBeenCalled();
  panel.dataset.state = 'closed';
  panel.dataset.webShellAnalysisPanel = 'dock';
  expect(shortcut('l')).toBe(false);
  expect(shortcut('y')).toBe(false);
  expect(mockStore.reset).not.toHaveBeenCalled();
  delete panel.dataset.webShellAnalysisPanel;
  expect(shortcut('l')).toBe(true);
  expect(shortcut('y')).toBe(true);
  expect(mockStore.reset).toHaveBeenCalledOnce();
});

it('finds an open modal inside a shadow portal root', async () => {
  renderApp({ shadowDom: { portals: true } });
  await flush();
  const portalHost = document.querySelector<HTMLElement>(
    '[data-web-shell-shadow-host="portals"]',
  );
  const portalRoot = portalHost?.shadowRoot?.querySelector<HTMLElement>(
    '[data-web-shell-portal-root]',
  );
  expect(portalRoot).toBeTruthy();
  const panel = document.createElement('div');
  panel.dataset.slot = 'dialog-content';
  panel.dataset.state = 'open';
  portalRoot!.append(panel);
  function shortcut(key: string) {
    const event = new KeyboardEvent('keydown', {
      key,
      ctrlKey: true,
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    act(() => {
      panel.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }
  try {
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(shortcut('l')).toBe(false);
    expect(shortcut('y')).toBe(false);
    expect(mockStore.reset).not.toHaveBeenCalled();
    panel.dataset.state = 'closed';
    expect(shortcut('l')).toBe(true);
    expect(shortcut('y')).toBe(true);
    expect(mockStore.reset).toHaveBeenCalledOnce();
  } finally {
    panel.remove();
  }
});
