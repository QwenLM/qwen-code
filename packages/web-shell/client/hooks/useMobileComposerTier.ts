import {
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import {
  resolveMobileLayoutTier,
  resolveSessionControlFocusSelector,
  restoreMovedSessionControlFocus,
  type MobileComposerLayoutTier,
} from '../components/toolbarDropdown';
import { getShadowAwareActiveElement } from '../utils/dom';

export function useMobileComposerTier({
  containerRef,
  isMobile,
  isSimple,
  mobileVoiceActive,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  isMobile: boolean;
  isSimple: boolean;
  mobileVoiceActive: boolean;
}): {
  mobileLayoutTier: MobileComposerLayoutTier;
  pendingFocusSelectorRef: MutableRefObject<string | null>;
} {
  const [mobileLayoutTier, setMobileLayoutTier] =
    useState<MobileComposerLayoutTier>(() =>
      typeof window !== 'undefined'
        ? resolveMobileLayoutTier(window.innerWidth)
        : 'narrow',
    );
  const committedTierRef = useRef(mobileLayoutTier);
  committedTierRef.current = mobileLayoutTier;
  const currentTierRef = useRef(mobileLayoutTier);
  const pendingFocusSelectorRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (!isMobile || isSimple || mobileVoiceActive) return undefined;
    const container = containerRef.current;
    if (!container) return undefined;
    const update = () => {
      const measuredWidth = container.getBoundingClientRect().width;
      const effectiveWidth =
        measuredWidth > 0
          ? measuredWidth
          : typeof window !== 'undefined'
            ? window.innerWidth
            : 0;
      const next = resolveMobileLayoutTier(effectiveWidth);
      if (currentTierRef.current === next) return;
      if (next === committedTierRef.current) {
        pendingFocusSelectorRef.current = null;
      } else if (
        (committedTierRef.current === 'narrow') !==
        (next === 'narrow')
      ) {
        pendingFocusSelectorRef.current = resolveSessionControlFocusSelector(
          getShadowAwareActiveElement(container),
        );
      }
      currentTierRef.current = next;
      setMobileLayoutTier(next);
    };
    update();
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(container);
    window.addEventListener('resize', update);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [containerRef, isMobile, isSimple, mobileVoiceActive]);

  return { mobileLayoutTier, pendingFocusSelectorRef };
}

export function useRestoreMovedSessionControlFocus({
  containerRef,
  pendingFocusSelectorRef,
  mobileControlsRowRef,
  toolbarLeadingRef,
  showMobileControlsRow,
  mobileLayoutTier,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  pendingFocusSelectorRef: MutableRefObject<string | null>;
  mobileControlsRowRef: RefObject<HTMLDivElement | null>;
  toolbarLeadingRef: RefObject<HTMLDivElement | null>;
  showMobileControlsRow: boolean;
  mobileLayoutTier: MobileComposerLayoutTier;
}): void {
  const previousRowRef = useRef(showMobileControlsRow);
  // Render runs before React mutates the DOM, so this still sees the control
  // that is about to be destroyed by a prop-driven row unmount (first send),
  // which never passes the resize path. A user blur to body reads as null here,
  // so the restore stays off for deliberate blurs.
  const renderFocusSelectorRef = useRef<string | null>(null);
  renderFocusSelectorRef.current = resolveSessionControlFocusSelector(
    getShadowAwareActiveElement(containerRef.current),
  );

  useLayoutEffect(() => {
    const changed = previousRowRef.current !== showMobileControlsRow;
    previousRowRef.current = showMobileControlsRow;
    const selector =
      pendingFocusSelectorRef.current ?? renderFocusSelectorRef.current;
    pendingFocusSelectorRef.current = null;
    if (!changed || !selector) return;
    const root = mobileControlsRowRef.current ?? toolbarLeadingRef.current;
    const doc = root?.ownerDocument;
    const active = getShadowAwareActiveElement(root);
    if (active && active !== doc?.body && active.isConnected) return;
    restoreMovedSessionControlFocus(root, selector);
  }, [
    pendingFocusSelectorRef,
    mobileControlsRowRef,
    toolbarLeadingRef,
    showMobileControlsRow,
    mobileLayoutTier,
  ]);
}
