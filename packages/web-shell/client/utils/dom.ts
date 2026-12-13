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

// Modal confirms owned by a component (the Session Overview archive/delete
// AlertDialog) are not in the shell's own dialog state. They portal into
// the shell portal root, which a shadowDom `portals` embedding places inside
// a shadow root that document.querySelector cannot see, so query it too.
export function hasOpenModalSurface(portalRoot: HTMLElement | null): boolean {
  return (
    document.querySelector(OPEN_MODAL_SURFACE_SELECTOR) !== null ||
    (portalRoot?.querySelector(OPEN_MODAL_SURFACE_SELECTOR) ?? null) !== null
  );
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
