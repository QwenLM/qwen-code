import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentRef,
  type ReactElement,
} from 'react';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { usePreserveImeEscape } from '../hooks/usePreserveImeEscape';
import { useI18n } from '../i18n';
import { getContextUsageLevel } from '../utils/contextUsage';
import { ContextCompressionFeedback } from './ContextCompressionFeedback';
import { ContextCompressionActions } from './composer/ContextCompressionActions';
import { Popover, PopoverAnchor, PopoverContent } from './ui/popover';
import styles from './ChatEditor.module.css';

export function ContextUsagePopover({
  tokenCount,
  contextWindow,
  known: observedKnown,
  controls,
  onOpenDetails,
  onOpenCompactionSettings,
  onShowSnapshot,
  children,
}: {
  tokenCount: number;
  contextWindow: number;
  known?: boolean;
  controls?: ContextCompressionControls;
  onOpenDetails?: () => void;
  onOpenCompactionSettings?: () => void;
  onShowSnapshot?: () => void;
  children: ReactElement;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  // The card unmounts its content on dismissal, so the draft lives here.
  const [instructions, setInstructions] = useState('');
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const latestInstructions = useRef(instructions);
  latestInstructions.current = instructions;
  const [dismissedResult, setDismissedResult] = useState(controls?.result);
  usePreserveImeEscape(open);
  const id = useId();
  const anchorRef = useRef<ComponentRef<typeof PopoverAnchor>>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const focusOnOpen = useRef(false);
  const restoreFocus = useRef(false);
  const suppressFocusOpen = useRef(false);
  const pointerDown = useRef(false);
  const pinned = useRef(false);
  const known = observedKnown ?? (tokenCount > 0 && contextWindow > 0);
  const percentage = known ? (tokenCount / contextWindow) * 100 : 0;
  const feedbackId = `${id}-compression-feedback`;
  const disabledReasonId = `${id}-compression-disabled-reason`;
  const disabledReason =
    controls && !controls.compressing && !controls.canCompress
      ? controls.disabledReason
      : undefined;
  const disabledReasonVisible = Boolean(disabledReason);
  const showFeedback = Boolean(
    controls?.compressing ||
      controls?.result !== dismissedResult ||
      disabledReasonVisible,
  );

  useEffect(
    () => () => {
      clearTimeout(openTimer.current);
      clearTimeout(closeTimer.current);
    },
    [],
  );
  const cancelClose = () => clearTimeout(closeTimer.current);
  const cancelOpen = () => {
    clearTimeout(openTimer.current);
    openTimer.current = undefined;
  };
  const close = () => {
    cancelOpen();
    cancelClose();
    pinned.current = false;
    if (open) setDismissedResult(controls?.result);
    setOpen(false);
  };
  const containsFocus = (target: EventTarget | null) =>
    target instanceof Node &&
    (anchorRef.current?.contains(target) ||
      contentRef.current?.contains(target));
  const getActiveElement = () => {
    let active = anchorRef.current?.ownerDocument.activeElement ?? null;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  };
  const closeAfterDelay = () => {
    cancelOpen();
    cancelClose();
    if (pinned.current) return;
    closeTimer.current = setTimeout(() => {
      if (!pinned.current && !containsFocus(getActiveElement())) close();
    }, 150);
  };
  const enterActions = () => {
    if (
      !controls?.canCompress &&
      !controls?.canCancel &&
      !onOpenDetails &&
      !onOpenCompactionSettings &&
      !onShowSnapshot &&
      !(instructionsOpen && controls?.supportsCustomInstructions)
    )
      return false;
    cancelOpen();
    cancelClose();
    if (contentRef.current) {
      const first = contentRef.current.querySelector<HTMLButtonElement>(
        'button:not(:disabled)',
      );
      if (!first) return false;
      first.focus();
    } else {
      focusOnOpen.current = true;
    }
    setOpen(true);
    return true;
  };
  const preserveFocus = () => {
    if (contentRef.current?.contains(getActiveElement()))
      contentRef.current.focus();
  };
  const focusAnchorForRestore = () => {
    suppressFocusOpen.current = true;
    anchorRef.current?.focus({ preventScroll: true });
    suppressFocusOpen.current = false;
  };
  const closeFromAction = () => {
    const shouldRestore = Boolean(
      contentRef.current?.contains(getActiveElement()),
    );
    restoreFocus.current = false;
    if (shouldRestore) focusAnchorForRestore();
    close();
  };
  const openDetails = () => {
    closeFromAction();
    onOpenDetails?.();
  };
  const openCompactionSettings = () => {
    closeFromAction();
    onOpenCompactionSettings?.();
  };
  const showSnapshot = () => {
    closeFromAction();
    onShowSnapshot?.();
  };
  const pinOpen = () => {
    pinned.current = true;
    cancelOpen();
    cancelClose();
    setOpen(true);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : close())}
    >
      <PopoverAnchor
        asChild
        ref={anchorRef}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-describedby={known ? `${id}-description` : undefined}
        onPointerMove={(event) => {
          if (event.pointerType === 'touch') return;
          cancelClose();
          if (event.buttons !== 0 || open || openTimer.current !== undefined)
            return;
          openTimer.current = setTimeout(() => {
            openTimer.current = undefined;
            setOpen(true);
          }, 300);
        }}
        onPointerLeave={closeAfterDelay}
        onPointerDown={() => {
          pointerDown.current = true;
          cancelOpen();
        }}
        onPointerCancel={() => {
          pointerDown.current = false;
        }}
        onFocus={(event) => {
          if (
            suppressFocusOpen.current ||
            event.currentTarget.dataset.focusRestore === '1'
          )
            return;
          cancelOpen();
          cancelClose();
          if (!pointerDown.current) setOpen(true);
        }}
        onBlur={(event) => {
          pointerDown.current = false;
          if (!containsFocus(event.relatedTarget)) closeAfterDelay();
        }}
        onClick={() => {
          pointerDown.current = false;
          cancelOpen();
          cancelClose();
          if (open && pinned.current) close();
          else pinOpen();
        }}
        onKeyDown={(event) => {
          if (
            event.key === 'ArrowDown' ||
            (open && event.key === 'Tab' && !event.shiftKey)
          ) {
            if (enterActions()) event.preventDefault();
          } else if (event.key === 'Escape') close();
        }}
      >
        {children}
      </PopoverAnchor>
      {known && (
        <span id={`${id}-description`} className="sr-only">
          {t('contextUsage.accessibleUsage', {
            used: tokenCount.toLocaleString(),
            total: contextWindow.toLocaleString(),
          })}
        </span>
      )}
      <PopoverContent
        id={id}
        ref={contentRef}
        side="top"
        sideOffset={4}
        collisionPadding={12}
        showArrow
        className={`${styles.contextTooltip} text-xs`}
        data-web-shell-context-popover
        aria-label={t('contextUsage.title')}
        onOpenAutoFocus={(event) => {
          if (!focusOnOpen.current) {
            event.preventDefault();
            return;
          }
          focusOnOpen.current = false;
          const first = contentRef.current?.querySelector<HTMLElement>(
            'button:not(:disabled), textarea:not(:disabled)',
          );
          if (first) {
            event.preventDefault();
            first.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (restoreFocus.current) {
            restoreFocus.current = false;
            const activeElement = getActiveElement();
            if (
              activeElement &&
              activeElement !== anchorRef.current?.ownerDocument.body
            )
              return;
            suppressFocusOpen.current = true;
            anchorRef.current?.focus({ preventScroll: true });
            suppressFocusOpen.current = false;
          }
        }}
        onEscapeKeyDown={() => {
          restoreFocus.current = Boolean(
            contentRef.current?.contains(getActiveElement()),
          );
        }}
        onPointerDownOutside={(event) => {
          if (anchorRef.current?.contains(event.target as Node))
            event.preventDefault();
        }}
        onFocusOutside={(event) => {
          if (containsFocus(event.target)) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (['Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown'].includes(event.key))
            event.stopPropagation();
          if (event.key === 'Tab') {
            const actions = event.currentTarget.querySelectorAll<HTMLElement>(
              'button:not(:disabled), textarea:not(:disabled)',
            );
            if (actions.length === 0) {
              event.preventDefault();
              restoreFocus.current = true;
              close();
              return;
            }
            const first = actions[0];
            const last = actions[actions.length - 1];
            // Radix sees the portal host as activeElement in a shadow root.
            const active = getActiveElement();
            if (
              active === (event.shiftKey ? first : last) ||
              active === event.currentTarget
            ) {
              event.preventDefault();
              (event.shiftKey ? last : first).focus();
            }
          }
        }}
        onPointerEnter={cancelClose}
        onPointerLeave={closeAfterDelay}
        onFocus={cancelClose}
        onBlur={(event) => {
          if (!containsFocus(event.relatedTarget)) closeAfterDelay();
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className={styles.contextTooltipHeader}>
          <span>{t('contextUsage.title')}</span>
          {known && <strong>{percentage.toFixed(1)}%</strong>}
        </div>
        {known && (
          <>
            <div className={styles.contextTooltipMeter} aria-hidden="true">
              <span
                data-level={getContextUsageLevel(percentage)}
                style={{ width: `${Math.min(percentage, 100)}%` }}
              />
            </div>
            <dl className={styles.contextTooltipStats}>
              <dt>{t('contextUsage.used')}</dt>
              <dd>
                {tokenCount.toLocaleString()} {t('contextUsage.tokens')}
              </dd>
              <dt>{t('contextUsage.contextWindow')}</dt>
              <dd>
                {contextWindow.toLocaleString()} {t('contextUsage.tokens')}
              </dd>
              <dt>{t('contextUsage.remaining')}</dt>
              <dd>
                {Math.max(0, contextWindow - tokenCount).toLocaleString()}{' '}
                {t('contextUsage.tokens')}
              </dd>
            </dl>
          </>
        )}
        {observedKnown === false && (
          <p className="text-muted-foreground">{t('contextUsage.unknown')}</p>
        )}
        {showFeedback && (
          <ContextCompressionFeedback
            id={feedbackId}
            disabledReasonId={disabledReasonId}
            controls={controls}
            showResult={controls?.result !== dismissedResult}
            className="text-muted-foreground"
          />
        )}
        <ContextCompressionActions
          controls={controls}
          onOpenDetails={onOpenDetails ? openDetails : undefined}
          onOpenCompactionSettings={
            onOpenCompactionSettings ? openCompactionSettings : undefined
          }
          onShowSnapshot={onShowSnapshot ? showSnapshot : undefined}
          preserveFocus={preserveFocus}
          onRequestPin={pinOpen}
          instructions={instructions}
          onInstructionsChange={setInstructions}
          getLatestInstructions={() => latestInstructions.current}
          instructionsOpen={instructionsOpen}
          onInstructionsOpenChange={setInstructionsOpen}
          disabledReasonId={disabledReasonId}
        />
      </PopoverContent>
    </Popover>
  );
}
