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
    expect(dock.querySelector('[data-web-shell-rail-settings]')).toBeNull();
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

  it('keeps the disconnect warning when the host replaces the More icon', () => {
    const trigger = mount({
      railFooterSlot: <span>AC</span>,
      disconnected: true,
      showStatusRing: false,
    }).querySelector('[data-web-shell-rail-more-trigger]')!;
    expect(trigger.getAttribute('aria-description')).toBe('Disconnected');
    expect(trigger.querySelector('[data-level="critical"]')).not.toBeNull();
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
