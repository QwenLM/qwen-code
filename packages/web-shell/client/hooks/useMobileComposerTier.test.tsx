// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveSessionControlFocusSelector,
  restoreMovedSessionControlFocus,
} from '../components/toolbarDropdown';
import {
  useMobileComposerTier,
  useRestoreMovedSessionControlFocus,
} from './useMobileComposerTier';

describe('session control focus restoration helpers', () => {
  it('resolves selectors for all session controls, skips natively disabled targets and keeps aria-disabled chips focusable', () => {
    const root = document.createElement('div');
    root.innerHTML = `
      <button data-web-shell-mode-button></button>
      <button data-web-shell-model-button disabled></button>
      <button data-web-shell-plan-button aria-disabled="true"></button>
      <button data-web-shell-workflow-chip></button>
      <label data-web-shell-workflow-switch><button role="switch"></button></label>
      <label data-web-shell-plan-control><button role="switch"></button></label>
      <textarea></textarea>
    `;
    document.body.appendChild(root);
    try {
      const mode = root.querySelector('[data-web-shell-mode-button]')!;
      const model = root.querySelector('[data-web-shell-model-button]')!;
      const plan = root.querySelector('[data-web-shell-plan-button]')!;
      const workflowChip = root.querySelector(
        '[data-web-shell-workflow-chip]',
      )!;
      const workflowSwitch = root.querySelector(
        '[data-web-shell-workflow-switch] [role="switch"]',
      )!;
      const planSwitch = root.querySelector(
        '[data-web-shell-plan-control] [role="switch"]',
      )!;
      const textarea = root.querySelector('textarea')!;

      expect(resolveSessionControlFocusSelector(mode)).toBe(
        '[data-web-shell-mode-button]',
      );
      expect(resolveSessionControlFocusSelector(model)).toBe(
        '[data-web-shell-model-button]',
      );
      expect(resolveSessionControlFocusSelector(plan)).toBe(
        '[data-web-shell-plan-button]',
      );
      expect(resolveSessionControlFocusSelector(workflowChip)).toBe(
        '[data-web-shell-workflow-chip]',
      );
      expect(resolveSessionControlFocusSelector(workflowSwitch)).toBe(
        '[data-web-shell-workflow-switch] [role="switch"]',
      );
      expect(resolveSessionControlFocusSelector(planSwitch)).toBe(
        '[data-web-shell-plan-control] [role="switch"]',
      );
      expect(resolveSessionControlFocusSelector(textarea)).toBeNull();
      expect(resolveSessionControlFocusSelector(null)).toBeNull();

      restoreMovedSessionControlFocus(root, '[data-web-shell-mode-button]');
      expect(document.activeElement).toBe(mode);
      restoreMovedSessionControlFocus(
        root,
        '[data-web-shell-workflow-switch] [role="switch"]',
      );
      expect(document.activeElement).toBe(workflowSwitch);
      (document.activeElement as HTMLElement).blur();
      restoreMovedSessionControlFocus(root, '[data-web-shell-model-button]');
      expect(document.activeElement).toBe(document.body);
      // aria-disabled chips stay focusable by design (that is why they avoid
      // the native attribute), so the restore must keep the user's place on a
      // busy Plan chip rather than leaving focus on the body.
      restoreMovedSessionControlFocus(root, '[data-web-shell-plan-button]');
      expect(document.activeElement).toBe(plan);
    } finally {
      root.remove();
    }
  });

  it('clears pending focus selector on a same-tick narrow->wide->narrow bounce so later transitions do not steal focus', () => {
    const callbacks: Array<() => void> = [];
    const origResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    let width = 350;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(() => ({ width }) as DOMRect);

    let setEnabledExternal!: (v: boolean) => void;
    function Harness() {
      const [enabled, setEnabled] = useState(true);
      setEnabledExternal = setEnabled;
      const containerRef = useRef<HTMLDivElement>(null);
      const rowRef = useRef<HTMLDivElement>(null);
      const leadingRef = useRef<HTMLDivElement>(null);
      const { mobileLayoutTier, pendingFocusSelectorRef } =
        useMobileComposerTier({
          containerRef,
          isMobile: true,
          isSimple: false,
          mobileVoiceActive: false,
        });
      const showRow = enabled && mobileLayoutTier === 'narrow';
      useRestoreMovedSessionControlFocus({
        containerRef,
        pendingFocusSelectorRef,
        mobileControlsRowRef: rowRef,
        toolbarLeadingRef: leadingRef,
        showMobileControlsRow: showRow,
        mobileLayoutTier,
      });
      const controls = <button data-web-shell-mode-button>Mode</button>;
      return (
        <div ref={containerRef}>
          {showRow && <div ref={rowRef}>{controls}</div>}
          <div ref={leadingRef}>{!showRow && controls}</div>
        </div>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => root.render(<Harness />));
      const modeBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-mode-button]',
      )!;
      act(() => modeBtn.focus());
      expect(document.activeElement).toBe(modeBtn);

      // Without a registered observer the loop below drives nothing and the
      // case would pass vacuously.
      expect(callbacks.length).toBeGreaterThan(0);

      // Same-tick bounce narrow -> wide -> narrow before React commits must
      // clear pendingFocusSelectorRef instead of leaving it armed.
      act(() => {
        width = 500;
        for (const cb of callbacks) cb();
        width = 350;
        for (const cb of callbacks) cb();
      });

      act(() => modeBtn.blur());
      expect(document.activeElement).toBe(document.body);

      act(() => setEnabledExternal(false));
      expect(document.activeElement).toBe(document.body);
    } finally {
      act(() => root.unmount());
      host.remove();
      rectSpy.mockRestore();
      globalThis.ResizeObserver = origResizeObserver;
    }
  });

  it('restores the moved control when the composer is hosted inside a shadow root', () => {
    const callbacks: Array<() => void> = [];
    const origResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    let width = 350;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(() => ({ width }) as DOMRect);

    let setEnabledExternal!: (v: boolean) => void;
    function Harness() {
      const [enabled, setEnabled] = useState(true);
      setEnabledExternal = setEnabled;
      const containerRef = useRef<HTMLDivElement>(null);
      const rowRef = useRef<HTMLDivElement>(null);
      const leadingRef = useRef<HTMLDivElement>(null);
      const { mobileLayoutTier, pendingFocusSelectorRef } =
        useMobileComposerTier({
          containerRef,
          isMobile: true,
          isSimple: false,
          mobileVoiceActive: false,
        });
      const showRow = enabled && mobileLayoutTier === 'narrow';
      useRestoreMovedSessionControlFocus({
        containerRef,
        pendingFocusSelectorRef,
        mobileControlsRowRef: rowRef,
        toolbarLeadingRef: leadingRef,
        showMobileControlsRow: showRow,
        mobileLayoutTier,
      });
      const controls = <button data-web-shell-mode-button>Mode</button>;
      return (
        <div ref={containerRef}>
          {showRow && <div ref={rowRef}>{controls}</div>}
          <div ref={leadingRef}>{!showRow && controls}</div>
        </div>
      );
    }

    // document.activeElement retargets to the shadow host, so a plain
    // document.activeElement read would never see the focused control here.
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const mount = document.createElement('div');
    shadow.appendChild(mount);
    const root = createRoot(mount);
    try {
      act(() => root.render(<Harness />));
      const modeBtn = shadow.querySelector<HTMLButtonElement>(
        '[data-web-shell-mode-button]',
      )!;
      act(() => modeBtn.focus());
      expect(shadow.activeElement).toBe(modeBtn);
      expect(callbacks.length).toBeGreaterThan(0);

      width = 500;
      act(() => {
        for (const cb of callbacks) cb();
      });
      const moved = shadow.querySelector<HTMLButtonElement>(
        '[data-web-shell-mode-button]',
      )!;
      expect(moved).not.toBe(modeBtn);
      expect(shadow.activeElement).toBe(moved);

      // Prop-driven unmount inside the shadow root never passes the resize
      // path, so only the render-phase capture can restore focus here.
      width = 350;
      act(() => {
        for (const cb of callbacks) cb();
      });
      const backInRow = shadow.querySelector<HTMLButtonElement>(
        '[data-web-shell-mode-button]',
      )!;
      act(() => backInRow.focus());
      expect(shadow.activeElement).toBe(backInRow);
      act(() => setEnabledExternal(false));
      const afterPropFlip = shadow.querySelector<HTMLButtonElement>(
        '[data-web-shell-mode-button]',
      )!;
      expect(afterPropFlip).not.toBe(backInRow);
      expect(shadow.activeElement).toBe(afterPropFlip);
    } finally {
      act(() => root.unmount());
      host.remove();
      rectSpy.mockRestore();
      globalThis.ResizeObserver = origResizeObserver;
    }
  });
});
