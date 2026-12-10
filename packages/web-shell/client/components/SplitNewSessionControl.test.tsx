// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { SplitNewSessionControl } from './SplitNewSessionControl';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function ws(
  cwd: string,
  extra: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return {
    id: cwd,
    cwd,
    primary: false,
    trusted: true,
    ...extra,
  };
}

describe('SplitNewSessionControl', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('creates directly on click when at most one trusted workspace is present', () => {
    const onCreateSession = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitNewSessionControl
            workspaces={[ws('/repo/app', { primary: true })]}
            disabled={false}
            creating={false}
            onCreateSession={onCreateSession}
          />
        </I18nProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(button.getAttribute('aria-haspopup')).toBeNull();

    act(() => button.click());
    expect(onCreateSession).toHaveBeenCalledExactlyOnceWith('/repo/app');
  });

  it('opens a disambiguated workspace menu when multiple trusted workspaces exist', () => {
    const onCreateSession = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitNewSessionControl
            workspaces={[
              ws('/work/team-a/app', { primary: true }),
              ws('/work/team-b/app'),
            ]}
            disabled={false}
            creating={false}
            onCreateSession={onCreateSession}
          />
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');

    act(() => trigger.click());
    const menu = container.querySelector(
      '[data-testid="split-new-session-menu"]',
    )!;
    const items = Array.from(
      menu.querySelectorAll<HTMLButtonElement>('button'),
    );
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('app (team-a)');
    expect(items[1]!.textContent).toContain('app (team-b)');

    act(() => items[1]!.click());
    expect(onCreateSession).toHaveBeenCalledExactlyOnceWith('/work/team-b/app');
    expect(
      container.querySelector('[data-testid="split-new-session-menu"]'),
    ).toBeNull();

    // Escape closes an open menu and prevents default so outer Escape listeners stay idle.
    act(() => trigger.click());
    expect(
      container.querySelector('[data-testid="split-new-session-menu"]'),
    ).not.toBeNull();
    const esc = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    });
    act(() => {
      document.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(true);
    expect(
      container.querySelector('[data-testid="split-new-session-menu"]'),
    ).toBeNull();
  });

  it('shows busy state and respects disabled', () => {
    const onCreateSession = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitNewSessionControl
            workspaces={[]}
            disabled
            creating
            onCreateSession={onCreateSession}
          />
        </I18nProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.textContent).toContain('Creating…');
  });
});
