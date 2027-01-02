// Open content of the shell's modal primitives (ui/dialog, ui/alert-dialog,
// ui/drawer). Matching the primitives rather than ARIA roles skips non-modal
// popovers that carry role="dialog" (session/workspace details tooltips) and
// the inline tool-approval card's role="alertdialog". Every ui/drawer in the
// shell is modal: DrawerContent always mounts its overlay, both for the
// floating artifact panel (narrow viewport or split view, fullscreen or not)
// and for the composer's mobile add menu.
const OPEN_MODAL_SURFACE_SELECTOR =
  '[data-slot="dialog-content"][data-state="open"], ' +
  '[data-slot="alert-dialog-content"][data-state="open"], ' +
  '[data-slot="drawer-content"][data-state="open"]';
const OPEN_OTHER_MODAL_SURFACE_SELECTOR = OPEN_MODAL_SURFACE_SELECTOR.replace(
  '[data-slot="drawer-content"][data-state="open"]',
  '[data-slot="drawer-content"][data-state="open"]:not([data-artifact-panel-drawer="true"])',
);

export const OPEN_OVERLAY_SURFACE_SELECTOR =
  '[data-slot="popover-content"][data-state="open"], ' +
  '[data-slot="select-content"][data-state="open"], ' +
  '[data-slot="dropdown-menu-content"][data-state="open"], ' +
  '[data-slot="tooltip-content"][data-state="delayed-open"], ' +
  '[data-slot="tooltip-content"][data-state="instant-open"], ' +
  '[data-web-shell-composer-tag-tooltip][data-state="delayed-open"], ' +
  '[data-web-shell-composer-tag-tooltip][data-state="instant-open"], ' +
  OPEN_MODAL_SURFACE_SELECTOR;

// Modal confirms owned by a component (the Session Overview archive/delete
// AlertDialog) are not in the shell's own dialog state. They portal into
// the shell portal root, which a shadowDom `portals` embedding places inside
// a shadow root that document.querySelector cannot see, so query it too.
// The artifact panel's own drawer is modal for other shortcuts, but Backquote
// must still reach the panel it covers.
export function hasOpenModalSurface(
  portalRoot: ParentNode | null,
  ignoreArtifactPanelDrawer = false,
): boolean {
  const selector = ignoreArtifactPanelDrawer
    ? OPEN_OTHER_MODAL_SURFACE_SELECTOR
    : OPEN_MODAL_SURFACE_SELECTOR;
  return (
    document.querySelector(selector) !== null ||
    (portalRoot?.querySelector(selector) ?? null) !== null
  );
}

export function hasOpenOverlaySurface(
  portalRoot: ParentNode | null,
  target?: EventTarget | null,
  panel?: Element | null,
): boolean {
  const isAbovePanel = (overlay: Element) => !panel || !overlay.contains(panel);
  if (target instanceof Element) {
    const overlay = target.closest(OPEN_OVERLAY_SURFACE_SELECTOR);
    if (overlay && isAbovePanel(overlay)) return true;
  }
  for (const overlay of document.querySelectorAll(
    OPEN_OVERLAY_SURFACE_SELECTOR,
  )) {
    if (isAbovePanel(overlay)) return true;
  }
  if (portalRoot) {
    for (const overlay of portalRoot.querySelectorAll(
      OPEN_OVERLAY_SURFACE_SELECTOR,
    )) {
      if (isAbovePanel(overlay)) return true;
    }
  }
  return false;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return !!target.closest(
    'input, textarea, select, [contenteditable="true"], .cm-editor, [data-keyboard-scope]',
  );
}

// document.activeElement retargets to the shadow host when focus is inside
// a shadow root (Web Shell portal mode), so resolve the active element from
// the element's own root instead.
export function getShadowAwareActiveElement(
  element: Element | null | undefined,
): Element | null {
  const root = element?.getRootNode();
  return root instanceof Document || root instanceof ShadowRoot
    ? root.activeElement
    : null;
}

// Selected text inside a shadow root is invisible to document.getSelection()
// on WebKit, which reports a collapsed document selection instead, so read the
// root's own selection and fall back to composed ranges.
export function hasSelectionInside(container: HTMLElement | null): boolean {
  if (!container) return false;
  const root = container.getRootNode();
  const shadowSelection =
    root instanceof ShadowRoot &&
    'getSelection' in root &&
    typeof root.getSelection === 'function'
      ? (
          root as ShadowRoot & { getSelection(): Selection | null }
        ).getSelection()
      : null;
  const selection = shadowSelection ?? container.ownerDocument.getSelection();
  if (!selection) return false;
  if (root instanceof ShadowRoot && !shadowSelection) {
    const range = (
      selection as Selection & {
        getComposedRanges?: (options: {
          shadowRoots: ShadowRoot[];
        }) => StaticRange[];
      }
    ).getComposedRanges?.({ shadowRoots: [root] })[0];
    if (range) {
      const { startContainer, startOffset, endContainer, endOffset } = range;
      return (
        (startContainer !== endContainer || startOffset !== endOffset) &&
        (container.contains(startContainer) || container.contains(endContainer))
      );
    }
  }
  if (selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }
  const { anchorNode, focusNode } = selection;
  return Boolean(
    (anchorNode && container.contains(anchorNode)) ||
      (focusNode && container.contains(focusNode)),
  );
}

// Use the root captured before removal; detached nodes no longer identify it.
export function isFocusUnclaimed(root: Node): boolean {
  let expectedHost: Element | null = null;
  while (root instanceof Document || root instanceof ShadowRoot) {
    const active = root.activeElement;
    if (
      active &&
      active !== expectedHost &&
      !(root instanceof Document && active === root.body)
    ) {
      return false;
    }
    if (root instanceof Document) return true;
    expectedHost = root.host;
    root = root.host.getRootNode();
  }
  return false;
}
