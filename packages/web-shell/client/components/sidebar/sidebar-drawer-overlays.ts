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

export const SIDEBAR_NESTED_OVERLAY_SELECTOR =
  '[data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], [data-slot="popover-content"]';
