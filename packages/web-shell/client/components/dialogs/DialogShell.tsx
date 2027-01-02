import {
  createContext,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { ExpandIcon, ShrinkIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useTheme, WebShellThemeId } from '../../themeContext';
import { Button } from '../ui/button';
import { isFocusUnclaimed } from '../../utils/dom';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  delegateOverlayEscape,
  hasOpenOverlay,
  isImeComposingEscape,
  isTopOverlay,
  overlayStack,
  registerOverlay,
} from '../overlays/overlay-stack';
import styles from './DialogShell.module.css';

type DialogSize = 'sm' | 'md' | 'lg' | 'xl' | 'auto';

interface DialogShellProps {
  title: string;
  subtitle?: string;
  size?: DialogSize;
  allowFullscreen?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  headerButtonClassName?: string;
  dismissible?: boolean;
  modal?: boolean;
  modalRestoreFocusRef?: RefObject<HTMLElement | null>;
  goalFocusOwner?: string;
  'aria-busy'?: boolean;
  onClose: () => void;
  children: ReactNode;
}

const sizeClass: Record<DialogSize, string> = {
  sm: 'sm:max-w-[420px]',
  md: 'sm:max-w-[560px]',
  lg: 'sm:max-w-[720px]',
  xl: 'sm:max-w-[900px]',
  // Width follows the content instead of a fixed step, for bodies holding
  // something with a real intrinsic width — the plan DAG lays out fixed 240px
  // lanes, so a fixed panel scrolls it sideways while the screen still has
  // room. `w-max` wins over DialogContent's base `w-full` through
  // tailwind-merge. The floor keeps small graphs from collapsing to a narrow
  // panel; the ceiling keeps large ones from spanning a wide monitor.
  // The floor uses the same 2rem gutter the base ceiling
  // (`max-w-[calc(100%-2rem)]`) reserves: twMerge keeps both classes, and
  // below `sm:` a bare `min(100%,560px)` floor outranks that ceiling, so the
  // panel rendered flush to both screen edges on a phone while every fixed
  // size kept its gutter.
  auto: 'w-max min-w-[min(calc(100%-2rem),560px)] sm:max-w-[min(calc(100vw-2rem),1120px)]',
};

const FOCUSABLE_SELECTOR = [
  'a[href]:not([hidden])',
  'button:not([disabled]):not([hidden])',
  'input:not([disabled]):not([hidden])',
  'select:not([disabled]):not([hidden])',
  'textarea:not([disabled]):not([hidden])',
  '[tabindex]:not([tabindex="-1"]):not([hidden])',
].join(',');

function getFocusable(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  );
}

export const DialogShellIdContext = createContext<object | null>(null);

export function isTopDialogShellId(shellId: object | null): boolean {
  if (shellId === null) return true;
  return isTopOverlay(shellId);
}

export function DialogShell({
  title,
  subtitle,
  size = 'md',
  allowFullscreen = false,
  initialFocusRef,
  headerButtonClassName,
  dismissible = true,
  modal = true,
  modalRestoreFocusRef,
  goalFocusOwner,
  'aria-busy': ariaBusy,
  onClose,
  children,
}: DialogShellProps) {
  const { t } = useI18n();
  const theme = useTheme();
  const [fullscreen, setFullscreen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scrollPositionRef = useRef({ top: 0, left: 0 });
  const restoreModalFocusRef = useRef(false);
  const setBodyRef = useCallback((node: HTMLDivElement | null) => {
    if (bodyRef.current) {
      scrollPositionRef.current = {
        top: bodyRef.current.scrollTop,
        left: bodyRef.current.scrollLeft,
      };
    }
    bodyRef.current = node;
    if (node) {
      node.scrollTop = scrollPositionRef.current.top;
      node.scrollLeft = scrollPositionRef.current.left;
    }
  }, []);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [previouslyFocused] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined'
      ? (document.activeElement as HTMLElement | null)
      : null,
  );
  const backdropPressStartedRef = useRef(false);
  const backdropPressEndedRef = useRef(false);
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const handledRadixEscapeRef = useRef<KeyboardEvent | null>(null);
  const handleOverlayEscape = useCallback((event: KeyboardEvent) => {
    if (handledRadixEscapeRef.current === event) return;
    if (dismissibleRef.current) onCloseRef.current();
  }, []);
  const shellIdRef = useRef<object | null>(null);
  if (shellIdRef.current === null) shellIdRef.current = {};

  useEffect(() => {
    const shellId = shellIdRef.current!;
    const unregisterOverlay = registerOverlay({
      id: shellId,
      band: 'modal',
      dismissOnEscape: dismissibleRef.current,
      preserveImeEscape: true,
      onEscape: dismissibleRef.current ? handleOverlayEscape : undefined,
    });
    // Captured at mount: the caller's restore target (e.g. the row menu
    // trigger) is already set by the gesture that opened this dialog.
    const restoreTarget = modalRestoreFocusRef?.current ?? null;
    const readLatestRestoreTarget = () =>
      modalRestoreFocusRef?.current ?? restoreTarget;

    return () => {
      unregisterOverlay();
      if (!hasOpenOverlay('modal')) {
        // Prefer the caller's explicit restore target over whatever happened
        // to be focused at mount, which for a menu-handoff dialog is the
        // about-to-unmount menu item. Read the ref again at cleanup so a
        // caller can retarget focus when its original control becomes
        // disabled or unmounted while the dialog was open.
        const latestRestoreTarget = readLatestRestoreTarget();
        const usableFallback =
          previouslyFocused?.isConnected &&
          !previouslyFocused.hasAttribute('disabled')
            ? previouslyFocused
            : null;
        const target =
          latestRestoreTarget?.isConnected &&
          !latestRestoreTarget.hasAttribute('disabled')
            ? latestRestoreTarget
            : usableFallback;
        target?.focus?.();
        return;
      }
      const scopes = Array.from(
        document.querySelectorAll<HTMLElement>('[data-keyboard-scope]'),
      );
      const topPanel = scopes[scopes.length - 1];
      const preferred = getFocusable(topPanel).find(
        (element) => !element.hasAttribute('data-dialog-close'),
      );
      (preferred ?? topPanel)?.focus();
    };
  }, [handleOverlayEscape, modalRestoreFocusRef, previouslyFocused]);

  useEffect(() => {
    overlayStack.update(shellIdRef.current!, {
      dismissOnEscape: dismissible,
      onEscape: dismissible ? handleOverlayEscape : undefined,
    });
  }, [dismissible, handleOverlayEscape]);

  const handleBackdropMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    backdropPressStartedRef.current = event.target === event.currentTarget;
    backdropPressEndedRef.current = false;
  };

  const handleBackdropMouseUp = (event: ReactMouseEvent<HTMLDivElement>) => {
    backdropPressEndedRef.current = event.target === event.currentTarget;
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const shouldClose =
      backdropPressStartedRef.current &&
      backdropPressEndedRef.current &&
      event.target === event.currentTarget;
    backdropPressStartedRef.current = false;
    backdropPressEndedRef.current = false;
    if (shouldClose && dismissible) onClose();
  };

  const themeClass =
    theme === WebShellThemeId.Light ? styles.themeLight : styles.themeDark;

  return (
    <Dialog
      open
      modal={modal}
      onOpenChange={(open) => {
        if (!open && dismissible) onClose();
      }}
    >
      <DialogShellIdContext.Provider value={shellIdRef.current}>
        <DialogContent
          ref={panelRef}
          showCloseButton={false}
          overlayProps={{
            onMouseDown: handleBackdropMouseDown,
            onMouseUp: handleBackdropMouseUp,
            onClick: handleBackdropClick,
          }}
          className={`${styles.viewportPanel} ${themeClass} ${
            theme === WebShellThemeId.Dark ? 'dark' : ''
          } flex flex-col gap-0 overflow-hidden p-0 font-mono text-sm ${
            fullscreen
              ? 'max-w-[calc(100vw-32px)] sm:max-w-[calc(100vw-32px)]'
              : sizeClass[size]
          }`}
          aria-label={title}
          aria-busy={ariaBusy}
          data-goal-focus-owner={goalFocusOwner}
          data-keyboard-scope
          data-web-shell-dialog
          data-fullscreen={fullscreen ? 'true' : undefined}
          data-web-shell-dialog-title={title}
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.defaultPrevented) return;
            if (isImeComposingEscape(event)) {
              event.preventDefault();
              return;
            }
            if (!isTopDialogShellId(shellIdRef.current)) {
              delegateOverlayEscape(event);
              return;
            }
            event.preventDefault();
            if (dismissible) {
              handledRadixEscapeRef.current = event;
              onCloseRef.current();
            }
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (!modal) {
              restoreModalFocusRef.current = true;
              const panel = panelRef.current;
              if (panel && isFocusUnclaimed(panel.getRootNode())) {
                panel.focus({ preventScroll: true });
              }
              return;
            }
            if (restoreModalFocusRef.current) {
              restoreModalFocusRef.current = false;
              const target = modalRestoreFocusRef?.current;
              const focusTarget =
                target?.isConnected && !target.hasAttribute('disabled')
                  ? target
                  : panelRef.current;
              focusTarget?.focus({ preventScroll: true });
              return;
            }
            const preferred =
              initialFocusRef?.current ??
              getFocusable(panelRef.current).find(
                (element) => !element.hasAttribute('data-dialog-close'),
              );
            (preferred ?? panelRef.current)?.focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <DialogHeader className="flex-row items-center gap-2 border-b px-4 py-2.5 text-start">
            <div className="min-w-0 flex-1">
              <DialogTitle>{title}</DialogTitle>
              {subtitle && (
                <DialogDescription className="mt-0.5 text-xs">
                  {subtitle}
                </DialogDescription>
              )}
            </div>
            {allowFullscreen && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={headerButtonClassName}
                onClick={() => setFullscreen((value) => !value)}
                aria-label={t(
                  fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
                )}
                aria-pressed={fullscreen}
                title={t(
                  fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
                )}
              >
                {fullscreen ? <ShrinkIcon /> : <ExpandIcon />}
              </Button>
            )}
            {dismissible && (
              <DialogClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className={headerButtonClassName}
                  aria-label={t('common.close')}
                  title={t('common.close')}
                  data-dialog-close
                >
                  <XIcon />
                </Button>
              </DialogClose>
            )}
          </DialogHeader>
          <div
            ref={setBodyRef}
            className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
            data-dialog-fullscreen={fullscreen ? '' : undefined}
          >
            {children}
          </div>
        </DialogContent>
      </DialogShellIdContext.Provider>
    </Dialog>
  );
}
