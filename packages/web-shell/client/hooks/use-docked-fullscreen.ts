import { useLayoutEffect, type RefObject } from 'react';
import { getShadowAwareActiveElement } from '../utils/dom';
import styles from '../App.module.css';

type MoveHost = HTMLElement & {
  moveBefore?: (node: Node, before: Node | null) => void;
};

export function useDockedFullscreen(
  dockedFullscreenActive: boolean,
  portalRoot: HTMLElement | null,
  artifactPanelSlotEl: HTMLDivElement | null,
  artifactPanelFullscreenSurfaceRef: RefObject<HTMLDivElement | null>,
) {
  // Fullscreen moves the docked panel's portal slot into the top-level portal
  // root so a transformed/paint-contained/lower-stacking host ancestor can
  // neither bound the fixed surface nor paint over it; shrinking moves it
  // back. The wrapper itself is portaled INTO the slot, so it stays mounted
  // (and React's delegated listeners stay attached to the slot) across the
  // move — a remount would discard panel-local state.
  useLayoutEffect(() => {
    const slot = artifactPanelSlotEl;
    if (!slot || !dockedFullscreenActive) return;
    const host: MoveHost | null = slot.parentElement;
    if (!host) return;
    const restore = host.moveBefore;
    const next = slot.nextSibling;
    const target: MoveHost = portalRoot ?? document.body;
    // A preview can open during fullscreen. Keep the fixed surface in place
    // unless both moves can preserve iframe state, even for an empty panel.
    if (
      typeof target.moveBefore !== 'function' ||
      typeof restore !== 'function' ||
      !target.isConnected ||
      !slot.isConnected
    ) {
      return;
    }
    target.moveBefore(slot, null);
    return () => {
      if (host.isConnected && slot.isConnected) {
        restore.call(host, slot, next);
      } else {
        host.insertBefore(slot, next);
      }
    };
  }, [dockedFullscreenActive, portalRoot, artifactPanelSlotEl]);
  // Document-level modal semantics for the fullscreen surface,
  // matching what the floating variant gets from vaul's Radix dialog: hide
  // every outside tree from AT (Tab containment is the surface's own keydown
  // handler) and move stray focus into the surface — the covered chat subtree
  // drops focus to body when it goes display:none.
  useLayoutEffect(() => {
    const surface = artifactPanelFullscreenSurfaceRef.current;
    if (!dockedFullscreenActive || !surface) return;
    const hidden: Array<{ element: Element; previous: string | null }> = [];
    const portalTree = portalRoot?.getRootNode();
    const portalHost =
      portalTree instanceof ShadowRoot ? portalTree.host : portalRoot;
    let node: Element | null = surface;
    while (node && node !== document.body) {
      const root = node.getRootNode();
      const parent: Element | null =
        node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      if (!parent) break;
      for (const sibling of Array.from(parent.children)) {
        if (sibling === node) continue;
        // In-place fullscreen leaves the portal beside the app. Keep its
        // layers accessible and let React restore the covered chat shells.
        if (
          sibling === portalHost ||
          sibling.classList.contains(styles.chatViewHidden) ||
          sibling.matches(
            '[data-web-shell-toast-host], [data-web-shell-overload-status]',
          )
        ) {
          continue;
        }
        hidden.push({
          element: sibling,
          // A live hideOthers lock (e.g. the floating drawer unmounting in
          // the same commit that mounts the surface) owns this value; its
          // unlock restores the true original itself.
          previous: sibling.hasAttribute('data-aria-hidden')
            ? null
            : sibling.getAttribute('aria-hidden'),
        });
        sibling.setAttribute('aria-hidden', 'true');
      }
      node = parent;
    }
    // document.activeElement retargets to the shadow host in shadow-DOM
    // portal mode; read the focused node from the surface's own root.
    const surfaceActive = getShadowAwareActiveElement(surface);
    if (!surface.contains(surfaceActive)) surface.focus();
    // Keydowns inside the sandboxed HTML preview iframe never reach the
    // surface's Tab-wrap handler or the window Escape handler, and a Tab
    // past the preview's last focusable lands focus natively outside the
    // surface. Pull stray focus back like the floating variant's Radix
    // focus trap, so the keyboard stays the surface's escape route.
    const pullStrayFocusIntoSurface = (event: FocusEvent) => {
      // focusin is composed: at this document-level listener the browser
      // retargets it to the shadow host, so resolve the real node.
      const target =
        (event.composedPath()[0] as Element | undefined) ??
        (event.target as Element | null);
      if (
        !target ||
        event.composedPath().includes(surface) ||
        target.contains(surface)
      ) {
        return;
      }
      // The elevated toast host and any Radix layer opened from the panel
      // share this portal root and stay actionable beside the surface.
      if (portalRoot?.contains(target)) return;
      surface.focus();
    };
    document.addEventListener('focusin', pullStrayFocusIntoSurface);
    return () => {
      document.removeEventListener('focusin', pullStrayFocusIntoSurface);
      for (const { element, previous } of hidden) {
        const restore = () => {
          if (previous === null) element.removeAttribute('aria-hidden');
          else element.setAttribute('aria-hidden', previous);
        };
        if (!element.hasAttribute('data-aria-hidden')) {
          restore();
          continue;
        }
        // A Radix hideOthers lock (a DialogShell opened over the surface)
        // owns this node now: it recorded the node as already hidden, so its
        // own unlock will not restore it, and restoring now would expose the
        // app behind the open modal. Wait for the lock's marker to drop.
        const observer = new MutationObserver(() => {
          if (element.hasAttribute('data-aria-hidden')) return;
          observer.disconnect();
          restore();
        });
        observer.observe(element, {
          attributes: true,
          attributeFilter: ['data-aria-hidden'],
        });
      }
    };
  }, [dockedFullscreenActive, portalRoot, artifactPanelFullscreenSurfaceRef]);
}
