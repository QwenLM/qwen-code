// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { BrandProvider } from '../brandContext';
import { WebShellThemeId } from '../themeContext';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { SidebarFooter, type SidebarFooterProps } from './SidebarFooter';

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(props: Partial<SidebarFooterProps> = {}) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const resolved: SidebarFooterProps = {
    railLayout: false,
    collapsed: false,
    footerCompact: false,
    versionLabel: 'v1.2.3',
    showVersion: true,
    settingsVisible: true,
    onSettingsClick: () => {},
    themeControl: null,
    customItems: [],
    ...props,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <BrandProvider value={{}}>
          <SidebarFooter {...resolved} />
        </BrandProvider>
      </I18nProvider>,
    );
  });
  return host!;
}

function click(element: Element) {
  act(() => {
    (element as HTMLElement).click();
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
});

describe('SidebarFooter', () => {
  it('shows the version with the brand-qualified tooltip', () => {
    mount();
    const footer = host!.querySelector('[data-web-shell-sidebar-footer]')!;
    const version = footer.querySelector(`.${styles.version}`)!;
    expect(version.textContent).toBe('v1.2.3');
    expect(version.getAttribute('title')).toBe('Qwen Code v1.2.3');
  });

  it('hides the version while collapsed in the plain layout but not in rail', () => {
    mount({ collapsed: true });
    expect(host!.querySelector(`.${styles.version}`)).toBeNull();
    act(() => root!.unmount());
    host!.remove();
    mount({ collapsed: true, railLayout: true });
    expect(host!.querySelector(`.${styles.version}`)).not.toBeNull();
  });

  it('drops the settings label when compact or collapsed, keeping the button', () => {
    mount({ footerCompact: true });
    const settings = host!.querySelector(`.${styles.footerButton}`)!;
    expect(settings.getAttribute('aria-label')).toBe('Settings');
    expect(settings.querySelector(`.${styles.footerButtonLabel}`)).toBeNull();
    act(() => root!.unmount());
    host!.remove();
    mount();
    expect(
      host!.querySelector(`.${styles.footerButtonLabel}`)!.textContent,
    ).toBe('Settings');
  });

  it('flips the theme through the controlled callback', () => {
    const onThemeChange = vi.fn();
    mount({
      themeControl: { theme: WebShellThemeId.Dark, onThemeChange },
    });
    const toggle = host!.querySelector(`.${styles.footerActions} button`)!;
    expect(toggle.getAttribute('aria-label')).toBe('Switch to light theme');
    click(toggle);
    expect(onThemeChange).toHaveBeenCalledExactlyOnceWith(
      WebShellThemeId.Light,
    );
  });

  it('renders host custom items with resolved activity and disables them on request', () => {
    const onClick = vi.fn();
    mount({
      customItems: [
        {
          id: 'docs',
          label: 'Docs',
          icon: <i />,
          active: true,
          onClick,
        },
        {
          id: 'status',
          label: 'Status',
          icon: <i />,
          active: false,
          disabled: true,
          onClick,
        },
      ],
    });
    const docs = host!.querySelector(
      '[data-web-shell-sidebar-custom-item="docs"]',
    )!;
    expect(docs.getAttribute('aria-current')).toBe('page');
    click(docs);
    expect(onClick).toHaveBeenCalledTimes(1);
    const status = host!.querySelector(
      '[data-web-shell-sidebar-custom-item="status"]',
    ) as HTMLButtonElement;
    expect(status.disabled).toBe(true);
    expect(status.hasAttribute('aria-current')).toBe(false);
  });

  it('keeps the collapse control out of the rail footer and slots in host content', () => {
    mount({
      railLayout: true,
      collapseControl: <button data-testid="collapse" />,
      updateSlot: <div data-testid="update-slot" />,
      localFilesSlot: <div data-testid="local-files-slot" />,
      desktopRelaySlot: <div data-testid="desktop-relay-slot" />,
      primaryExtra: <div data-testid="primary-extra" />,
    });
    expect(host!.querySelector('[data-testid="collapse"]')).toBeNull();
    expect(host!.querySelector('[data-testid="update-slot"]')).not.toBeNull();
    expect(
      host!.querySelector('[data-testid="local-files-slot"]'),
    ).not.toBeNull();
    expect(
      host!.querySelector('[data-testid="desktop-relay-slot"]'),
    ).not.toBeNull();
    // Host primary content is plain-layout only.
    expect(host!.querySelector('[data-testid="primary-extra"]')).toBeNull();
    act(() => root!.unmount());
    host!.remove();
    mount({
      collapseControl: <button data-testid="collapse" />,
      primaryExtra: <div data-testid="primary-extra" />,
    });
    expect(host!.querySelector('[data-testid="collapse"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="primary-extra"]')).not.toBeNull();
  });

  it('marks the compact footer only in the plain layout', () => {
    mount({ footerCompact: true });
    expect(
      host!
        .querySelector('[data-web-shell-sidebar-footer]')!
        .classList.contains(styles.footerCompact),
    ).toBe(true);
    act(() => root!.unmount());
    host!.remove();
    mount({ footerCompact: true, railLayout: true });
    expect(
      host!
        .querySelector('[data-web-shell-sidebar-footer]')!
        .classList.contains(styles.footerCompact),
    ).toBe(false);
  });

  it('orders rail More sections as settings, views, bridge, appearance, extra, then bottom meta', () => {
    mount({
      railLayout: true,
      settingsActive: true,
      themeControl: { theme: WebShellThemeId.Dark, onThemeChange: vi.fn() },
      appearanceActions: <div data-testid="font-scale" />,
      actions: <button type="button" data-testid="overview" />,
      localFilesSlot: <div data-testid="local-files-slot" />,
      moreExtra: <div data-testid="more-extra-slot" />,
      updateSlot: <div data-testid="update-slot" />,
    });
    const footer = host!.querySelector('[data-web-shell-sidebar-footer]')!;
    const sections = Array.from(
      footer.querySelectorAll('[data-web-shell-more-section]'),
    ).map((el) => el.getAttribute('data-web-shell-more-section'));
    expect(sections).toEqual([
      'settings',
      'views',
      'bridge',
      'appearance',
      'extra',
      'meta',
    ]);
    const settingsBtn = footer.querySelector(
      '[data-web-shell-more-section="settings"] [data-web-shell-rail-settings]',
    )!;
    expect(settingsBtn.getAttribute('aria-current')).toBe('page');
    expect(
      footer.querySelector(
        '[data-web-shell-more-section="extra"] [data-testid="more-extra-slot"]',
      ),
    ).not.toBeNull();
    const appearance = footer.querySelector(
      '[data-web-shell-more-section="appearance"]',
    )!;
    expect(
      appearance.querySelector('button[aria-label="Switch to light theme"]'),
    ).not.toBeNull();
    expect(
      appearance.querySelector('[data-testid="font-scale"]'),
    ).not.toBeNull();
    const meta = footer.querySelector('[data-web-shell-more-section="meta"]')!;
    expect(meta.querySelector(`.${styles.version}`)?.textContent).toBe(
      'v1.2.3',
    );
    expect(meta.querySelector('[data-testid="update-slot"]')).not.toBeNull();
  });
});
