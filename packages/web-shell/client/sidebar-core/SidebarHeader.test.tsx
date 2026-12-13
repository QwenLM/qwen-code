// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { BrandProvider, type WebShellBrand } from '../brandContext';
import { WebShellThemeId } from '../themeContext';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { SidebarHeader, type SidebarHeaderProps } from './SidebarHeader';

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(
  props: Partial<SidebarHeaderProps> = {},
  brand: WebShellBrand = {},
) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const resolved: SidebarHeaderProps = {
    theme: WebShellThemeId.Dark,
    showBrandName: true,
    ...props,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <BrandProvider value={brand}>
          <SidebarHeader {...resolved} />
        </BrandProvider>
      </I18nProvider>,
    );
  });
  return host!;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
});

describe('SidebarHeader', () => {
  it('renders the built-in brand mark and name by default', () => {
    mount();
    const row = host!.querySelector(`.${styles.topRow}`)!;
    expect(row.querySelector('[data-testid="qwen-brand-mark"]')).not.toBeNull();
    expect(row.querySelector(`.${styles.brandName}`)!.textContent).toBe(
      'Qwen Code',
    );
    expect(row.querySelector(`.${styles.topRowActions}`)).not.toBeNull();
  });

  it('hides the brand name when the host collapses it', () => {
    mount({ showBrandName: false });
    expect(host!.querySelector(`.${styles.brandName}`)).toBeNull();
    expect(
      host!.querySelector('[data-testid="qwen-brand-mark"]'),
    ).not.toBeNull();
  });

  it('prefers a host logo node, then a data URI, then the built-in mark', () => {
    mount({}, { logo: <i data-testid="host-logo" /> });
    expect(host!.querySelector('[data-testid="host-logo"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="qwen-brand-mark"]')).toBeNull();
    act(() => root!.unmount());
    host!.remove();
    mount({}, { logoDataUri: 'data:image/svg+xml,<svg xmlns="x"/>' });
    const img = host!.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('data:image/svg+xml,<svg xmlns="x"/>');
  });

  it('falls back to the built-in mark when the logo data URI fails to decode', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mount({}, { logoDataUri: 'data:image/svg+xml,broken' });
      const img = host!.querySelector('img')!;
      act(() => {
        img.dispatchEvent(new Event('error'));
      });
      expect(host!.querySelector('img')).toBeNull();
      expect(
        host!.querySelector('[data-testid="qwen-brand-mark"]'),
      ).not.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('lets a host replace the row content and append actions', () => {
    mount({
      brandingRender: () => <div data-testid="host-brand" />,
      actions: <button data-testid="host-action" />,
    });
    expect(host!.querySelector('[data-testid="host-brand"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="qwen-brand-mark"]')).toBeNull();
    expect(
      host!.querySelector(
        `.${styles.topRowActions} [data-testid="host-action"]`,
      ),
    ).not.toBeNull();
  });
});
