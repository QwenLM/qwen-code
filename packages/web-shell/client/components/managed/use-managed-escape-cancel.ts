import { useCallback, useEffect, useRef, useState } from 'react';
import { decideEscapeIntent } from '../../utils/escapeIntent';
import { hasOpenModalSurface } from '../../utils/dom';
import { useWebShellPortalRoot } from '../../portalRoot';

export const MANAGED_ESC_CANCEL_CONFIRM_WINDOW_MS = 2000;

const ESCAPE_BLOCKING_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [data-keyboard-scope], [data-sidebar-shell], [data-web-terminal]';

function isBlockedEscapeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest(ESCAPE_BLOCKING_SELECTOR));
}

export function hasOpenBlockingModal(
  root: HTMLElement | null,
  portalRoot: ParentNode | null = null,
): boolean {
  if (hasOpenModalSurface(portalRoot)) return true;
  const node = root?.getRootNode();
  return node instanceof ShadowRoot && hasOpenModalSurface(node);
}

export interface ManagedEscapeCancelOptions {
  /** Whether the currently displayed session has a cancellable running Turn. */
  canCancel: boolean;
  /** True when dialogs, approvals, sidebar drawers, or hidden panes block chat shortcuts. */
  blocked: boolean;
  /** Resets any half-armed confirmation when switching sessions. */
  sessionKey: string | undefined;
  /** Root element of the Managed page so events from unrelated siblings are ignored. */
  pageRef: { current: HTMLElement | null };
  /** Invoked on the confirming second Escape press. */
  onCancel: () => void;
}

/**
 * Mirrors Daemon's two-press Escape cancellation (`decideEscapeIntent`) on
 * Managed surfaces (both unified and standalone): the first Escape arms a
 * 2-second confirmation window, and a second Escape within that window cancels
 * the active Turn. IME composition, terminals, dialogs, drawers, and unrelated
 * non-Escape keypresses never trigger cancellation.
 */
export function useManagedEscapeCancel({
  canCancel,
  blocked,
  sessionKey,
  pageRef,
  onCancel,
}: ManagedEscapeCancelOptions): boolean {
  const [cancelArmed, setCancelArmed] = useState(false);
  const cancelArmedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const portalRoot = useWebShellPortalRoot();

  const portalRootRef = useRef(portalRoot);
  const canCancelRef = useRef(canCancel);
  const blockedRef = useRef(blocked);
  const pageRefRef = useRef(pageRef);
  const onCancelRef = useRef(onCancel);

  portalRootRef.current = portalRoot;
  canCancelRef.current = canCancel;
  blockedRef.current = blocked;
  pageRefRef.current = pageRef;
  onCancelRef.current = onCancel;

  const resetEscapeState = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (cancelArmedRef.current) {
      cancelArmedRef.current = false;
      setCancelArmed(false);
    }
  }, []);

  useEffect(() => {
    if (!canCancel || blocked) {
      resetEscapeState();
    }
  }, [canCancel, blocked, sessionKey, resetEscapeState]);

  useEffect(() => resetEscapeState, [sessionKey, resetEscapeState]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        resetEscapeState();
        return;
      }
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        event.defaultPrevented
      ) {
        resetEscapeState();
        return;
      }

      const target = event.composedPath()[0] ?? event.target;
      const inScope =
        target === window ||
        target === document ||
        (target instanceof Node &&
          (target === document.body ||
            target === document.documentElement ||
            Boolean(pageRefRef.current.current?.contains(target))));

      const overlayBlocking =
        blockedRef.current ||
        !inScope ||
        isBlockedEscapeTarget(target) ||
        hasOpenBlockingModal(pageRefRef.current.current, portalRootRef.current);

      if (overlayBlocking) {
        resetEscapeState();
        return;
      }

      const intent = decideEscapeIntent({
        blocked: overlayBlocking,
        streaming: canCancelRef.current,
        hasInput: false,
        armed: cancelArmedRef.current ? 'cancel' : null,
      });

      if (intent.kind === 'arm') {
        event.preventDefault();
        cancelArmedRef.current = true;
        setCancelArmed(true);
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
        }
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          cancelArmedRef.current = false;
          setCancelArmed(false);
        }, MANAGED_ESC_CANCEL_CONFIRM_WINDOW_MS);
        return;
      }

      if (intent.kind === 'cancel') {
        event.preventDefault();
        resetEscapeState();
        onCancelRef.current();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      resetEscapeState();
    };
  }, [resetEscapeState]);

  return cancelArmed;
}
