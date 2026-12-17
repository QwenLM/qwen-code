// @vitest-environment jsdom
import { flush, renderApp } from './test/app-fixture';
import { expect, it } from 'vitest';
import styles from './App.module.css';

it.each([false, true])(
  'keeps classic light scoped to the shell and its portal (shadowDom=%s)',
  async (shadowDom) => {
    const { container, rerender } = renderApp({ theme: 'light', shadowDom });
    await flush();
    const root = container.querySelector('[data-web-shell-root]')!;
    const portalScope = shadowDom
      ? document.querySelector('[data-web-shell-shadow-host="portals"]')!
          .shadowRoot!
      : document;
    const portal = portalScope.querySelector('[data-web-shell-portal-root]')!;
    for (const [theme, lightThemeVariant, classic] of [
      ['light', undefined, false],
      ['light', 'classic', true],
      ['dark', 'classic', false],
      ['light', 'classic', true],
      ['light', 'default', false],
    ] as const) {
      rerender({ theme, lightThemeVariant, shadowDom });
      for (const element of [root, portal]) {
        expect(element.isConnected).toBe(true);
        expect(element.classList.contains(styles.classicLight)).toBe(classic);
        expect(element.classList.contains('dark')).toBe(theme === 'dark');
      }
    }
  },
);
