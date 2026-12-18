// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { PaneHeaderActions } from './PaneHeaderActions';
import { SplitPaneDragHandle } from './SplitPaneOrderControls';
import { renderSplitPaneUsageActions } from './SplitPaneUsageActions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;
let resizeCallback: ResizeObserverCallback | null = null;

beforeEach(() => {
  resizeCallback = null;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
  vi.unstubAllGlobals();
});

function render(ui: ReactNode): void {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">{ui}</I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
}

function hostEl(): HTMLElement | null {
  return (
    container!.querySelector('[data-testid="pane-header-actions-inline"]') ??
    container!.querySelector('[data-testid="pane-header-actions-host"]')
  );
}

function stubWidths(opts: {
  header: number;
  hostActions?: number;
  meta?: number;
  trailing?: number;
  workspaceTag?: number;
  statusDot?: number;
  reorderGrip?: number;
}): void {
  const header = container!.querySelector('header') as HTMLElement;
  const host = hostEl();
  Object.defineProperty(header, 'clientWidth', {
    configurable: true,
    value: opts.header,
  });
  if (host && opts.hostActions != null) {
    Object.defineProperty(host, 'scrollWidth', {
      configurable: true,
      value: opts.hostActions,
    });
  }
  const metaEl = container!.querySelector(
    '[data-web-shell-pane-meta]',
  ) as HTMLElement | null;
  if (metaEl && opts.meta != null) {
    Object.defineProperty(metaEl, 'scrollWidth', {
      configurable: true,
      value: opts.meta,
    });
  }
  const trailingEl = container!.querySelector(
    '[data-testid="pane-close"]',
  )?.parentElement;
  if (trailingEl) {
    Object.defineProperty(trailingEl, 'offsetWidth', {
      configurable: true,
      value: opts.trailing ?? 26,
    });
  }
  if (opts.workspaceTag != null) {
    const tag = container!.querySelector(
      '[data-web-shell-pane-workspace]',
    ) as HTMLElement;
    if (tag) {
      Object.defineProperty(tag, 'offsetWidth', {
        configurable: true,
        value: opts.workspaceTag,
      });
    }
  }
  if (opts.statusDot != null) {
    const dot = container!.querySelector(
      '[data-web-shell-pane-status]',
    ) as HTMLElement;
    if (dot) {
      Object.defineProperty(dot, 'offsetWidth', {
        configurable: true,
        value: opts.statusDot,
      });
    }
  }
  const grip = container!.querySelector<HTMLElement>(
    '[data-testid="pane-drag-handle"]',
  );
  if (grip && opts.reorderGrip != null) {
    Object.defineProperty(grip, 'offsetWidth', {
      configurable: true,
      value: opts.reorderGrip,
    });
  }
}

function collapse(): void {
  stubWidths({ header: 200, hostActions: 180, trailing: 26 });
  act(() => {
    resizeCallback?.([], {} as ResizeObserver);
  });
}

describe('PaneHeaderActions', () => {
  it('shows host actions inline when they fit', () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action">
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    stubWidths({ header: 400, hostActions: 80, trailing: 26 });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });

    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-testid="host-action"]')?.textContent,
    ).toBe('Share');
  });

  it('accounts for the real reorder grip when computing the overflow threshold', () => {
    render(
      <header>
        <SplitPaneDragHandle title="Threshold pane" onMove={vi.fn()} />
        <span>Title that needs its reserved space</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button">Host action</button>
        </PaneHeaderActions>
      </header>,
    );
    // 340 - 20 padding - 64 title - 100 trailing - 8 header gap - 4 action gap
    // is 144. The 22px grip and its 8px gap leave only 114 for the 120px host.
    container!.querySelector<HTMLElement>('header')!.style.padding = '0 10px';
    container!.querySelector<HTMLElement>('header')!.style.gap = '8px';
    container!.querySelector<HTMLElement>(
      '[data-testid="pane-header-actions"]',
    )!.style.gap = '4px';
    stubWidths({
      header: 340,
      hostActions: 120,
      trailing: 100,
      reorderGrip: 22,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).toBeNull();
  });

  it('releases replaced DOM observation targets', async () => {
    const observed = new Set<Element>();
    vi.spyOn(globalThis, 'ResizeObserver').mockImplementation((callback) => {
      resizeCallback = callback;
      return {
        observe(target) {
          observed.add(target);
        },
        unobserve(target) {
          observed.delete(target);
        },
        disconnect() {
          observed.clear();
        },
      };
    });
    render(
      <header>
        <SplitPaneDragHandle title="Observed pane" onMove={vi.fn()} />
        <PaneHeaderActions>
          <button type="button">Host action</button>
        </PaneHeaderActions>
      </header>,
    );
    stubWidths({ header: 400, hostActions: 80 });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    const previous = container!.querySelector<HTMLElement>(
      '[data-testid="pane-drag-handle"]',
    )!;
    expect(observed.has(previous)).toBe(true);

    await act(async () => {
      previous.replaceWith(previous.cloneNode(true));
    });

    const replacement = container!.querySelector<HTMLElement>(
      '[data-testid="pane-drag-handle"]',
    )!;
    expect(replacement).not.toBe(previous);
    expect(observed.has(replacement)).toBe(true);
    expect(observed.has(previous)).toBe(false);
  });

  it('collapses host actions into an overflow menu with menuitems', async () => {
    const onShare = vi.fn();
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action" onClick={onShare}>
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();

    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-actions-host"]'),
    ).not.toBeNull();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    expect(overflow).not.toBeNull();

    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    expect(menu).not.toBeNull();
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Share');

    await act(async () => {
      items[0]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  it('flattens Fragment children into overflow menuitems', async () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <>
            <button type="button" aria-label="Env">
              Env
            </button>
            <button type="button" aria-label="Share">
              Share
            </button>
          </>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe('Env');
    expect(items[1]?.textContent).toBe('Share');
  });

  it('activates opaque custom host components from the overflow menu', async () => {
    const onShare = vi.fn();
    function ShareButton() {
      return (
        <button type="button" data-testid="host-action" onClick={onShare}>
          Share
        </button>
      );
    }

    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <ShareButton />
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Share');

    await act(async () => {
      items[0]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  it('uses the title attribute as overflow label when no text children', async () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" title="Export">
            <span aria-hidden="true">⤓</span>
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Export');
  });

  it('falls back to the default label when no label source exists', async () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" />
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Action');
  });

  it('keeps host action instances mounted across collapse', () => {
    let mounts = 0;
    let unmounts = 0;
    function HostAction() {
      const [clicks, setClicks] = useState(0);
      useEffect(() => {
        mounts += 1;
        return () => {
          unmounts += 1;
        };
      }, []);
      return (
        <button
          type="button"
          data-testid="host-action"
          data-clicks={clicks}
          onClick={() => setClicks((value) => value + 1)}
        >
          Share
        </button>
      );
    }

    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <HostAction />
        </PaneHeaderActions>
      </header>,
    );

    act(() => {
      container!
        .querySelector('[data-testid="host-action"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      container!
        .querySelector('[data-testid="host-action"]')
        ?.getAttribute('data-clicks'),
    ).toBe('1');

    collapse();

    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(
      container!
        .querySelector('[data-testid="host-action"]')
        ?.getAttribute('data-clicks'),
    ).toBe('1');
  });

  it('reserves width for the workspace tag when measuring', () => {
    render(
      <header>
        <span data-web-shell-pane-workspace>ws</span>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action">
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    // Header 300px, actions 140px, tag 80px → available ≈ 122 → collapse
    stubWidths({
      header: 300,
      hostActions: 140,
      trailing: 26,
      workspaceTag: 80,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).not.toBeNull();
  });

  it('expands host actions back inline when the pane widens', () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action">
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).toBeNull();

    stubWidths({ header: 400, hostActions: 80, trailing: 26 });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });

    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).toBeNull();
  });

  it('ignores aria-hidden glyphs when labelling overflow items', async () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button">
            <span aria-hidden="true">◆</span>
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Action');
  });

  it('omits non-interactive children from the overflow menu', async () => {
    const onEnv = vi.fn();
    const onShare = vi.fn();
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" aria-label="Env" onClick={onEnv}>
            Env
          </button>
          <span aria-hidden="true">|</span>
          <button type="button" aria-label="Share" onClick={onShare}>
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe('Env');
    expect(items[1]?.textContent).toBe('Share');

    await act(async () => {
      items[1]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    expect(onShare).toHaveBeenCalledTimes(1);
    expect(onEnv).not.toHaveBeenCalled();
  });

  it('hides read-only meta before collapsing host actions, then restores both on widen', () => {
    render(
      <header>
        <span data-web-shell-pane-status="running" />
        <span>Title</span>
        <PaneHeaderActions
          meta={<span data-testid="meta-branch">feat/split</span>}
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action">
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    // Wide: available = 400 - 64 - 26 - 10 = 300 >= meta(100) + actions(80)
    stubWidths({
      header: 400,
      meta: 100,
      hostActions: 80,
      trailing: 26,
      statusDot: 10,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-meta"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).toBeNull();

    // Medium narrow: available = 220 - 64 - 26 - 10 = 120 (< 180, >= 80)
    // Read-only meta hides first while host actions remain inline.
    stubWidths({
      header: 220,
      meta: 100,
      hostActions: 80,
      trailing: 26,
      statusDot: 10,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-meta-hidden"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).toBeNull();

    // Very narrow: available = 150 - 64 - 26 - 10 = 50 (< 80)
    // Meta stays hidden and host actions collapse into the overflow menu.
    stubWidths({
      header: 150,
      meta: 100,
      hostActions: 80,
      trailing: 26,
      statusDot: 10,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-meta-hidden"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).not.toBeNull();

    // Widening back restores both inline.
    stubWidths({
      header: 400,
      meta: 100,
      hostActions: 80,
      trailing: 26,
      statusDot: 10,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-meta"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).toBeNull();
  });

  it('hides read-only meta on narrow widths even when no host actions exist', () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          meta={<span data-testid="meta-branch">feat/split</span>}
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        />
      </header>,
    );

    stubWidths({ header: 150, meta: 100, trailing: 26 });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-meta-hidden"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).toBeNull();
  });

  it('collapses both default split pane usage actions into separate overflow menu items', async () => {
    const onContext = vi.fn();
    const onToken = vi.fn();
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          {renderSplitPaneUsageActions({
            sessionId: 's1',
            sessionActions: {} as DaemonSessionActions,
            showContextUsage: true,
            showTokenUsage: true,
            buttonClassName: 'btn',
            contextUsageLabel: 'Context Usage',
            tokenUsageLabel: 'Session usage and time',
            onOpenContextUsage: onContext,
            onOpenTokenUsage: onToken,
          })}
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe('Context Usage');
    expect(items[1]?.textContent).toBe('Session usage and time');

    await act(async () => {
      items[1]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    expect(onToken).toHaveBeenCalledTimes(1);
    expect(onContext).not.toHaveBeenCalled();
  });

  it('reserves width for the status dot at the exact boundary and re-measures when status changes without a resize', () => {
    // Status changes through internal state so the subtree is UPDATED, never
    // remounted: a remount would reset hideMeta and drop the width stubs, which
    // would let this case pass even with `status` removed from the effect deps.
    let flipStatus: ((next: 'idle' | 'running') => void) | undefined;
    function HeaderWithStatus() {
      const [status, setStatus] = useState<'idle' | 'running'>('running');
      flipStatus = setStatus;
      return (
        <header>
          {status !== 'idle' && <span data-web-shell-pane-status={status} />}
          <span>Title</span>
          <PaneHeaderActions
            status={status}
            meta={<span data-testid="meta-branch">feat/split</span>}
            trailing={
              <button type="button" data-testid="pane-close">
                x
              </button>
            }
          />
        </header>
      );
    }

    render(<HeaderWithStatus />);
    const headerNode = container!.querySelector('header');
    const metaNodeBefore = container!.querySelector(
      '[data-web-shell-pane-meta]',
    );
    // Exact boundary: header(199) - title(64) - trailing(26) - statusDot(10)
    // = 99 < meta(100), so meta MUST hide only when the status dot is deducted
    // (without the deduction available would be 109 >= 100 and stay visible).
    stubWidths({
      header: 199,
      meta: 100,
      trailing: 26,
      statusDot: 10,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-meta-hidden"]'),
    ).not.toBeNull();

    // Turn finishes: status flips to 'idle' and the dot unmounts with NO
    // ResizeObserver notification. The layout effect must re-measure on status
    // change and bring meta back inline (available becomes 109 >= 100).
    act(() => {
      flipStatus?.('idle');
    });
    // Same DOM nodes survived (no remount), the dot is really gone, and the
    // stubbed widths still apply — so only a status-driven re-measure can pass.
    expect(container!.querySelector('header')).toBe(headerNode);
    expect(container!.querySelector('[data-web-shell-pane-meta]')).toBe(
      metaNodeBefore,
    );
    expect(container!.querySelector('[data-web-shell-pane-status]')).toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-meta"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-meta-hidden"]'),
    ).toBeNull();
  });
});
