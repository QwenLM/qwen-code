import { createContext } from 'react';

export const SidebarHoverSuppressionContext = createContext(false);

type OverlayDismissListener = () => void;

const prBadgeTooltipDismissListeners = new Set<OverlayDismissListener>();
const sessionDetailsHoverDismissListeners = new Set<OverlayDismissListener>();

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
