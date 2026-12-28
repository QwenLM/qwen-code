import { useEffect } from 'react';
import { acquireImeEscapeMask } from '../components/overlays/overlay-stack';

/**
 * Keeps a composition-cancelling Escape from dismissing an open overlay.
 *
 * Radix's dismiss layer listens on the owner document in the capture phase and
 * checks only `event.key === 'Escape'`, with no IME guard, so cancelling a CJK
 * candidate list would tear the overlay down and — through the layer's
 * preventDefault — swallow the native composition cancel as well. Mask the key
 * from that listener and restore it before the event reaches the focused input.
 * Mask, never prevent: preventing the keydown is what breaks the IME.
 */
export function usePreserveImeEscape(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return acquireImeEscapeMask();
  }, [active]);
}
