// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { Spinner } from './spinner';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(ui: ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(ui));
  return container;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('Spinner i18n', () => {
  it('labels the spinner in Chinese inside the provider', () => {
    const view = render(
      <I18nProvider language="zh-CN">
        <Spinner />
      </I18nProvider>,
    );
    expect(
      view.querySelector('[data-slot="spinner"]')?.getAttribute('aria-label'),
    ).toBe('加载中...');
  });

  it('keeps the English label', () => {
    const view = render(
      <I18nProvider language="en">
        <Spinner />
      </I18nProvider>,
    );
    expect(
      view.querySelector('[data-slot="spinner"]')?.getAttribute('aria-label'),
    ).toBe('Loading');
  });

  it('keeps English outside the provider (StandaloneAuth)', () => {
    const view = render(<Spinner />);
    expect(
      view.querySelector('[data-slot="spinner"]')?.getAttribute('aria-label'),
    ).toBe('Loading');
  });

  it('uses the same English name inside and outside the provider', () => {
    const inside = render(
      <I18nProvider language="en">
        <Spinner />
      </I18nProvider>,
    );
    const insideLabel = inside
      .querySelector('[data-slot="spinner"]')
      ?.getAttribute('aria-label');
    const outside = render(<Spinner />);
    const outsideLabel = outside
      .querySelector('[data-slot="spinner"]')
      ?.getAttribute('aria-label');
    expect(insideLabel).toBe(outsideLabel);
  });
});
