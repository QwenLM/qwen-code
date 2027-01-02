/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupReact, mountReact } from '../test/reactHarness';
import { useArtifactPanelSurfaceFocus } from './useArtifactPanelSurfaceFocus';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(cleanupReact);

function Surface({
  floating,
  fullscreen,
}: {
  floating: boolean;
  fullscreen: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const onKeyDown = useArtifactPanelSurfaceFocus({
    artifactPanelFullscreen: fullscreen,
    useFloatingArtifactPanel: floating,
  });
  return (
    <div ref={ref} tabIndex={-1} onKeyDown={onKeyDown}>
      <div role="group" data-testid="lead" tabIndex={-1} />
      <button type="button">first</button>
      <button type="button">second</button>
      <div role="group" data-testid="detail" tabIndex={-1}>
        <button type="button">detail</button>
      </div>
      <button type="button">last</button>
      <div role="group" data-testid="tail" tabIndex={-1}>
        <button type="button" disabled>
          disabled
        </button>
      </div>
    </div>
  );
}

function ShadowSurface({
  floating,
  fullscreen,
}: {
  floating: boolean;
  fullscreen: boolean;
}) {
  const treeHostRef = useRef<HTMLDivElement | null>(null);
  const onKeyDown = useArtifactPanelSurfaceFocus({
    artifactPanelFullscreen: fullscreen,
    useFloatingArtifactPanel: floating,
  });
  useEffect(() => {
    const host = treeHostRef.current;
    if (!host) return;
    const shadow = host.attachShadow({ mode: 'open' });
    const tree = document.createElement('div');
    tree.setAttribute('role', 'tree');
    tree.tabIndex = -1;
    for (const label of ['row 1', 'row 2']) {
      const row = document.createElement('button');
      row.type = 'button';
      row.textContent = label;
      tree.append(row);
    }
    shadow.append(tree);
  }, []);
  return (
    <div tabIndex={-1} onKeyDown={onKeyDown}>
      <input data-testid="filter" />
      <div data-testid="light-group" tabIndex={-1}>
        <button type="button" disabled>
          disabled
        </button>
      </div>
      <div ref={treeHostRef} data-testid="tree-host" />
    </div>
  );
}

function EmptySurface() {
  const onKeyDown = useArtifactPanelSurfaceFocus({
    artifactPanelFullscreen: true,
    useFloatingArtifactPanel: false,
  });
  return (
    <div tabIndex={-1} onKeyDown={onKeyDown}>
      <span>No controls</span>
    </div>
  );
}

function PortalSurface() {
  const onKeyDown = useArtifactPanelSurfaceFocus({
    artifactPanelFullscreen: true,
    useFloatingArtifactPanel: false,
  });
  const [portalHost, setPortalHost] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div tabIndex={-1} onKeyDown={onKeyDown}>
        <button type="button">inside</button>
        {portalHost &&
          createPortal(
            <button type="button" data-testid="portal-control">
              portal
            </button>,
            portalHost,
          )}
      </div>
      <div ref={setPortalHost} />
    </>
  );
}

function mount({
  floating,
  fullscreen = true,
}: {
  floating: boolean;
  fullscreen?: boolean;
}) {
  const container = mountReact(
    <Surface floating={floating} fullscreen={fullscreen} />,
  );
  const surface = container.firstElementChild as HTMLElement;
  const buttons = surface.querySelectorAll<HTMLButtonElement>('button');
  return {
    container,
    surface,
    first: buttons[0]!,
    second: buttons[1]!,
    detail: surface.querySelector<HTMLElement>('[data-testid="detail"]')!,
    last: buttons[3]!,
    lead: surface.querySelector<HTMLElement>('[data-testid="lead"]')!,
    tail: surface.querySelector<HTMLElement>('[data-testid="tail"]')!,
  };
}

function pressTab(target: HTMLElement, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    bubbles: true,
    cancelable: true,
    composed: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

describe('useArtifactPanelSurfaceFocus', () => {
  it('does not trap Tab in a docked non-fullscreen surface', () => {
    const { last } = mount({ floating: false, fullscreen: false });
    last.focus();
    expect(pressTab(last)).toBe(false);
    expect(document.activeElement).toBe(last);
  });

  it('leaves programmatic focus inside a docked fullscreen control native', () => {
    const { detail } = mount({ floating: false });
    detail.focus();
    expect(pressTab(detail)).toBe(false);
    expect(document.activeElement).toBe(detail);
  });

  it('wraps only at the edges of a docked fullscreen surface', () => {
    const { first, last } = mount({ floating: false });
    last.focus();
    expect(pressTab(last)).toBe(true);
    expect(document.activeElement).toBe(first);
    first.focus();
    expect(pressTab(first, { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(last);
  });

  it('leaves Shift+Tab from the last docked fullscreen stop native', () => {
    const { last } = mount({ floating: false });
    last.focus();
    expect(pressTab(last, { shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(last);
  });

  it('prevents Tab on a fullscreen surface with no tab stops', () => {
    const container = mountReact(<EmptySurface />);
    const surface = container.firstElementChild as HTMLElement;
    surface.focus();
    expect(pressTab(surface)).toBe(true);
  });

  it('recovers Tab from non-candidate wrappers in a docked fullscreen surface', () => {
    const { first, last, lead, tail } = mount({ floating: false });
    tail.focus();
    expect(pressTab(tail)).toBe(true);
    expect(document.activeElement).toBe(first);
    lead.focus();
    expect(pressTab(lead, { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(last);
  });

  it('wraps Shift+Tab from the focused docked fullscreen surface', () => {
    const { surface, last } = mount({ floating: false });
    surface.focus();
    expect(pressTab(surface, { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(last);
  });

  it.each([false, true])(
    'owns every interior Tab in a floating drawer (fullscreen=%s)',
    (fullscreen) => {
      const { first, second, last, detail, tail } = mount({
        floating: true,
        fullscreen,
      });
      first.focus();
      expect(pressTab(first)).toBe(true);
      expect(document.activeElement).toBe(second);
      second.focus();
      expect(pressTab(second, { shiftKey: true })).toBe(true);
      expect(document.activeElement).toBe(first);
      last.focus();
      expect(pressTab(last)).toBe(true);
      expect(document.activeElement).toBe(first);
      detail.focus();
      expect(pressTab(detail)).toBe(false);
      expect(document.activeElement).toBe(detail);
      tail.focus();
      expect(pressTab(tail)).toBe(true);
      expect(document.activeElement).toBe(first);
    },
  );

  it('ignores keydowns bubbling through a portal outside the surface', () => {
    const container = mountReact(<PortalSurface />);
    const portalControl = container.querySelector<HTMLButtonElement>(
      '[data-testid="portal-control"]',
    );
    if (!portalControl) throw new Error('missing portal control');
    portalControl.focus();
    expect(pressTab(portalControl)).toBe(false);
    expect(document.activeElement).toBe(portalControl);
  });

  it('stops floating drawer Tab before listeners above the React root', () => {
    const { first } = mount({ floating: true, fullscreen: false });
    const reached = vi.fn();
    document.body.addEventListener('keydown', reached);
    try {
      first.focus();
      expect(pressTab(first)).toBe(true);
      expect(reached).not.toHaveBeenCalled();
    } finally {
      document.body.removeEventListener('keydown', reached);
    }
  });

  it('ignores modified and already-handled key presses', () => {
    const { first } = mount({ floating: true, fullscreen: false });
    first.focus();
    expect(pressTab(first, { altKey: true })).toBe(false);
    const handled = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    handled.preventDefault();
    act(() => {
      first.dispatchEvent(handled);
    });
    expect(handled.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
  });

  it('continues natively across shadow-root boundaries', () => {
    for (const [floating, fullscreen] of [
      [false, true],
      [true, true],
      [true, false],
    ] as const) {
      const container = mountReact(
        <ShadowSurface floating={floating} fullscreen={fullscreen} />,
      );
      const surface = container.firstElementChild as HTMLElement;
      const lightGroup = surface.querySelector<HTMLElement>(
        '[data-testid="light-group"]',
      )!;
      const tree = surface
        .querySelector<HTMLElement>('[data-testid="tree-host"]')
        ?.shadowRoot?.querySelector<HTMLElement>('[role="tree"]');
      if (!tree) throw new Error('missing shadow tree');
      tree.focus();
      expect(pressTab(tree, { shiftKey: true })).toBe(false);
      lightGroup.focus();
      expect(pressTab(lightGroup)).toBe(false);
      cleanupReact();
    }
  });

  it('steps between shadow-root rows in a floating drawer', () => {
    const container = mountReact(<ShadowSurface floating fullscreen={false} />);
    const surface = container.firstElementChild as HTMLElement;
    const shadow = surface.querySelector<HTMLElement>(
      '[data-testid="tree-host"]',
    )?.shadowRoot;
    const rows = shadow?.querySelectorAll<HTMLButtonElement>('button') ?? [];
    expect(rows).toHaveLength(2);
    rows[0]!.focus();
    expect(pressTab(rows[0]!)).toBe(true);
    expect(shadow?.activeElement).toBe(rows[1]);
  });

  it('contains Tab when the surface is mounted inside a shadow root', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const container = document.createElement('div');
    shadow.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<Surface floating fullscreen={false} />);
      });
      const buttons = shadow.querySelectorAll<HTMLButtonElement>('button');
      const first = buttons[0]!;
      const second = buttons[1]!;
      first.focus();
      expect(shadow.activeElement).toBe(first);
      expect(pressTab(first)).toBe(true);
      expect(shadow.activeElement).toBe(second);
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
    }
  });
});
