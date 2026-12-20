// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CARE_MODE_STORAGE_KEY, writeCareMode } from '../care-mode/care-mode';
import type { ManagedAgentProvider } from '../components/managed/managed-agent-provider';
import { StandaloneContext } from '../config/standalone';
import {
  FONT_SCALE_STORAGE_KEY,
  readStoredFontScalePreference,
} from './font-scale';

vi.mock('../components/managed/ManagedSessionsPage', () => ({
  ManagedSessionsPage: ({
    renderNavigation,
  }: {
    renderNavigation?: (navigation: ReactNode) => ReactNode;
  }) => (
    <div>
      managed-page
      {renderNavigation ? renderNavigation(<nav>host nav</nav>) : null}
    </div>
  ),
}));

import { ManagedAgentWebShell } from '../ManagedAgentWebShell';

describe('real ManagedAgentWebShell system font-scale and Care Mode sync', () => {
  let host: HTMLDivElement;
  let navigationTarget: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(FONT_SCALE_STORAGE_KEY);
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
    document.documentElement.style.fontSize = '';
    host = document.createElement('div');
    navigationTarget = document.createElement('div');
    document.body.append(host, navigationTarget);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    host.remove();
    navigationTarget.remove();
    window.localStorage.removeItem(FONT_SCALE_STORAGE_KEY);
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
    document.documentElement.style.fontSize = '';
  });

  it('reads system root font size under StandaloneContext=true and syncs root and portal-root vars', () => {
    window.localStorage.setItem(FONT_SCALE_STORAGE_KEY, 'system');
    document.documentElement.style.fontSize = '20px';

    const provider = {
      storageKey: 'real-managed-system-scale',
    } as ManagedAgentProvider;
    root = createRoot(host);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value={true}>
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={navigationTarget}
            language="zh-CN"
          />
        </StandaloneContext.Provider>,
      );
    });

    const shellRoot = host.querySelector<HTMLElement>('[data-web-shell-root]');
    const portalSlot = navigationTarget.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    expect(shellRoot).not.toBeNull();
    expect(portalSlot).not.toBeNull();

    expect(shellRoot!.getAttribute('data-web-shell-font-scale')).toBe('system');
    expect(shellRoot!.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.25',
    );
    expect(shellRoot!.style.getPropertyValue('--web-shell-text-base')).toBe(
      '17.5px',
    );
    expect(portalSlot!.getAttribute('data-web-shell-font-scale')).toBe(
      'system',
    );
    expect(portalSlot!.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.25',
    );
    expect(portalSlot!.style.getPropertyValue('--web-shell-text-base')).toBe(
      '17.5px',
    );

    // Without an explicit careMode prop, toggling stored Care Mode syncs cleanly
    // to 1.3 and restores 1.25 when turned back off.
    act(() => {
      writeCareMode(true);
    });
    expect(shellRoot!.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.3',
    );
    expect(portalSlot!.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.3',
    );
    act(() => {
      writeCareMode(false);
    });
    expect(shellRoot!.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.25',
    );
    expect(portalSlot!.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.25',
    );
  });

  it('floors real ManagedAgentWebShell at 1.3 when careMode prop is true without altering stored system preference, and honors larger system root scale', () => {
    window.localStorage.setItem(FONT_SCALE_STORAGE_KEY, 'system');
    document.documentElement.style.fontSize = '20px';

    const provider = {
      storageKey: 'real-managed-care-override',
    } as ManagedAgentProvider;
    root = createRoot(host);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value={true}>
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={navigationTarget}
            careMode={true}
            language="zh-CN"
          />
        </StandaloneContext.Provider>,
      );
    });

    const shellRoot = host.querySelector<HTMLElement>('[data-web-shell-root]')!;
    const portalSlot = navigationTarget.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    )!;
    expect(shellRoot.getAttribute('data-web-shell-font-scale')).toBe('system');
    expect(shellRoot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.3',
    );
    expect(shellRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '18.2px',
    );
    expect(portalSlot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.3',
    );
    expect(readStoredFontScalePreference()).toBe('system');

    // Larger system root font size (24px -> 1.5x) supersedes the 1.3 Care Mode floor.
    document.documentElement.style.fontSize = '24px';
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(shellRoot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.5',
    );
    expect(shellRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '21px',
    );
    expect(portalSlot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.5',
    );
  });

  it('falls back to 1.0 for system preference when embedded (StandaloneContext=false)', () => {
    window.localStorage.setItem(FONT_SCALE_STORAGE_KEY, 'system');
    document.documentElement.style.fontSize = '24px';

    const provider = {
      storageKey: 'real-managed-embedded-system',
    } as ManagedAgentProvider;
    root = createRoot(host);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value={false}>
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={navigationTarget}
            language="zh-CN"
          />
        </StandaloneContext.Provider>,
      );
    });

    const shellRoot = host.querySelector<HTMLElement>('[data-web-shell-root]')!;
    const portalSlot = navigationTarget.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    )!;
    expect(portalSlot).not.toBeNull();
    expect(shellRoot.getAttribute('data-web-shell-font-scale')).toBe('system');
    expect(shellRoot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1',
    );
    expect(shellRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '14px',
    );

    // Embedded shells still enforce the Care Mode floor at the provider/DOM
    // layer without rewriting the stored system preference.
    act(() => {
      writeCareMode(true);
    });
    expect(shellRoot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.3',
    );
    expect(shellRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '18.2px',
    );
    expect(portalSlot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1.3',
    );
    expect(portalSlot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '18.2px',
    );
    expect(readStoredFontScalePreference()).toBe('system');

    act(() => {
      writeCareMode(false);
    });
    expect(shellRoot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1',
    );
    expect(shellRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '14px',
    );
    expect(portalSlot.style.getPropertyValue('--web-shell-font-scale')).toBe(
      '1',
    );
    expect(portalSlot.style.getPropertyValue('--web-shell-text-base')).toBe(
      '14px',
    );
  });
});
