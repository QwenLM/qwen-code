import { createContext } from 'react';

export const SidebarHoverSuppressionContext = createContext(false);

export function getSessionDetailsFocus(anchor: HTMLElement | null) {
  let active = anchor?.ownerDocument.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const details = active?.closest('[data-web-shell-session-details-content]');
  // A host can place the badge and its portaled preview in different DOM
  // roots. Check the badge's own row so Escape also frees hover immediately.
  const keyboardOwned = Boolean(
    active?.matches(':focus-visible') &&
      (details ||
        active.closest(
          '[data-web-shell-session-details-open] [data-web-shell-pr-badge]',
        )),
  );
  return {
    owner: details?.getAttribute('data-web-shell-session-details-content'),
    keyboardOwned,
  };
}

type OverlayDismissListener = () => void;

const prBadgeTooltipDismissListeners = new Set<OverlayDismissListener>();
const sessionDetailsHoverDismissListeners = new Set<OverlayDismissListener>();
const sessionDetailsHoverPreemptListeners = new Set<OverlayDismissListener>();

export function subscribePrBadgeTooltipDismiss(
  listener: OverlayDismissListener,
): () => void {
  prBadgeTooltipDismissListeners.add(listener);
  return () => {
    prBadgeTooltipDismissListeners.delete(listener);
  };
}

export function dismissPrBadgeTooltips(except?: OverlayDismissListener): void {
  for (const listener of [...prBadgeTooltipDismissListeners]) {
    if (listener === except) continue;
    listener();
  }
}

export function subscribeSessionDetailsHoverDismiss(
  listener: OverlayDismissListener,
): () => void {
  sessionDetailsHoverDismissListeners.add(listener);
  return () => {
    sessionDetailsHoverDismissListeners.delete(listener);
  };
}

export function dismissSessionDetailsHover(): void {
  for (const listener of [...sessionDetailsHoverDismissListeners]) {
    listener();
  }
}

export function subscribeSessionDetailsHoverPreempt(
  listener: OverlayDismissListener,
): () => void {
  sessionDetailsHoverPreemptListeners.add(listener);
  return () => {
    sessionDetailsHoverPreemptListeners.delete(listener);
  };
}

export function preemptSessionDetailsHover(): void {
  for (const listener of [...sessionDetailsHoverPreemptListeners]) {
    listener();
  }
}
