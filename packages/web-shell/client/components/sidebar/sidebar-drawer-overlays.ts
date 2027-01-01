const SHARED_DRAWER_OVERLAY_SELECTORS = [
  '[data-web-shell-session-action-sheet]',
  '[data-web-shell-sidebar-more]',
  '[data-web-shell-local-files-panel]',
  '[data-web-shell-desktop-relay-panel]',
  '[data-web-shell-update-manual]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="dropdown-menu-sub-content"]',
  '[data-web-shell-session-group-menu]',
];

export const MOBILE_DRAWER_OPEN_SUBMENU_SELECTOR = [
  '[data-web-shell-session-action-sheet][data-state="open"]',
  '[data-slot="dropdown-menu-content"][data-state="open"]',
  '[data-slot="dropdown-menu-sub-content"][data-state="open"]',
].join(', ');

export const MOBILE_DRAWER_ESCAPE_OVERLAY_SELECTOR =
  SHARED_DRAWER_OVERLAY_SELECTORS.join(', ');

export const MOBILE_DRAWER_SCROLL_OVERLAY_SELECTOR = [
  '[data-web-shell-dialog]',
  ...SHARED_DRAWER_OVERLAY_SELECTORS,
].join(', ');

// The touch branch swaps the desktop dropdown for a portaled modal sheet, so
// the sheet marker has to be exempt too: a pointermove inside it lands outside
// the preview's contentRef and would otherwise close the preview, taking the
// open sheet with it.
export const SIDEBAR_NESTED_OVERLAY_SELECTOR =
  '[data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], [data-slot="popover-content"], [data-web-shell-session-action-sheet]';

/**
 * Whether something other than the drawer owns this Escape. The order matters:
 * each owner gets the key before the drawer may swallow it.
 */
export function mobileDrawerKeepsEscape(
  event: KeyboardEvent,
  owners: {
    sidebarRoot: Node | undefined;
    pendingApproval: boolean;
    artifactFullscreen: boolean;
    isWebTerminalTarget: (event: KeyboardEvent) => boolean;
    isEditableTarget: (target: HTMLElement | null) => boolean;
  },
): boolean {
  if (owners.isWebTerminalTarget(event)) return true;
  // A pending tool/permission approval owns Escape (it rejects the call), so
  // don't let the drawer swallow it while a prompt is visible.
  if (owners.pendingApproval) return true;
  // The fullscreen artifact surface owns Escape too (it shrinks back); a
  // force-hidden drawer must not swallow the key first.
  if (owners.artifactFullscreen) return true;
  // An open session action sheet or sidebar dropdown menu portals outside
  // [data-sidebar-shell] and may leave focus on the underlying trigger, so let
  // Escape dismiss the overlay first instead of closing the drawer.
  const { sidebarRoot } = owners;
  if (
    document.querySelector(MOBILE_DRAWER_OPEN_SUBMENU_SELECTOR) !== null ||
    (sidebarRoot instanceof ShadowRoot &&
      sidebarRoot.querySelector(MOBILE_DRAWER_OPEN_SUBMENU_SELECTOR) !== null)
  ) {
    return true;
  }
  // `shadowDom: { portals: true }` mounts overlays into a shadow root whose host
  // sits in the light DOM, so document.querySelector cannot see them and the
  // sidebarRoot fallback does not fire when only portals are shadowed. Default
  // embeddings have no such host and are already covered by the query above.
  const portalShadowRoot = document.querySelector(
    '[data-web-shell-shadow-host="portals"]',
  )?.shadowRoot;
  if (
    portalShadowRoot &&
    portalShadowRoot.querySelector(MOBILE_DRAWER_OPEN_SUBMENU_SELECTOR) !== null
  ) {
    return true;
  }
  const target = (event.composedPath()[0] ??
    event.target) as HTMLElement | null;
  if (
    target instanceof Element &&
    target.closest(MOBILE_DRAWER_ESCAPE_OVERLAY_SELECTOR)
  ) {
    return true;
  }
  // Only let an editable element keep Escape for itself when it lives outside
  // the drawer; the drawer's own search input should still close the drawer on
  // the first Escape.
  return (
    owners.isEditableTarget(target) && !target?.closest('[data-sidebar-shell]')
  );
}

/**
 * Whether this touchmove must be blocked to keep the page behind the drawer
 * from scrolling. The dim backdrop lives under [data-sidebar-shell] too, so it
 * is excluded: a touchmove starting there must still be blocked.
 */
export function mobileDrawerBlocksTouchScroll(
  event: TouchEvent,
  backdropClass: string,
): boolean {
  const el = (event.composedPath()[0] ?? event.target) as HTMLElement | null;
  // Dialogs and dropdown menus portal outside the drawer subtree but stack
  // above it. They must keep native touch scrolling over the drawer.
  if (
    el instanceof Element &&
    el.closest(MOBILE_DRAWER_SCROLL_OVERLAY_SELECTOR)
  ) {
    return false;
  }
  if (el?.closest('[data-sidebar-shell]') && !el.closest(`.${backdropClass}`)) {
    return false;
  }
  return true;
}
