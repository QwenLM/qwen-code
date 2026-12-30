// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { BrandProvider } from '../brandContext';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { installSidebarDomShims } from '../test/sidebarHarness';
import {
  SidebarUnifiedFooter,
  type SidebarUnifiedFooterProps,
} from './SidebarUnifiedFooter';

installSidebarDomShims();

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(props: Partial<SidebarUnifiedFooterProps> = {}) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const resolved: SidebarUnifiedFooterProps = {
    moreVisible: true,
    moreOpen: false,
    onMoreOpenChange: vi.fn(),
    theme: 'dark',
    ...props,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <BrandProvider value={{}}>
          <SidebarUnifiedFooter {...resolved} />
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

describe('SidebarUnifiedFooter', () => {
  it('renders waterline, above slot, default brand trigger, and optional actions', () => {
    mount({
      above: <div data-testid="above-slot" />,
      expanded: {
        versionLabel: 'v0.14.2',
        waterline: <div data-testid="waterline" />,
        actions: <button type="button" data-testid="action-slot" />,
      },
      statusLevel: 'warning',
    });
    const dock = host!.querySelector('[data-web-shell-unified-footer]')!;
    expect(dock.querySelector('[data-testid="waterline"]')).not.toBeNull();
    expect(dock.querySelector('[data-testid="above-slot"]')).not.toBeNull();
    expect(dock.querySelector('[data-testid="action-slot"]')).not.toBeNull();
    expect(dock.textContent).toContain('Qwen Code');
    expect(dock.textContent).toContain('v0.14.2');
    expect(dock.querySelector('[data-level="warning"]')).not.toBeNull();
    expect(dock.querySelector('button[aria-label="Settings"]')).toBeNull();
  });

  it('hides an empty above slot and empty waterline', () => {
    const empty = mount({
      moreVisible: false,
      above: [],
      expanded: { waterline: <></> },
    });
    expect(empty.querySelector('[data-web-shell-unified-footer]')).toBeNull();
  });

  it('renders a custom expanded primary without a More trigger', () => {
    mount({
      moreVisible: false,
      expanded: {
        primary: <span data-testid="primary-slot">Account</span>,
      },
      settings: (
        <button type="button" data-testid="settings-placeholder">
          Settings
        </button>
      ),
    });
    expect(
      host!.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
    const primary = host!.querySelector('[data-testid="primary-slot"]')!;
    expect(primary.closest(`.${styles.unifiedPrimaryTrigger}`)).not.toBeNull();
    expect(primary.closest(`.${styles.unifiedPrimaryStatic}`)).not.toBeNull();
    expect(
      host!.querySelector('[data-testid="settings-placeholder"]'),
    ).not.toBeNull();
  });

  it('keeps the default dock brand, version and status without a More trigger', () => {
    mount({
      moreVisible: false,
      statusLevel: 'warning',
      expanded: { versionLabel: 'v0.14.2' },
      settings: (
        <button type="button" data-testid="settings-placeholder">
          Settings
        </button>
      ),
    });
    expect(
      host!.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
    expect(host!.textContent).toContain('Qwen Code');
    expect(host!.textContent).toContain('v0.14.2');
    expect(host!.querySelector('[data-level="warning"]')).not.toBeNull();
  });

  it('keeps a custom collapsed rail footer slot without a More trigger', () => {
    mount({
      moreVisible: false,
      railFooterSlot: <span data-testid="rail-footer-slot">AC</span>,
    });
    expect(
      host!.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
    const slot = host!.querySelector('[data-testid="rail-footer-slot"]')!;
    expect(slot.closest(`.${styles.railBrandButton}`)).not.toBeNull();
  });

  it('shows a critical ring on a static collapsed footer while disconnected', () => {
    mount({
      moreVisible: false,
      disconnected: true,
      statusLevel: 'normal',
      railFooterSlot: <span data-testid="rail-footer-slot">AC</span>,
    });
    const ring = host!.querySelector('[data-web-shell-status-ring]')!;
    expect(ring.getAttribute('data-level')).toBe('critical');
    expect(host!.textContent).toContain('Disconnected');
    expect(
      host!.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
  });

  it('exposes disconnected status in an expanded static dock without settings', () => {
    mount({
      moreVisible: false,
      disconnected: true,
      statusLevel: 'normal',
      expanded: { versionLabel: 'v0.14.2' },
    });
    const staticLabel = host!.querySelector(`.${styles.unifiedPrimaryStatic}`)!;
    expect(staticLabel.querySelector('.sr-only')?.textContent).toBe(
      'Disconnected',
    );
    expect(staticLabel.querySelector('[data-level="critical"]')).not.toBeNull();
    expect(
      host!.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
  });

  it('shows disconnected status on an expanded dock and custom rail trigger', () => {
    mount({
      moreVisible: true,
      disconnected: true,
      statusLevel: 'normal',
      expanded: { versionLabel: 'v0.14.2' },
    });
    const expandedTrigger = host!.querySelector(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(expandedTrigger.getAttribute('aria-description')).toBe(
      'Disconnected',
    );
    expect(
      expandedTrigger.querySelector('[data-level="critical"]'),
    ).not.toBeNull();

    act(() => root!.unmount());
    host!.remove();
    mount({
      moreVisible: true,
      disconnected: true,
      statusLevel: 'normal',
      railFooterSlot: <span data-testid="rail-footer-slot">AC</span>,
    });
    const railTrigger = host!.querySelector(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(railTrigger.getAttribute('aria-description')).toBe('Disconnected');
    expect(railTrigger.querySelector('[data-level="critical"]')).not.toBeNull();
  });

  it('keeps the status indicator and More hint with a custom collapsed mark', () => {
    const trigger = mount({
      railFooterSlot: <span>AC</span>,
      statusLevel: 'warning',
    }).querySelector('[data-web-shell-rail-more-trigger]')!;
    expect(trigger.textContent).toBe('AC');
    expect(trigger.getAttribute('title')).toBe('More');
    expect(trigger.querySelector('[data-level="warning"]')).not.toBeNull();
  });

  it('replaces the default trigger body with the primary slot and opens popover content', () => {
    const onMoreOpenChange = vi.fn();
    mount({
      expanded: { primary: <span data-testid="primary-slot">Account</span> },
      moreOpen: true,
      onMoreOpenChange,
      overflowNav: <div data-testid="overflow-nav" />,
      moreContent: <div data-testid="more-content" />,
    });
    const trigger = host!.querySelector('[data-web-shell-rail-more-trigger]')!;
    expect(
      trigger.querySelector('[data-testid="primary-slot"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="overflow-nav"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="more-content"]'),
    ).not.toBeNull();
    act(() => {
      (trigger as HTMLElement).click();
    });
    expect(onMoreOpenChange).toHaveBeenCalled();
  });
});
